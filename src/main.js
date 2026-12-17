import "./style.css";
import QRCode from "qrcode";
import {
  onAuthStateChanged, signInAnonymously, signInWithEmailAndPassword, signOut,
} from "firebase/auth";
import {
  doc, collection, onSnapshot, getDoc, setDoc, updateDoc, writeBatch,
} from "firebase/firestore";
import { auth, db, configured } from "./firebase.js";

const $ = (id) => document.getElementById(id);
const TOTAL = 12, ROUNDS = 5, MAXC = 6;

let uid = null, canWrite = true, isAdmin = false;
let cfg = { options: null, round: 1, closed: false };
let docs = new Map();            // uid -> { 1: {o, c}, 2: {...}, ... }
let choice = null, count = null, loaded = false, busy = false, setupLoaded = false, initKey = "";
let qrDone = false;

// ---------- 画面の部品（元のページと同じ） ----------
const pad = $("pad");
for (let i = 1; i <= MAXC; i++) {
  const b = document.createElement("button");
  b.type = "button"; b.textContent = String(i); b.dataset.v = String(i);
  b.setAttribute("aria-pressed", "false"); pad.appendChild(b);
}
pad.addEventListener("click", (e) => { const t = e.target.closest("button"); if (!t || t.disabled) return; count = Number(t.dataset.v); syncVote(); });
$("choices").addEventListener("click", (e) => { const t = e.target.closest("button"); if (!t) return; choice = Number(t.dataset.i); syncVote(); });

function setMsg(el, text, cls) { el.textContent = text; el.className = "msg" + (cls ? " " + cls : ""); }
function mine() { return docs.get(uid) || {}; }
function spentBefore(r) { const m = mine(); let s = 0; for (let k = 1; k < r; k++) if (m[k]) s += m[k].c; return s; }
function allowed(R, r) {
  if (r >= ROUNDS) return R >= 1 ? [R] : [];
  const base = [1, 2, 3, 4, 5, 6].filter((c) => R - c >= ROUNDS - r);
  const strict = base.filter((c) => R - c <= MAXC * (ROUNDS - r));
  return strict.length ? strict : base;
}

function buildChoices() {
  const box = $("choices"); box.textContent = "";
  (cfg.options || []).forEach((name, i) => {
    const b = document.createElement("button");
    b.type = "button"; b.dataset.i = String(i); b.textContent = name;
    b.setAttribute("aria-pressed", "false"); box.appendChild(b);
  });
}

function syncVote() {
  const r = cfg.round, R = TOTAL - spentBefore(r), ok = allowed(R, r), final = r >= ROUNDS;
  const cur = mine()[r];
  if (final && ok.length === 1) count = ok[0];
  if (count !== null && ok.indexOf(count) < 0) count = null;
  $("rnd").innerHTML = ""; $("rnd").appendChild(document.createTextNode("ラウンド " + r));
  const sm = document.createElement("small"); sm.textContent = "/ " + ROUNDS + (final ? "（最終）" : ""); $("rnd").appendChild(sm);
  $("leftn").textContent = String(R);
  const sp = spentBefore(r), using = count || 0, ch = $("chips");
  if (!ch.children.length) for (let i = 0; i < TOTAL; i++) ch.appendChild(document.createElement("i"));
  for (let j = 0; j < TOTAL; j++) ch.children[j].className = j < sp ? "spent" : (j < sp + using ? "using" : "left");

  const open = !cfg.closed && canWrite && !!uid && ok.length > 0;
  $("form").hidden = cfg.closed;
  $("final").hidden = !final || ok.length === 0;
  $("pad").hidden = final; $("step").hidden = final;
  if (final && ok.length) $("final").textContent = "最終ラウンドです。残りの " + R + " チップをすべて入れます。";
  const cs = $("choices").querySelectorAll("button");
  for (let a = 0; a < cs.length; a++) { cs[a].setAttribute("aria-pressed", String(choice === a)); cs[a].disabled = !open; }
  const ps = pad.querySelectorAll("button");
  for (let c = 0; c < ps.length; c++) { const v = c + 1; ps[c].setAttribute("aria-pressed", String(count === v)); ps[c].disabled = !open || ok.indexOf(v) < 0; }
  $("go").disabled = !open || choice === null || count === null || busy;
  $("go").textContent = cur ? "投票を変更する" : "投票する";

  const m = $("msg");
  if (!canWrite) setMsg(m, "接続できませんでした。ページを再読み込みしてください。", "err");
  else if (!loaded) setMsg(m, "読み込み中…", "");
  else if (cfg.closed) setMsg(m, "投票は終了しました。ご参加ありがとうございました。", "ok");
  else if (ok.length === 0) setMsg(m, "このラウンドで入れられるチップがありません。", "");
  else if (cur && cfg.options[cur.o] !== undefined) setMsg(m, "このラウンドの投票: 「" + cfg.options[cur.o] + "」に " + cur.c + " チップ（次のラウンドになるまで変更できます）", "ok");
  else setMsg(m, choice !== null && count !== null ? "「投票する」を押してください。" : (final ? "選択肢を選んでください。" : "選択肢とチップ数を選んでください。"), "");

  const h = $("hist"); h.textContent = "";
  for (let k = 1; k < r || (cfg.closed && k <= r); k++) {
    const e = mine()[k]; if (k === r && !cfg.closed) break;
    const li = document.createElement("li");
    li.textContent = "ラウンド " + k + ": " + (e && cfg.options[e.o] !== undefined ? "「" + cfg.options[e.o] + "」に " + e.c + " チップ" : "投票なし");
    h.appendChild(li);
  }
}

