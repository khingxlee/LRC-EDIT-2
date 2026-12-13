"use strict";
const { invoke, convertFileSrc } = window.__TAURI__.core;
const dialog = window.__TAURI__.dialog;
const APP_VERSION = "3.2.7";
const MAX_TS = 5999999; // 99:59.999
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pad = (n, l = 2) => String(n).padStart(l, "0");

/* ---------- state ---------- */
let settings = { readLocation: "", saveLocation: "", step: 100, threeDigit: false, leadingSpace: false, theme: "light" };
let S = { // editor session
  lyrics: [], meta: { ti: "", ar: "", al: "", au: "", by: "" }, song: null, fileName: "", clipboard: [], dirty: false
};
let currentView = "home", viewStack = [];
let audio = new Audio();
let rafId = 0;

/* ---------- timestamp helpers ---------- */
const clampTs = ms => Math.max(0, Math.min(MAX_TS, Math.round(ms)));
function fmt(ms, three = false) {
  ms = clampTs(ms);
  const m = Math.floor(ms / 60000), s = Math.floor(ms / 1000) % 60, r = ms % 1000;
  return three ? `${pad(m)}:${pad(s)}.${pad(r, 3)}` : `${pad(m)}:${pad(s)}.${pad(Math.floor(r / 10))}`;
}
function parseTs(str) { // mm:ss.xx or mm:ss.xxx
  const m = /^(\d\d)[:.](\d\d)[:.](\d\d\d?)$/.exec(str.trim());
  if (!m) return null;
  if (+m[2] >= 60) return null;
  let r = +m[3]; if (m[3].length === 2) r *= 10;
  return clampTs(+m[1] * 60000 + +m[2] * 1000 + r);
}

/* ---------- LRC parse / serialize (ported from LyricReader / FinalizeActivity) ---------- */
function parseLrc(text) {
  const out = [], meta = { ti: "", ar: "", al: "", au: "", by: "" };
  let offset = 0;
  for (const raw of text.split(/\r?\n/)) {
    let line = raw, times = [];
    for (;;) {
      const m = /^\[(\d\d)[:.](\d\d)[:.](\d\d\d?)\]/.exec(line);
      if (!m) break;
      line = line.slice(m[0].length);
      if (+m[2] < 60) { let r = +m[3]; if (m[3].length === 2) r *= 10; times.push(clampTs(+m[1] * 60000 + +m[2] * 1000 + r)); }
    }
    if (times.length === 0) {
      const t = /^\[(ti|ar|al|au|by):(.*)\]\s*$/.exec(raw.trim());
      if (t) { if (!meta[t[1]]) meta[t[1]] = t[2].trim(); continue; }
      const o = /^\[offset:\s*(-?\d+)\s*\]\s*$/.exec(raw.trim());
      if (o && offset === 0) offset = parseInt(o[1], 10);
      continue;
    }
    const ly = line.trim();
    for (const t of times) out.push({ ts: t, ly });
  }
  if (offset) out.forEach(l => l.ts = clampTs(l.ts + offset));
  out.sort((a, b) => a.ts - b.ts);
  return { lyrics: out.map(l => ({ ...l, sel: false })), meta };
}
function serializeLrc() {
  let sb = "";
  const m = S.meta;
  if (m.ar.trim()) sb += `[ar: ${m.ar.trim()}]\n`;
  if (m.al.trim()) sb += `[al: ${m.al.trim()}]\n`;
  if (m.ti.trim()) sb += `[ti: ${m.ti.trim()}]\n`;
  if (m.au.trim()) sb += `[au: ${m.au.trim()}]\n`;
  if (m.by.trim()) sb += `[by: ${m.by.trim()}]\n`;
  sb += `\n[re: LRC Editor - Windows app]\n[ve: Version ${APP_VERSION}]\n\n`;
  for (const l of S.lyrics) {
    if (l.ts == null) continue;
    let ly = l.ly;
    if (!ly) ly = " "; else if (settings.leadingSpace) ly = " " + ly;
    sb += `[${fmt(l.ts, settings.threeDigit)}]${ly}\n`;
  }
  return sb;
}

/* ---------- UI helpers ---------- */
let toastT;
function toast(msg) { const t = $("#toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("show"), 3000); }
function modal({ title, body = "", buttons = [["OK", true]], focus }) {
  return new Promise(res => {
    const root = $("#modalRoot");
    root.innerHTML = `<div class="back"><div class="modal"><h2>${esc(title)}</h2><div id="mb">${body}</div><div class="btns"></div></div></div>`;
    const bt = $(".btns", root);
    const close = v => { root.innerHTML = ""; res(v); };
    buttons.forEach(([label, val, cls]) => {
      const b = document.createElement("button"); b.textContent = label; b.className = cls || (val === false || val === null ? "flat" : "");
      b.onclick = () => close(typeof val === "function" ? val($("#mb")) : val); bt.appendChild(b);
    });
    root.querySelector(".back").addEventListener("keydown", e => {
      if (e.key === "Escape") close(null);
      if (e.key === "Enter" && e.target.tagName !== "TEXTAREA" && buttons[buttons.length - 1]) { e.preventDefault(); const l = buttons[buttons.length - 1][1]; close(typeof l === "function" ? l($("#mb")) : l); }
    });
    const f = $(focus || "input,textarea", root); if (f) { f.focus(); f.select?.(); }
  });
}
const confirmBox = (title, msg, yes = "Yes", no = "No") => modal({ title, body: `<p>${esc(msg)}</p>`, buttons: [[no, false], [yes, true]] });
const inputBox = (title, prompt, value = "", ph = "") => modal({ title, body: `<p>${esc(prompt)}</p><input type="text" id="mi" value="${esc(value)}" placeholder="${esc(ph)}">`, buttons: [["Cancel", null], ["OK", b => $("#mi", b).value]] });

function setBar({ title = "LRC Editor", back = false, search = false, actions = [] }) {
  $("#title").textContent = title;
  $("#btnBack").hidden = !back; $("#logo").hidden = back;
  const s = $("#search"); s.hidden = !search; if (!search) s.value = ""; s.oninput = null;
  const a = $("#actions"); a.innerHTML = "";
  actions.forEach(x => { const b = document.createElement("button"); b.className = "ic" + (x.on ? " on" : ""); b.textContent = x.icon; b.title = x.title; b.onclick = x.fn; a.appendChild(b); });
}
function go(view, push = true) { if (push && currentView !== view) viewStack.push(currentView); currentView = view; render(); }
function back() { stopRaf(); if (currentView === "editor" || currentView === "finalize") { if (currentView === "finalize") { currentView = "editor"; return render(); } return leaveEditor(); } currentView = viewStack.pop() || "home"; render(); }
async function leaveEditor() {
  if (S.dirty && !(await confirmBox("Go Back", "You'll lose your modified data if you go back. Are you sure you want to go back?", "Go Back", "Stay here"))) return;
  audio.pause(); S.dirty = false; viewStack = []; currentView = "home"; render();
}
$("#btnBack").onclick = back;
function render() { ({ home: renderHome, create: renderCreate, editor: renderEditor, finalize: renderFinalize, settings: renderSettings })[currentView](); }

/* ---------- settings ---------- */
async function loadSettings() {
  try { const j = await invoke("load_settings"); if (j) settings = { ...settings, ...JSON.parse(j) }; } catch (e) { }
  const def = await invoke("default_lyrics_dir");
  if (!settings.readLocation) settings.readLocation = def;
  if (!settings.saveLocation) settings.saveLocation = def;
  applyTheme();
}
const persist = () => invoke("save_settings", { json: JSON.stringify(settings) }).catch(() => { });
const applyTheme = () => document.documentElement.dataset.theme = settings.theme;

/* ---------- HOME ---------- */
let homeFiles = [], homeSel = new Set();
async function renderHome() {
  const main = $("#view");
  const upd = () => setBar({
    title: homeSel.size ? `${homeSel.size} selected` : "LRC Editor", search: !homeSel.size, back: false,
    actions: homeSel.size ? [
      ...(homeSel.size === 1 ? [{ icon: "✎", title: "Rename lyric file", fn: renameSelected }] : []),
      { icon: "🗑", title: "Delete", fn: deleteSelected }, { icon: "✕", title: "Cancel selection", fn: () => { homeSel.clear(); renderHome(); } }
    ] : [
      { icon: "📂", title: "Open an LRC file...", fn: openLrcDialog }, { icon: "⟳", title: "Refresh the list", fn: () => renderHome() },
      { icon: "⚙", title: "Settings", fn: () => go("settings") }]
  });
  upd();
  main.innerHTML = `<div class="empty">Scanning for LRC files in the read location (and sub directories)</div>`;
  try { await invoke("ensure_dir", { path: settings.readLocation }); homeFiles = await invoke("list_lrc", { dir: settings.readLocation }); }
  catch (e) { homeFiles = []; toast("Failed to scan lyrics! Try changing the read location"); }
  homeSel = new Set([...homeSel].filter(p => homeFiles.some(f => f.path === p)));
  upd();
  const draw = () => {
    const q = $("#search").value.toLowerCase();
    const list = homeFiles.filter(f => f.name.toLowerCase().includes(q));
    main.innerHTML = list.length ? list.map(f => `<div class="filerow ${homeSel.has(f.path) ? "sel" : ""}" data-p="${esc(f.path)}"><div style="flex:1"><div class="nm">${esc(f.name)}</div><div class="sub">${esc(f.dir)}</div></div><span class="sub">${new Date(f.modified * 1000).toLocaleDateString()}</span></div>`).join("")
      : `<div class="empty"><div class="big">♪</div>That's-a-miss\nNo lyric files found</div>`;
    main.insertAdjacentHTML("beforeend", `<button class="fab" id="fab" title="New LRC file">+</button>`);
    $("#fab").onclick = () => { newSession(); go("create"); };
    main.querySelectorAll(".filerow").forEach(r => {
      r.onclick = e => { const p = r.dataset.p; if (homeSel.size || e.ctrlKey) { homeSel.has(p) ? homeSel.delete(p) : homeSel.add(p); upd(); draw(); } else openLrcPath(p); };
      r.oncontextmenu = e => { e.preventDefault(); const p = r.dataset.p; homeSel.has(p) ? homeSel.delete(p) : homeSel.add(p); upd(); draw(); };
    });
  };
  $("#search").oninput = draw; draw();
}
async function renameSelected() {
  const p = [...homeSel][0], f = homeFiles.find(x => x.path === p); if (!f) return;
  const nn = await inputBox("Rename", "Enter the new file name:", f.name, "New file name here"); if (!nn) return;
  const name = nn.toLowerCase().endsWith(".lrc") ? nn : nn + ".lrc";
  const to = f.dir + "\\" + name;
  try { await invoke("rename_file", { from: p, to }); toast("Renamed file successfully"); } catch (e) { toast("Rename failed! " + e); }
  homeSel.clear(); renderHome();
}
async function deleteSelected() {
  if (!(await confirmBox("Confirmation", "Are you sure you want to delete the selected LRC files?"))) return;
  try { await invoke("delete_files", { paths: [...homeSel] }); toast("Deleted the selected LRC files successfully"); } catch (e) { toast("Failed to delete some/all of the selected LRC files!"); }
  homeSel.clear(); renderHome();
}
async function openLrcDialog() {
  const p = await dialog.open({ multiple: false, filters: [{ name: "LRC files", extensions: ["lrc"] }] });
  if (p) openLrcPath(p);
}
async function openLrcPath(path) {
  try {
    const { lyrics, meta } = parseLrc(await invoke("read_text", { path }));
    if (!lyrics.length) return toast("Couldn't parse lyrics from the file. Check if the lrc file is properly formatted");
    newSession(); S.lyrics = lyrics; S.meta = meta; S.fileName = path.split(/[\\/]/).pop();
    if (!S.meta.ti) S.meta.ti = S.fileName.replace(/\.lrc$/i, "");
    go("editor");
  } catch (e) { toast("Oops! " + e); }
}
function newSession() { audio.pause(); audio = new Audio(); S = { lyrics: [], meta: { ti: "", ar: "", al: "", au: "", by: "" }, song: null, fileName: "", clipboard: S.clipboard || [], dirty: false }; }

/* ---------- CREATE ---------- */
function renderCreate() {
  setBar({ title: "New LRC file", back: true, actions: [{ icon: "✔", title: "Done", fn: doneCreate }] });
  $("#view").innerHTML = `<div class="pad">
    <label class="f">Song (optional, you can also select it later in the editor)</label>
    <div class="row"><button id="pick">Tap here to select a song</button><span class="songname" id="sn">${esc(S.song?.name || "")}</span></div>
    <label class="f">Paste the lyrics below</label>
    <textarea id="txt" rows="18" placeholder="Paste or type the lyrics here, one line per lyric">${esc(S.rawText || "")}</textarea></div>`;
  $("#pick").onclick = async () => { await pickSong(); $("#sn").textContent = S.song?.name || ""; };
  $("#txt").oninput = e => S.rawText = e.target.value;
}
function doneCreate() {
  const t = ($("#txt").value || "");
  const lines = t.split(/\r?\n/);
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (!lines.length) return toast("You haven't typed/pasted any lyrics");
  S.lyrics = lines.map(l => ({ ts: null, ly: l.trim(), sel: false }));
  if (S.song && !S.meta.ti) S.meta.ti = S.song.name.replace(/\.[^.]+$/, "");
  S.dirty = true; S.rawText = ""; viewStack = ["home"]; go("editor", false);
}
async function pickSong() {
  const p = await dialog.open({ multiple: false, filters: [{ name: "Audio", extensions: ["mp3", "wav", "ogg", "oga", "flac", "m4a", "aac", "opus", "wma", "webm"] }] });
  if (!p) return;
  S.song = { path: p, name: p.split(/[\\/]/).pop() };
  audio.pause(); audio = new Audio(convertFileSrc(p)); audio.preload = "metadata";
  if (!S.meta.ti) S.meta.ti = S.song.name.replace(/\.[^.]+$/, "");
}

/* ---------- EDITOR ---------- */
let playerCollapsed = false, lastActive = -1;
function stopRaf() { cancelAnimationFrame(rafId); }
function selCount() { return S.lyrics.filter(l => l.sel).length; }
function editorBar() {
  const n = selCount();
  const A = [];
  if (n) {
    A.push({ icon: "☑", title: "Select all", fn: () => { S.lyrics.forEach(l => l.sel = true); drawLyrics(); } });
    if (n === 1) A.push({ icon: "✎", title: "Edit lyric", fn: editSel }, { icon: "⏱", title: "Manually set the timestamp", fn: manualTs }, { icon: "⇡", title: "Insert lyrics before selected", fn: () => insertAt(false) }, { icon: "⇣", title: "Insert lyrics after selected", fn: () => insertAt(true) });
    A.push({ icon: "±", title: "Batch edit lyrics", fn: batchEdit }, { icon: "⎘", title: "Copy the selected lyrics", fn: copySel }, { icon: "🗑", title: "Delete selected", fn: deleteSel }, { icon: "✕", title: "Deselect", fn: () => { S.lyrics.forEach(l => l.sel = false); drawLyrics(); } });
  } else A.push({ icon: "＋", title: "Add a lyric", fn: () => insertAt(true) }, { icon: "📋", title: "Paste", fn: pasteLyrics }, { icon: "⚙", title: "Playback options", fn: playbackOptions }, { icon: "✔", title: "Done (finalize)", fn: () => go("finalize") });
  setBar({ title: n ? `${n} selected` : "Editor", back: true, search: false, actions: A });
}
function renderEditor() {
  $("#view").innerHTML = `<div id="lyrics"></div>
  <div id="player" class="${playerCollapsed ? "collapsed" : ""}">
    <div class="prow"><button class="sm" id="pcol" title="Expand or collapse the player">${playerCollapsed ? "▲" : "▼"}</button><span class="songname" id="sname"></span><button class="sm" id="psong">Select song</button></div>
    <div class="pbody"><div class="prow"><span class="tm" id="tcur">00:00.00</span><input type="range" id="seek" min="0" max="0" value="0"><span class="tm" id="tdur">00:00.00</span></div>
    <div class="prow" style="justify-content:center"><button class="sm" id="pback" title="Seek 5 seconds behind">⏪ 5s</button><button class="round" id="pplay" title="Play / Pause (Space)">▶</button><button class="sm" id="pfwd" title="Seek 5 seconds forward">5s ⏩</button></div>
    <div class="help" style="text-align:center">Space = play/pause · Enter = stamp next unstamped line · Click a line to select</div></div></div>`;
  editorBar(); drawLyrics(); bindPlayer();
}
function drawLyrics() {
  const box = $("#lyrics"); if (!box) return;
  if (!S.lyrics.length) { box.innerHTML = `<div class="empty"><div class="big">♪</div>No lyrics yet\nUse ＋ to add a lyric or 📋 to paste</div>`; editorBar(); return; }
  box.innerHTML = S.lyrics.map((l, i) => `<div class="lrow ${l.sel ? "sel" : ""}" data-i="${i}">
    <div class="tsbox"><button class="sm" data-a="dec" title="Decrease timestamp">−</button><span class="ts ${l.ts == null ? "none" : ""}" data-a="ts" title="Click to play from here">${l.ts == null ? "--:--.--" : fmt(l.ts)}</span><button class="sm" data-a="inc" title="Increase timestamp">+</button></div>
    <button class="sm stamp" data-a="stamp" title="Set timestamp to the current playback time">⏱</button>
    <div class="ly ${l.ly ? "" : "blank"}">${esc(l.ly)}</div></div>`).join("");
  box.querySelectorAll(".lrow").forEach(r => {
    const i = +r.dataset.i;
    r.onclick = e => {
      const a = e.target.dataset.a;
      if (a === "dec" || a === "inc") return nudge(i, a === "inc" ? settings.step : -settings.step);
      if (a === "stamp") return stamp(i);
      if (a === "ts") return playFrom(i);
      S.lyrics[i].sel = !S.lyrics[i].sel; r.classList.toggle("sel", S.lyrics[i].sel); editorBar();
    };
    r.ondblclick = e => { if (!e.target.dataset.a) { S.lyrics.forEach(l => l.sel = false); S.lyrics[i].sel = true; drawLyrics(); editSel(); } };
  });
  editorBar();
}
function needSong() { if (!audio.src || isNaN(audio.duration)) { toast("Player not ready — select a song first"); return false; } return true; }
function stamp(i) { if (!needSong()) return; S.lyrics[i].ts = clampTs(audio.currentTime * 1000); S.dirty = true; drawLyrics(); }
function nudge(i, d) { const l = S.lyrics[i]; if (l.ts == null) return toast("No timestamp set for the lyric item"); l.ts = clampTs(l.ts + d); S.dirty = true; if (audio.src && !isNaN(audio.duration)) audio.currentTime = l.ts / 1000; drawLyrics(); }
function playFrom(i) { const l = S.lyrics[i]; if (l.ts == null) return toast("No timestamp set for the lyric item"); if (!needSong()) return; audio.currentTime = l.ts / 1000; audio.play(); }
function bindPlayer() {
  const sn = $("#sname"), seek = $("#seek"), play = $("#pplay");
  const refresh = () => { sn.textContent = S.song ? S.song.name : "No song selected"; };
  refresh();
  $("#pcol").onclick = () => { playerCollapsed = !playerCollapsed; $("#player").classList.toggle("collapsed", playerCollapsed); $("#pcol").textContent = playerCollapsed ? "▲" : "▼"; };
  $("#psong").onclick = async () => { await pickSong(); bindPlayer(); };
  const setDur = () => { seek.max = Math.floor((audio.duration || 0) * 1000); $("#tdur").textContent = fmt((audio.duration || 0) * 1000); };
  audio.onloadedmetadata = setDur; if (audio.readyState >= 1) setDur();
  audio.onerror = () => toast("Failed to load the audio file");
  audio.onplay = () => play.textContent = "⏸"; audio.onpause = () => play.textContent = "▶"; audio.onended = () => play.textContent = "▶";
  play.textContent = audio.paused ? "▶" : "⏸";
  play.onclick = togglePlay;
  $("#pback").onclick = () => { if (needSong()) audio.currentTime = Math.max(0, audio.currentTime - 5); };
  $("#pfwd").onclick = () => { if (needSong()) audio.currentTime = Math.min(audio.duration, audio.currentTime + 5); };
  let dragging = false;
  seek.oninput = () => { dragging = true; if (needSong()) audio.currentTime = seek.value / 1000; };
  seek.onchange = () => dragging = false;
  stopRaf();
  const tick = () => {
    if (currentView !== "editor") return;
    const ms = audio.currentTime * 1000;
    if (!dragging) seek.value = ms;
    $("#tcur").textContent = fmt(ms);
    let act = -1; S.lyrics.forEach((l, i) => { if (l.ts != null && l.ts <= ms) act = i; });
    if (act !== lastActive) { const rows = $("#lyrics")?.children; if (rows) { rows[lastActive]?.classList?.remove("active"); rows[act]?.classList?.add("active"); if (!audio.paused) rows[act]?.scrollIntoView({ block: "center", behavior: "smooth" }); } lastActive = act; }
    rafId = requestAnimationFrame(tick);
  };
  lastActive = -1; tick();
}
function togglePlay() { if (!needSong()) return; audio.paused ? audio.play() : audio.pause(); }
document.addEventListener("keydown", e => {
  if (currentView !== "editor" || $("#modalRoot").children.length) return;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName)) return;
  if (e.code === "Space") { e.preventDefault(); togglePlay(); }
  else if (e.key === "Enter") { const i = S.lyrics.findIndex(l => l.ts == null); if (i >= 0) { e.preventDefault(); stamp(i); $("#lyrics").children[i]?.scrollIntoView({ block: "nearest" }); } }
  else if (e.key === "Delete" && selCount()) deleteSel();
  else if (e.ctrlKey && e.key.toLowerCase() === "a") { e.preventDefault(); S.lyrics.forEach(l => l.sel = true); drawLyrics(); }
});
async function editSel() {
  const l = S.lyrics.find(x => x.sel); if (!l) return;
  const v = await inputBox("Edit", "Enter the modified lyric:", l.ly, "Modified lyric here"); if (v == null) return;
  l.ly = v.trim(); S.dirty = true; drawLyrics();
}
async function manualTs() {
  const l = S.lyrics.find(x => x.sel); if (!l) return;
  const v = await inputBox("Set timestamp", "Enter the timestamp (mm:ss.xx)", l.ts == null ? "" : fmt(l.ts), "00:00.00"); if (v == null) return;
  const t = parseTs(v); if (t == null) return toast(/^\d\d[:.](\d\d)/.test(v) && +v.slice(3, 5) >= 60 ? "Seconds must be less than 60" : "Invalid time");
  l.ts = t; S.dirty = true; drawLyrics();
}
async function insertAt(after) {
  const idx = S.lyrics.findIndex(x => x.sel);
  const v = await modal({ title: "Insert", body: `<p>Enter the lyrics to insert (one per line):</p><textarea id="mi" rows="6"></textarea>`, buttons: [["Cancel", null], ["Insert", b => $("#mi", b).value]] });
  if (!v || !v.trim()) return;
  const items = v.split(/\r?\n/).map(s => ({ ts: null, ly: s.trim(), sel: false }));
  const pos = idx < 0 ? S.lyrics.length : (after ? idx + 1 : idx);
  S.lyrics.splice(pos, 0, ...items); S.lyrics.forEach(l => l.sel = false); S.dirty = true; drawLyrics();
}
async function deleteSel() {
  const n = selCount(); if (!n) return;
  const c = await modal({ title: "Delete", body: `<p>Choose what to delete</p>`, buttons: [["Cancel", null], ["Delete timestamps only", "ts"], ["Delete both timestamps and the lyrics", "all", "danger"]] });
  if (!c) return;
  if (c === "ts") S.lyrics.forEach(l => { if (l.sel) { l.ts = null; l.sel = false; } }); else S.lyrics = S.lyrics.filter(l => !l.sel);
  S.dirty = true; drawLyrics();
}
async function batchEdit() {
  const v = await inputBox("Batch Edit", "Offset for the timestamps of the selected lyrics (milliseconds, can be negative)", "0"); if (v == null) return;
  const d = parseInt(v, 10); if (isNaN(d)) return toast("Invalid time");
  S.lyrics.forEach(l => { if (l.sel && l.ts != null) l.ts = clampTs(l.ts + d); }); S.dirty = true; drawLyrics();
}
async function copySel() {
  S.clipboard = S.lyrics.filter(l => l.sel).map(l => ({ ts: l.ts, ly: l.ly, sel: false }));
  try { await navigator.clipboard.writeText(S.clipboard.map(l => l.ly).join("\n")); } catch (e) { }
  toast("Copied the lyrics to the internal clipboard");
}
async function pasteLyrics() {
  let items = S.clipboard.map(l => ({ ...l }));
  try { const t = await navigator.clipboard.readText(); if (t && t.trim() && (!items.length || items.map(l => l.ly).join("\n") !== t)) items = t.split(/\r?\n/).map(s => ({ ts: null, ly: s.trim(), sel: false })); } catch (e) { }
  if (!items.length) return toast("Nothing to paste");
  const idx = S.lyrics.findIndex(x => x.sel);
  S.lyrics.splice(idx < 0 ? S.lyrics.length : idx + 1, 0, ...items); S.dirty = true; drawLyrics();
}
async function playbackOptions() {
  const v = await modal({ title: "Media player playback options", body: `<p id="sp">Speed: ${Math.round(audio.playbackRate * 100)}%</p><input type="range" id="spd" min="25" max="200" step="5" value="${Math.round(audio.playbackRate * 100)}" style="width:100%"><p class="help">Playback speed keeps the original pitch.</p>`, buttons: [["Reset", "r", "flat"], ["Done", true]] });
  if (v === "r") audio.playbackRate = 1;
}
document.addEventListener("input", e => { if (e.target.id === "spd") { audio.preservesPitch = true; audio.playbackRate = e.target.value / 100; $("#sp").textContent = `Speed: ${e.target.value}%`; } });