function renderResults() {
  const n = cfg.options.length, tot = [], per = {};
  for (let i = 0; i < n; i++) tot.push(0);
  for (let r = 1; r <= ROUNDS; r++) { per[r] = []; for (let q = 0; q < n; q++) per[r].push(0); }
  let voted = 0, usedAll = 0;
  docs.forEach((m) => {
    let s = 0, hasCur = false;
    for (let r2 = 1; r2 <= ROUNDS; r2++) {
      const e = m[r2]; if (!e) continue;
      s += e.c; if (r2 === cfg.round) hasCur = true;
      if (e.o < n) { per[r2][e.o] += e.c; if (r2 === cfg.round) tot[e.o] += e.c; }
    }
    if (hasCur) voted++;
    if (s >= TOTAL) usedAll++;
  });
  const grand = tot.reduce((a, b) => a + b, 0), top = Math.max(...tot, 0);
  $("rlabel").textContent = "ラウンド " + cfg.round + " の合計（主催者にだけ表示）";
  $("grand").textContent = grand.toLocaleString("ja-JP");
  const box = $("opts"); box.textContent = "";
  cfg.options.forEach((name, i) => {
    const d = document.createElement("div"); d.className = "opt" + (top > 0 && tot[i] === top ? " lead" : "");
    const t = document.createElement("div"); t.className = "top";
    const nm = document.createElement("span"); nm.className = "name"; nm.textContent = name;
    const tv = document.createElement("span"); tv.className = "tot"; tv.textContent = tot[i].toLocaleString("ja-JP");
    const u = document.createElement("small"); u.textContent = "チップ"; tv.appendChild(u);
    t.appendChild(nm); t.appendChild(tv);
    const bar = document.createElement("div"); bar.className = "bar";
    const f = document.createElement("i"); f.style.width = (grand ? tot[i] / grand * 100 : 0) + "%"; bar.appendChild(f);
    const meta = document.createElement("div"); meta.className = "meta"; meta.textContent = (grand ? Math.round(tot[i] / grand * 100) : 0) + "%";
    d.appendChild(t); d.appendChild(bar); d.appendChild(meta); box.appendChild(d);
  });
  $("prog").textContent = cfg.closed
    ? "投票終了 ・ 参加 " + docs.size + "人 ・ 12チップを使い切った人 " + usedAll + "人"
    : "ラウンド " + cfg.round + " の投票済み " + voted + " / " + docs.size + "人（投票したことのある人）";
  const tb = $("tbl"); tb.textContent = "";
  const hr = document.createElement("tr");
  ["ラウンド", ...cfg.options, "計"].forEach((s) => { const th = document.createElement("th"); th.textContent = s; hr.appendChild(th); });
  tb.appendChild(hr);
  for (let rr = 1; rr <= ROUNDS; rr++) {
    const tr = document.createElement("tr"); let sum = 0;
    const c0 = document.createElement("td"); c0.textContent = "R" + rr; tr.appendChild(c0);
    per[rr].forEach((x) => { sum += x; const td = document.createElement("td"); td.textContent = String(x); tr.appendChild(td); });
    const cs = document.createElement("td"); cs.textContent = String(sum); tr.appendChild(cs); tb.appendChild(tr);
  }
}

function renderQr() {
  if (qrDone) return;
  qrDone = true;
  const url = location.origin + location.pathname;
  $("qrurl").textContent = url;
  QRCode.toCanvas($("qr"), url, { width: 220, margin: 1 }).catch(() => { $("qr").hidden = true; });
}