/* ---------- FINALIZE ---------- */
function renderFinalize() {
  setBar({ title: "Finalization", back: true, actions: [{ icon: "⎘", title: "Copy LRC contents", fn: async () => { try { await navigator.clipboard.writeText(serializeLrc()); toast("Successfully copied the LRC file data into the System Clipboard!"); } catch (e) { toast("Failed to fetch the System Clipboard Service!"); } } }] });
  const m = S.meta;
  const defName = (S.fileName || ((m.ti || S.song?.name?.replace(/\.[^.]+$/, "") || "lyrics") + ".lrc")).replace(/\.lrc$/i, "") + ".lrc";
  S.fileName = S.fileName || defName;
  $("#view").innerHTML = `<div class="pad">
   <label class="f">Song name</label><input type="text" id="m_ti" value="${esc(m.ti)}" placeholder="Song name here">
   <label class="f">Artist name</label><input type="text" id="m_ar" value="${esc(m.ar)}" placeholder="Artist name here">
   <label class="f">Album name</label><input type="text" id="m_al" value="${esc(m.al)}" placeholder="Album name here">
   <label class="f">Composer</label><input type="text" id="m_au" value="${esc(m.au)}" placeholder="Composer name here">
   <label class="f">LRC creator</label><input type="text" id="m_by" value="${esc(m.by)}" placeholder="LRC creator name here">
   <label class="f">File name to save</label>
   <div class="row"><input type="text" id="fname" value="${esc(S.fileName)}" placeholder="File name here"><button class="flat" id="asSong" ${S.song ? "" : "disabled"}>Set as the song file name</button></div>
   <div class="path">Save location: ${esc(settings.saveLocation)}</div>
   <div class="row"><button id="save">Save</button><button class="flat" id="saveAs">Save as...</button></div></div>`;
  ["ti", "ar", "al", "au", "by"].forEach(k => $("#m_" + k).oninput = e => S.meta[k] = e.target.value);
  $("#fname").oninput = e => S.fileName = e.target.value;
  $("#asSong").onclick = () => { $("#fname").value = S.fileName = S.song.name.replace(/\.[^.]+$/, "") + ".lrc"; };
  $("#save").onclick = () => doSave();
  $("#saveAs").onclick = async () => {
    const p = await dialog.save({ defaultPath: settings.saveLocation + "\\" + (S.fileName || "lyrics.lrc"), filters: [{ name: "LRC", extensions: ["lrc"] }] });
    if (p) doSave(p);
  };
}
async function doSave(fullPath) {
  let name = (S.fileName || "").trim();
  if (!fullPath) {
    if (!name) return toast("File name here");
    if (!/\.lrc$/i.test(name)) name += ".lrc";
    fullPath = settings.saveLocation.replace(/[\\/]+$/, "") + "\\" + name;
    if (await invoke("path_exists", { path: fullPath })) {
      if (!(await confirmBox("Warning", `File '${name}' already exists in ${settings.saveLocation}. Are you sure you want to overwrite it?`, "Overwrite", "Cancel"))) return;
    }
  }
  try { await invoke("write_text", { path: fullPath, contents: serializeLrc() }); S.dirty = false; toast("Successfully saved the lyrics file in " + fullPath); }
  catch (e) { await modal({ title: "Whoops! An error occurred!", body: `<p>${esc(String(e))}</p><p>Try changing the save location and/or the file name</p>` }); }
}