function renderAll() {
  const has = !!(cfg.options && cfg.options.length >= 2);
  $("results").hidden = !(has && isAdmin);
  $("vote").hidden = !has;
  $("wait").hidden = has || isAdmin || !loaded;
  $("setup").hidden = !isAdmin;
  $("reset").hidden = !(isAdmin && has);
  $("next").hidden = !(isAdmin && has && !cfg.closed);
  $("next").textContent = cfg.round >= ROUNDS ? "最終ラウンドを締め切る" : "ラウンド " + cfg.round + " を締め切って次へ";
  $("save").textContent = has ? "選択肢の名前を更新" : "この内容で開始";
  $("adminToggle").hidden = isAdmin;
  $("logout").hidden = !isAdmin;
  if (isAdmin) { $("login").hidden = true; renderQr(); }
  if (has) {
    const key = cfg.round + ":" + uid;
    if (key !== initKey) { initKey = key; const cur = mine()[cfg.round]; choice = cur ? cur.o : null; count = cur ? cur.c : null; }
    if (isAdmin) renderResults();
    syncVote();
  }
  if (isAdmin && !setupLoaded && loaded) { setupLoaded = true; for (let i = 0; i < 3; i++) $("o" + i).value = (cfg.options && cfg.options[i]) || ""; }
}

// ---------- データの読み書き（Firebase） ----------
const configRef = configured ? doc(db, "config", "poll") : null;

function parseVoteDoc(x) {
  const out = {}, rs = x && x.rounds;
  if (rs && typeof rs === "object") {
    for (let k = 1; k <= ROUNDS; k++) {
      const e = rs[String(k)];
      if (e && Number.isInteger(e.o) && e.o >= 0 && e.o < 3 && Number.isInteger(e.c) && e.c >= 1 && e.c <= TOTAL) out[k] = { o: e.o, c: e.c };
    }
  }
  return out;
}

$("go").addEventListener("click", async () => {
  if (!db || !uid || choice === null || count === null || busy) return;
  busy = true; syncVote(); setMsg($("msg"), "送信中…", "");
  const rounds = {}, m = mine();
  Object.keys(m).forEach((k) => { rounds[k] = { o: m[k].o, c: m[k].c }; });
  rounds[String(cfg.round)] = { o: choice, c: count };
  try {
    await setDoc(doc(db, "votes", uid), { rounds, at: Date.now() });
    busy = false; syncVote();
  } catch (e) {
    busy = false; syncVote();
    if (e && e.code === "permission-denied") setMsg($("msg"), "投票できませんでした。ラウンドが進んだ可能性があります。画面が更新されるまでお待ちください。", "err");
    else setMsg($("msg"), "送信できませんでした。電波を確認してもう一度お試しください。", "err");
  }
});

$("save").addEventListener("click", async () => {
  const names = [0, 1, 2].map((i) => $("o" + i).value.trim()).filter((s) => s);
  const sm = $("smsg");
  if (names.length < 2) { setMsg(sm, "選択肢を2つ以上入力してください。", "err"); return; }
  if (new Set(names).size !== names.length) { setMsg(sm, "同じ名前の選択肢があります。", "err"); return; }
  $("save").disabled = true; setMsg(sm, "保存中…", "");
  const round = cfg.round || 1;
  try {
    await setDoc(configRef, { options: names, round, roundKey: String(round), closed: !!cfg.closed });
    setMsg(sm, "保存しました。", "ok");
  } catch (e) { setMsg(sm, "保存できませんでした。もう一度お試しください。", "err"); }
  $("save").disabled = false;
});

let armN = false, armR = false;
$("next").addEventListener("click", async () => {
  const btn = $("next");
  if (!armN) { armN = true; btn.textContent = "本当に締め切る"; setTimeout(() => { armN = false; renderAll(); }, 4000); return; }
  armN = false; btn.disabled = true;
  try {
    if (cfg.round >= ROUNDS) await updateDoc(configRef, { closed: true });
    else await updateDoc(configRef, { round: cfg.round + 1, roundKey: String(cfg.round + 1) });
  } catch (e) { setMsg($("smsg"), "更新できませんでした。もう一度お試しください。", "err"); }
  btn.disabled = false; renderAll();
});

$("reset").addEventListener("click", async () => {
  const btn = $("reset");
  if (!armR) { armR = true; btn.textContent = "本当にやり直す"; setTimeout(() => { armR = false; btn.textContent = "最初からやり直す"; }, 4000); return; }
  armR = false; btn.disabled = true; btn.textContent = "削除中…";
  try {
    const ids = Array.from(docs.keys());
    for (let i = 0; i < ids.length; i += 400) {
      const batch = writeBatch(db);
      ids.slice(i, i + 400).forEach((id) => batch.delete(doc(db, "votes", id)));
      await batch.commit();
    }
    await updateDoc(configRef, { round: 1, roundKey: "1", closed: false });
    choice = null; count = null; initKey = "";
  } catch (e) { setMsg($("smsg"), "やり直しに失敗しました。もう一度お試しください。", "err"); }
  btn.disabled = false; btn.textContent = "最初からやり直す";
});

// ---------- 主催者ログイン ----------
$("adminToggle").addEventListener("click", () => { $("login").hidden = !$("login").hidden; if (!$("login").hidden) $("em").focus(); });
$("dologin").addEventListener("click", async () => {
  const email = $("em").value.trim(), pw = $("pw").value, lm = $("lmsg");
  if (!email || !pw) { setMsg(lm, "メールアドレスとパスワードを入力してください。", "err"); return; }
  $("dologin").disabled = true; setMsg(lm, "ログイン中…", "");
  try {
    const cred = await signInWithEmailAndPassword(auth, email, pw);
    const reg = await getDoc(doc(db, "admins", cred.user.uid));
    if (!reg.exists()) {
      setMsg(lm, "このアカウントは主催者として登録されていません。", "err");
      await signOut(auth);
    } else { $("pw").value = ""; setMsg(lm, "", ""); }
  } catch (e) {
    const bad = e && (e.code === "auth/invalid-credential" || e.code === "auth/wrong-password" || e.code === "auth/user-not-found" || e.code === "auth/invalid-email");
    setMsg(lm, bad ? "メールアドレスまたはパスワードが違います。" : "ログインできませんでした。通信状況を確認してください。", "err");
  }
  $("dologin").disabled = false;
});
$("pw").addEventListener("keydown", (e) => { if (e.key === "Enter") $("dologin").click(); });
$("logout").addEventListener("click", async () => { try { await signOut(auth); } catch (e) { /* ignore */ } });

// ---------- 起動 ----------
let unsubs = [];
function detach() { unsubs.forEach((u) => u()); unsubs = []; }

function attach(timer) {
  detach();
  docs = new Map(); loaded = false; setupLoaded = false; initKey = "";
  const ready = { cfg: false, votes: false };
  const check = () => { if (ready.cfg && ready.votes) { loaded = true; clearTimeout(timer); } renderAll(); };

  unsubs.push(onSnapshot(configRef, (s) => {
    const d = s.exists() ? s.data() : null;
    const o = d && Array.isArray(d.options) ? d.options.filter((x) => typeof x === "string" && x).slice(0, 3) : null;
    if (o && o.length >= 2) {
      const changed = !cfg.options || cfg.options.join("\u0001") !== o.join("\u0001");
      cfg.options = o;
      cfg.round = Number.isInteger(d.round) && d.round >= 1 && d.round <= ROUNDS ? d.round : 1;
      cfg.closed = d.closed === true;
      if (changed) buildChoices();
      if (choice !== null && choice >= o.length) choice = null;
    } else { cfg = { options: null, round: 1, closed: false }; }
    if (!s.metadata.fromCache) ready.cfg = true;
    check();
  }, () => { clearTimeout(timer); setMsg($("msg"), "設定を読み込めませんでした。", "err"); }));

  // 主催者は全員分、参加者は自分の分だけを読み込みます（権限はfirestore.rulesで強制）
  const onVotes = (list, fromCache) => {
    const m = new Map();
    list.forEach((d) => m.set(d.id, parseVoteDoc(d.data())));
    docs = m;
    if (!fromCache) ready.votes = true;
    check();
  };
  const onVotesError = () => { clearTimeout(timer); setMsg($("msg"), "集計データを読み込めませんでした。", "err"); };
  if (isAdmin) {
    unsubs.push(onSnapshot(collection(db, "votes"), (snap) => onVotes(snap.docs, snap.metadata.fromCache), onVotesError));
  } else {
    unsubs.push(onSnapshot(doc(db, "votes", uid), (s) => onVotes(s.exists() ? [s] : [], s.metadata.fromCache), onVotesError));
  }
}

function start() {
  renderAll();
  if (!configured) {
    canWrite = false;
    $("wait").hidden = false;
    $("wait").querySelector(".wait").textContent = "接続設定がありません。READMEの手順で環境変数（VITE_FIREBASE_…）を設定してください。";
    return;
  }
  const timer = setTimeout(() => { if (!loaded) setMsg($("msg"), "データに接続できていません。通信状況を確認してください。", "err"); }, 10000);
  onAuthStateChanged(auth, async (user) => {
    if (!user) {
      try { await signInAnonymously(auth); }
      catch (e) { clearTimeout(timer); canWrite = false; uid = null; $("wait").hidden = false; $("wait").querySelector(".wait").textContent = "接続できませんでした。ページを再読み込みしてください。"; }
      return;
    }
    uid = user.uid; canWrite = true; isAdmin = false;
    if (!user.isAnonymous) {
      try { isAdmin = (await getDoc(doc(db, "admins", uid))).exists(); } catch (e) { isAdmin = false; }
    }
    attach(timer);
  });
}
start();