/* ---------- SETTINGS ---------- */
function renderSettings() {
  setBar({ title: "Settings", back: true });
  $("#view").innerHTML = `<div class="pad">
   <div class="setrow"><h3>Read location</h3><div class="help">Location for reading lyric files. Sub directories will also be scanned</div><div class="path">${esc(settings.readLocation)}</div><button id="chRead">Change</button> <button class="flat" id="rsRead">Reset</button></div>
   <div class="setrow"><h3>Save location</h3><div class="help">Location for saving lyric files</div><div class="path">${esc(settings.saveLocation)}</div><button id="chSave">Change</button> <button class="flat" id="rsSave">Reset</button></div>
   <div class="setrow"><h3>Timestamp step amount</h3><div class="help">Timestamps will be adjusted by this amount of milliseconds in the editor. Only the two most significant digits of the milliseconds are shown in the editor</div><input type="number" id="step" min="1" max="60000" value="${settings.step}" style="width:140px"></div>
   <div class="setrow"><h3>Save with three digit milliseconds</h3><div class="help">Useful for applications that expect three digit millisecond timestamps. If unsure, keep it off.</div><label class="sw"><input type="checkbox" id="three" ${settings.threeDigit ? "checked" : ""}> Enabled</label></div>
   <div class="setrow"><h3>Save lyrics with a leading space</h3><div class="help">Useful for applications that expect a space between the timestamp and the lyric. If unsure, keep it off.</div><label class="sw"><input type="checkbox" id="lead" ${settings.leadingSpace ? "checked" : ""}> Enabled</label></div>
   <div class="setrow"><h3>Theme</h3><select id="theme" style="width:200px"><option value="light">Light</option><option value="dark">Dark</option><option value="darker">Darker</option></select></div>
   <div class="setrow"><h3>About</h3><p>LRC Editor ${APP_VERSION} for Windows<br>Original Android app by <b>Spikatrix</b> — github.com/Spikatrix/LRC-Editor<br>Made with ♥ (and a lot of code :p)</p></div></div>`;
  $("#theme").value = settings.theme;
  const pickDir = async key => { const p = await dialog.open({ directory: true, defaultPath: settings[key] }); if (p) { settings[key] = p; persist(); renderSettings(); } };
  $("#chRead").onclick = () => pickDir("readLocation"); $("#chSave").onclick = () => pickDir("saveLocation");
  const reset = async key => { settings[key] = await invoke("default_lyrics_dir"); persist(); renderSettings(); };
  $("#rsRead").onclick = () => reset("readLocation"); $("#rsSave").onclick = () => reset("saveLocation");
  $("#step").onchange = e => { settings.step = Math.max(1, parseInt(e.target.value, 10) || 100); persist(); };
  $("#three").onchange = e => { settings.threeDigit = e.target.checked; persist(); };
  $("#lead").onchange = e => { settings.leadingSpace = e.target.checked; persist(); };
  $("#theme").onchange = e => { settings.theme = e.target.value; applyTheme(); persist(); };
}

/* ---------- boot ---------- */
(async () => {
  await loadSettings();
  const lf = await invoke("launch_file").catch(() => null);
  if (lf) openLrcPath(lf); else render();
})();
