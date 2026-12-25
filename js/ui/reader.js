// Reader screen. The sentence engine is an explicit state machine:
//   typing ──(all chars shown / tap)──▶ holding ──(auto delay)──▶ next sentence
// Pause freezes the current phase and resume continues it (fixes the Expo bugs #3 #13 #15 #22 #24 #29).
import * as audio from '../audio.js';
import { keepAwake } from '../wake.js';
import { saveState, saveDefaults } from '../store/library.js';
import { flushAll } from '../store/db.js';
import { openAssets, closeAssets, assetUrl, assetText } from '../core/assets.js';
import { findNote } from '../core/epub.js';
import { FONTS, THEMES, SOUNDS, ALT_FONT } from '../settings.js';
import { dimLevel, setDim } from '../dim.js';
import { IDLE_CAP, countWords, statRows } from '../stats.js';

const $ = s => document.querySelector(s);
const textEl = $('#text'), boxEl = $('#textBox'), readerEl = $('#reader');

let book = null;      // { id, parsed, state }
let S = null;         // settings of the current book (#28)
const R = { idx: 0, chars: [], fn: [], shown: 0, phase: 'idle', paused: false, timer: null, holdLeft: 0, holdStart: 0, words: [], wi: 0, nonSpace: 0,
  quote: null, fresh: false, rampT0: 0 };
let onExit = () => {};

// ---------------------------------------------------------------- public
export function openReader(b, { exit }) {
  book = b; S = b.state.settings; onExit = exit;
  R.paused = true; readerEl.classList.add('paused');     // never auto-start: the owner taps the middle to read (#39)
  openAssets(b.id);
  indexImages();
  applySettings();
  show(Math.min(b.state.index || 0, b.parsed.sentences.length - 1), { instant: true });
}
export function closeReader() {
  if (book) { R.paused = true; track(); }
  endRest(); setFullscreen(false); closeViewer(); closeSheets(); clear(); R.phase = 'idle'; keepAwake(false); persist(); flushAll(); closeAssets(); book = null;
}

// ---------------------------------------------------------------- reading records (#40)
// track() runs after every state change and input: it adds the time since its last call if the reader was
// active then (visible, not paused), at most IDLE_CAP (no input for minutes in manual mode = not reading).
const ST = { on: false, last: 0 };
// Pointer events, or touch events where there are none (Safari 12: every browser on iOS 12, the owner's iPad Air).
const PTR = window.PointerEvent ? { down: 'pointerdown', move: 'pointermove', up: ['pointerup', 'pointercancel', 'pointerleave'] }   // ios12-ok: feature check
  : { down: 'touchstart', move: 'touchmove', up: ['touchend', 'touchcancel'] };
const pt = e => (e.touches ? e.touches[0] || e.changedTouches[0] : e);   // the finger or the pointer
function track() {
  const st = book && book.state.stats, now = Date.now();
  if (st && ST.on) st.activeMs += Math.min(now - ST.last, IDLE_CAP);
  ST.on = !!st && !R.paused && document.visibilityState === 'visible'; ST.last = now;
}
function countRead(i) {             // sentence i was read and the reader moves on to i + 1
  const st = book.state.stats; if (!st) return;
  st.sentences++; st.words += countWords(sentences()[i] || '');
  if (!st.startedAt && !st.preTracking) st.startedAt = Date.now();
  if (i + 1 >= sentences().length - 1 && !st.finishedAt) st.finishedAt = Date.now();
}

// ---------------------------------------------------------------- engine
const sentences = () => book.parsed.sentences;
const sceneAt = i => !!(book.parsed.breaks && book.parsed.breaks.includes(i));
// A chapter that starts straight on its text (#62): nothing else on screen says that a new one begins. Not right after
// a heading ("Partie I"), which already announces it.
const cueAt = i => !!S.chapterCue && i > 0 && book.parsed.chapters.some(c => c.start === i)
  && !book.parsed.headings.includes(i) && !book.parsed.headings.includes(i - 1);
function clear() { clearTimeout(R.timer); R.timer = null; }

function show(i, { instant = false } = {}) {
  clear();
  R.idx = Math.max(0, Math.min(i, sentences().length - 1));
  const text = sentences()[R.idx] || '';
  const heading = book.parsed.headings.includes(R.idx);
  textEl.className = heading ? 'heading' : '';
  // First sentence of a new scene / point of view (#42): * * * above it, and the box fades in.
  const scene = !!S.sceneBreaks && sceneAt(R.idx);
  boxEl.classList.toggle('scene', scene);
  const cue = cueAt(R.idx);
  boxEl.classList.toggle('chap', cue);
  showPics(R.idx);
  boxEl.scrollTop = 0;
  updateHud();
  track();
  persist();
  R.fresh = false;
  if (S.rsvp && !heading && !instant) {
    textEl.classList.add('rsvp');
    ({ words: R.words, pos: R.wpos } = rsvpTokens(text)); R.wi = 0; R.phase = 'typing'; R.quote = quoteDepthAt(R.idx);
    // A scene change gets its own frame (* * * alone, #56) before the first word, instead of a mark over that word.
    if (scene) { boxEl.classList.remove('scene'); R.words.unshift(SCENE); R.wpos.unshift(null); }
    if (cue) { boxEl.classList.remove('chap'); R.words.unshift(CHAP); R.wpos.unshift(null); }
    if (!R.paused) { if (eyeRestDue()) startRest(); else rsvpTick(); }
    return;
  }
  // Shown whole in RSVP mode (open, prev / next, chapter jump): resuming plays it from its first word (#44).
  R.fresh = !!S.rsvp && !heading;
  build(text, heading);
  if (instant || !S.typewriter || S.rsvp) return finishTyping();
  R.phase = 'typing';
  if (!R.paused) tick();
}

function build(text, heading) {
  textEl.textContent = '';
  R.chars = []; R.fn = []; R.shown = 0; R.nonSpace = 0;
  const frag = document.createDocumentFragment();
  // Footnote markers (#30): `pos` is a UTF-16 offset in the sentence; chars are code points.
  const marks = ((book.parsed.notes || {})[R.idx] || []).map(m => ({ ...m, cp: [...text.slice(0, m.pos != null ? m.pos : text.length)].length }));
  const addMarks = () => { while (marks.length && marks[0].cp <= R.chars.length) frag.appendChild(footMark(marks.shift())); };
  // The book's italic / bold (#55): ranges are UTF-16 offsets, chars are code points.
  const cp = o => [...text.slice(0, o)].length;
  const emph = ((book.parsed.styles || {})[R.idx] || []).map(([a, b, k]) => [cp(a), cp(b), EMPH_CLASS[k]]);
  for (const part of text.split(/(\s+)/)) {
    const { bold, orp } = S.bionic && !heading ? bionicSplit(part) : { bold: 0, orp: -1 };
    let i = 0;
    for (const ch of part) {
      addMarks();
      const el = document.createElement(i < bold || i === orp ? 'b' : 'span');
      el.textContent = ch; el.className = i === orp ? 'h orp' : 'h';
      for (const [a, b, c] of emph) if (R.chars.length >= a && R.chars.length < b) el.classList.add(c);
      frag.appendChild(el); R.chars.push(el); i++;
    }
  }
  marks.forEach(m => { m.cp = R.chars.length; }); addMarks();
  textEl.appendChild(frag);
}

function tick() {
  if (R.paused || R.phase !== 'typing') return;
  if (R.shown >= R.chars.length) return finishTyping();
  const el = R.chars[R.shown++];
  el.classList.remove('h');
  for (const f of R.fn) if (f.cp <= R.shown) f.el.classList.remove('h');
  if (/\S/.test(el.textContent) && ++R.nonSpace % S.blipEvery === 0
    && (R.chars.length - R.shown) / S.cps >= audio.latency()) audio.blip(S.sound);   // heard after the text ends: skip
  if (R.shown % 10 === 0) followCursor(el);
  R.timer = setTimeout(tick, 1000 / S.cps);
}

function followCursor(el) {        // long sentences: keep the line being typed visible (#21)
  const bottom = el.offsetTop + el.offsetHeight - boxEl.scrollTop;
  if (bottom > boxEl.clientHeight - 8) boxEl.scrollTop += bottom - boxEl.clientHeight + 40;
}

// ---------------------------------------------------------------- RSVP (#44–#51)
// Tokens: punctuation standing alone (French spacing: « mot », vraiment ?, — Oui) sticks to its word, so
// « Bonjour » is one frame and a longer quote opens on « Je and closes on viens » (#50).
const OPENERS = /^[«“‘„"'(\[¿¡—–-]+$/;
// `pos` = [from, to) of each token in the sentence (UTF-16), to style the book's italic / bold words (#55).
function rsvpTokens(text) {
  const raw = [], out = [], pos = [], re = /\S+/g;
  for (let m; (m = re.exec(text));) raw.push(m);   // no matchAll in Safari 12
  let carry = '', from = -1;
  raw.forEach((m, i) => {
    const t = m[0], end = m.index + t.length;
    if (!/[\p{L}\p{N}]/u.test(t)) {
      if (OPENERS.test(t) && i < raw.length - 1) { carry += t + ' '; if (from < 0) from = m.index; return; }
      if (out.length) { out[out.length - 1] += ' ' + t; pos[pos.length - 1][1] = end; return; }
      carry += t + ' '; if (from < 0) from = m.index; return;
    }
    out.push(carry + t); pos.push([from < 0 ? m.index : from, end]); carry = ''; from = -1;
  });
  if (carry.trim()) { out.push(carry.trim()); pos.push([from, text.length]); }
  return { words: out, pos };
}
const SCENE = '\u0000scene';                  // RSVP frame showing * * * alone (#56)
const CHAP = '\u0000chap';                    // same for a new untitled chapter (#62)
const EMPH_CLASS = { i: 'ital', b: 'bld' };
function emphAt(i, [a, b]) {                   // classes of the book's italic / bold runs over [a, b) of sentence i
  return [...new Set(((book.parsed.styles || {})[i] || []).filter(([x, y]) => x < b && y > a).map(([, , k]) => EMPH_CLASS[k]))];
}
// The letter the eye fixes (optimal recognition point), counted on the word itself, not its punctuation.
function orpIndex(tok) {
  const s = tok.search(/[\p{L}\p{N}]/u); if (s < 0) return 0;
  const core = (tok.slice(s).match(/^[\p{L}\p{N}\p{M}'’-]*[\p{L}\p{N}\p{M}]/u) || [])[0] || tok[s];
  const n = core.length;
  let p = s + (n <= 1 ? 0 : Math.floor((n - 1) / 2.5) + (n > 5 ? 1 : 0));
  while (p < s + n - 1 && !/[\p{L}\p{N}]/u.test(tok[p])) p++;        // c’est, dit-il: never on ’ or -
  return p;
}
// Bionic on a whole sentence: the bold is counted on the word, not its punctuation (vraiment ?, l’homme, « Oui).
// With RSVP on it matches the word-by-word frames: bold up to the red fixation letter, so pausing, prev / next or
// the end of a manual sentence keep the red letters. Returns code-point counts; orp -1 = no red letter.
function bionicSplit(part) {
  const s = part.search(/[\p{L}\p{N}]/u);
  if (s < 0) return { bold: 0, orp: -1 };
  if (S.rsvp) { const p = [...part.slice(0, orpIndex(part))].length; return { bold: p, orp: p }; }
  const core = (part.slice(s).match(/^[\p{L}\p{N}\p{M}'’-]*[\p{L}\p{N}\p{M}]/u) || [])[0] || part[s];
  return { bold: [...part.slice(0, s)].length + Math.ceil([...core].length / 2), orp: -1 };
}

// Dialogue (#46): a paragraph opening with a dash is dialogue; so is anything between « » / “ ” (which can span
// sentences, so the depth at the start of a sentence is counted from its paragraph's first sentence).
const QUOTE_DELTA = t => (t.match(/[«“]/g) || []).length - (t.match(/[»”]/g) || []).length;
const DASH_LINE = /^[—–-]\s/;
function paraStart(i) {
  const ps = book.parsed.paras; if (!ps || !ps.length) return i;
  let lo = 0, hi = ps.length - 1, ans = 0;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (ps[m] <= i) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ps[ans];
}
function quoteDepthAt(i) {
  const p = paraStart(i); let d = 0;
  for (let k = p; k < i; k++) d = Math.max(0, d + QUOTE_DELTA(sentences()[k]));
  return { dash: DASH_LINE.test(sentences()[p] || ''), depth: d };
}
const isDialogue = i => { const q = quoteDepthAt(i); return q.dash || q.depth > 0 || /[«“”»]/.test(sentences()[i]); };

// Speed (#47): after each resume start rsvpRampFrom slower and reach `wpm` in rsvpRamp seconds; then drift by up to
// ±rsvpVary along two slow waves (47 s and 17 s), so the pace never feels mechanical.
function rsvpWpm() {
  const t = (performance.now() - R.rampT0) / 1000, ramp = S.rsvpRamp;
  let w = S.wpm;
  if (t < ramp) w -= S.rsvpRampFrom * (1 - t / ramp);
  else { const u = t - ramp; w += S.rsvpVary * (0.6 * Math.sin(u * 2 * Math.PI / 47) + 0.4 * Math.sin(u * 2 * Math.PI / 17)); }
  return Math.max(50, w);
}

// The fixation letter sits on the exact middle of the screen for every word (#45): left part right-aligned,
// fixation letter, right part left-aligned. Bionic: everything up to the fixation letter is bold.
function renderWord(tok, dialogue, emph = []) {
  const p = orpIndex(tok), chars = [...tok.slice(0, p)], rest = tok.slice(p), o = [...rest][0] || '';
  const right = rest.slice(o.length);
  const l = document.createElement(S.bionic ? 'b' : 'span'); l.className = 'rl'; l.textContent = chars.join('');
  const m = document.createElement('b'); m.className = 'orp'; m.textContent = o;
  const r = document.createElement('span'); r.className = 'rr'; r.textContent = right;
  textEl.textContent = '';
  textEl.append(l, m, r);
  textEl.style.setProperty('--rsvp-n', 2 * Math.max(chars.length, [...right].length) + 1);
  // Dialogue (#46) is a border, no longer italic: italic now means the book's own italic (#55).
  textEl.classList.toggle('dlg-border', dialogue && S.rsvpDialogue === 'border');
  textEl.classList.toggle('dlg-grey', dialogue && S.rsvpDialogue === 'grey');
  textEl.classList.remove('scene-card', 'chap-card');
  for (const c of Object.values(EMPH_CLASS)) textEl.classList.toggle(c, emph.includes(c));
}
function renderCard(chap) {
  textEl.textContent = chap ? '' : '*\u00a0\u00a0*\u00a0\u00a0*';   // the chapter ornament is all CSS
  textEl.classList.remove('dlg-border', 'dlg-grey', ...Object.values(EMPH_CLASS));
  textEl.classList.add(chap ? 'chap-card' : 'scene-card');
  textEl.style.setProperty('--rsvp-n', 7);
}

function rsvpTick() {
  if (R.paused || R.phase !== 'typing') return;
  if (R.wi >= R.words.length) return finishTyping();
  const w = R.words[R.wi++], q = R.quote;
  if (w === SCENE) { renderCard(false); R.timer = setTimeout(rsvpTick, SCENE_BEAT); return; }
  if (w === CHAP) { renderCard(true); R.timer = setTimeout(rsvpTick, Math.max(SCENE_BEAT, S.rsvpChapterPause)); return; }
  const opens = /[«“]/.test(w);
  q.depth = Math.max(0, q.depth + QUOTE_DELTA(w));
  renderWord(w, q.dash || q.depth > 0 || opens || /[»”]/.test(w), emphAt(R.idx, R.wpos[R.wi - 1]));
  audio.blip(S.sound);
  const last = R.wi >= R.words.length;        // its pause comes from rsvpEndPause (finishTyping)
  const pause = last ? 1 : /[.!?…:;][»”"')\]]*$/.test(w) ? 2 : /,[»”"')\]]*$/.test(w) ? 1.5 : 1;
  R.timer = setTimeout(rsvpTick, 60000 / rsvpWpm() * pause);
}

// Chapter change (#51): one pause per chapter: on its title, or on the last word before it when it has none
// (or on its ◆ frame when that is on, #62).
const SCENE_BEAT = 1500;
function chapterPauseAt(i) {
  if (!S.rsvp) return 0;
  const starts = i2 => book.parsed.chapters.some(c => c.start === i2);
  const heading = i2 => book.parsed.headings.includes(i2);
  return heading(i) || (starts(i + 1) && !heading(i + 1) && !cueAt(i + 1)) ? S.rsvpChapterPause : 0;
}

function finishTyping() {
  clear(); audio.stop();
  const rsvp = textEl.classList.contains('rsvp');
  // RSVP in auto mode flows into the next sentence on its last word (#44); manual RSVP still shows the sentence.
  if (rsvp && !S.auto) { textEl.className = ''; build(sentences()[R.idx], false); }
  R.chars.forEach(c => c.classList.remove('h'));
  R.fn.forEach(f => f.el.classList.remove('h'));
  R.shown = R.chars.length;
  R.phase = 'holding';
  const extra = (picsAt.has(R.idx) ? 2500 : 0) + (!S.rsvp && ((S.sceneBreaks && sceneAt(R.idx + 1)) || cueAt(R.idx + 1)) ? SCENE_BEAT : 0)   // a beat before the scene changes (#42); RSVP: the * * * frame (#56)
    + chapterPauseAt(R.idx);
  R.holdLeft = extra + (rsvp ? S.rsvpEndPause + (isDialogue(R.idx) ? S.rsvpDialoguePause : 0)
    : S.rsvp ? (chapterPauseAt(R.idx) ? 0 : S.autoBase) : S.autoBase + sentences()[R.idx].length * S.autoPerChar);
  hold();
}

// Eye rest (#48): every `eyeRest` minutes of RSVP reading, a `eyeRestFor` s countdown, then reading goes on.
// A pause at least as long as the rest counts as one.
const EYE = { acc: 0, last: 0, pausedAt: 0, resting: false, left: 0, timer: null };
function eyeClock() {
  const now = performance.now();
  if (EYE.last) EYE.acc += now - EYE.last;
  EYE.last = R.paused || !S.rsvp ? 0 : now;
}
function eyeRestDue() { eyeClock(); return S.rsvp && S.eyeRest > 0 && EYE.acc >= S.eyeRest * 60000; }
function startRest() {
  setPaused(true);
  EYE.acc = 0; EYE.resting = true; EYE.left = S.eyeRestFor;
  textEl.textContent = '';
  readerEl.classList.add('resting'); $('#eyeRest').hidden = false;
  $('#eyeCount').textContent = EYE.left;
  updateWake();
  EYE.timer = setInterval(() => {
    if (--EYE.left > 0) { $('#eyeCount').textContent = EYE.left; return; }
    endRest(); audio.next(S.sound); setPaused(false);
  }, 1000);
}
function endRest() {
  if (!EYE.resting) return;
  clearInterval(EYE.timer); EYE.resting = false;
  readerEl.classList.remove('resting'); $('#eyeRest').hidden = true;
  updateWake();
}

function hold() {
  clear();
  if (!S.auto || R.paused || R.phase !== 'holding') return;
  R.holdStart = performance.now();
  R.timer = setTimeout(() => next(true), R.holdLeft);
}

function next(auto = false) {
  if (R.idx >= sentences().length - 1) { R.phase = 'done'; return; }
  audio.next(auto ? 'off' : S.sound);
  countRead(R.idx);
  show(R.idx + 1);
}

function setPaused(p) {
  endRest();                                   // any pause / resume / page turn ends an eye rest (#48)
  if (p === R.paused) return;
  if (p && R.phase === 'holding' && R.timer) R.holdLeft = Math.max(400, R.holdLeft - (performance.now() - R.holdStart));
  R.paused = p; clear();
  track();
  eyeClock();
  if (p) EYE.pausedAt = performance.now();
  else {
    if (performance.now() - EYE.pausedAt >= S.eyeRestFor * 1000) EYE.acc = 0;
    R.rampT0 = performance.now();              // every resume speeds up from rsvpRampFrom slower (#47)
  }
  readerEl.classList.toggle('paused', p);
  updateWake();
  if (!p) {
    if (S.rsvp && R.fresh) show(R.idx);        // sentence shown whole → RSVP from its first word (#44)
    else if (R.phase === 'typing') (S.rsvp && R.words.length && textEl.classList.contains('rsvp') ? rsvpTick : tick)();
    else if (R.phase === 'holding') hold();
  }
}

function updateWake() { keepAwake(!!book && S.keepAwake && (S.auto || S.rsvp) && (!R.paused || EYE.resting)); }
function persist() { if (book) saveState(book.id, { ...book.state, index: R.idx, settings: S }); }

// ---------------------------------------------------------------- input
// Long-press selects a word (Android's menu then offers the french / english apps, #4). A selection must never
// turn the page: neither the long-press itself nor the tap that dismisses the selection afterwards.
let selAtDown = false;
$('#stage').addEventListener(PTR.down, () => { selAtDown = !getSelection().isCollapsed; });
document.addEventListener('selectionchange', () => {
  const sel = getSelection();
  if (book && !R.paused && !sel.isCollapsed && textEl.contains(sel.anchorNode)) setPaused(true);   // auto mode waits
});
$('#stage').addEventListener('click', e => {
  if (!book) return;
  track();                                       // any tap = the owner is there (#40)
  if (S.fullscreen) setFullscreen(true);        // re-enter after the back gesture left it (a tap is required)
  if (selAtDown || !getSelection().isCollapsed) { selAtDown = false; return; }
  audio.unlock();
  const x = e.clientX / window.innerWidth;
  if (S.rsvp && x > 0.7) rsvpStep(1);
  else if (S.rsvp && x < 0.3) rsvpStep(-1);
  else if (x > 0.7) { if (R.phase === 'typing') finishTyping(); else if (R.paused) pausedStep(1); else next(); }
  else if (x < 0.3) { endRest(); show(R.idx - 1, { instant: true }); }
  else setPaused(!R.paused);
});
// Paused + prev / next (#58): turn the page but stay paused; the sentence is shown whole and auto / typing waits
// for a tap on the middle.
function pausedStep(d) {
  endRest();
  if (d > 0 && R.idx < sentences().length - 1) { audio.next(S.sound); countRead(R.idx); }
  show(R.idx + d, { instant: true });
}
// RSVP prev / next (#44 #49): pause and show the sentence whole. Back first shows the current sentence whole when
// it was only seen word by word; resuming then plays it from its first word.
function rsvpStep(d) {
  setPaused(true);
  const whole = !textEl.classList.contains('rsvp');
  if (d < 0) return show(whole ? R.idx - 1 : R.idx, { instant: true });
  if (R.idx >= sentences().length - 1) return show(R.idx, { instant: true });
  audio.next(S.sound);
  countRead(R.idx);
  show(R.idx + 1, { instant: true });
}
document.addEventListener('keydown', e => {
  if (!book) return;
  track();
  if (!$('#viewer').hidden) { if (e.key === 'Escape') closeViewer(); return; }
  if (!$('#sheetBg').hidden) return;                          // typing in a sheet (notes) must not turn pages
  if (e.key === 'ArrowRight' || e.key === ' ') { e.preventDefault(); $('#stage').dispatchEvent(new MouseEvent('click', { clientX: innerWidth * 0.9 })); }
  if (e.key === 'ArrowLeft') { if (S.rsvp) rsvpStep(-1); else show(R.idx - 1, { instant: true }); }
  if (e.key === 'p') setPaused(!R.paused);
});
$('#btnAuto').onclick = () => { audio.unlock(); set('auto', !S.auto); };
$('#btnSettings').onclick = () => { setPaused(true); openSheet('settings'); };
$('#btnChapters').onclick = () => { setPaused(true); openSheet('chapters'); };
$('#btnNotes').onclick = () => { setPaused(true); openSheet('notes'); };
$('#btnGallery').onclick = () => { setPaused(true); openSheet('gallery'); };
$('#btnWords').onclick = () => { setPaused(true); openSheet('words'); };

// ---------------------------------------------------------------- HUD & chapters (#8 #9)
function chapterIndex(i) {
  const ch = book.parsed.chapters; let lo = 0, hi = ch.length - 1, ans = 0;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (ch[m].start <= i) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans;
}
function chapterProgress(ci, i) {
  const ch = book.parsed.chapters, start = ch[ci].start, end = ch[ci + 1] ? ch[ci + 1].start : sentences().length;
  return Math.min(1, (i - start + 1) / Math.max(1, end - start));
}
function updateHud() {
  const ci = chapterIndex(R.idx), cp = chapterProgress(ci, R.idx);
  $('#hudTitle').textContent = (book.parsed.chapters[ci] || {}).title || book.parsed.meta.title;
  $('#chBar > div').style.width = (cp * 100).toFixed(1) + '%';
  $('#pct').textContent = `${Math.round(cp * 100)}% · ${Math.round((R.idx + 1) / sentences().length * 100)}%`;
  $('#btnAuto').textContent = S.auto ? '❚❚' : '▶';
  $('#btnAuto').classList.toggle('on', S.auto);
}
// Read / unread (#41): chapters before the current one are read, unless the owner long-pressed one to say otherwise.
// Overrides live in state.chapterMarks, keyed by title + opening text (not the index: survives a re-parse).
const chapterKey = c => c.title + '\u0001' + sentences().slice(c.start, c.start + 3).join(' ').slice(0, 120);
function renderChapters() {
  const list = $('#chapterList'), ch = book.parsed.chapters, cur = chapterIndex(R.idx);
  const marks = book.state.chapterMarks || (book.state.chapterMarks = {});
  const isRead = i => { const v = marks[chapterKey(ch[i])]; return v != null ? v : i < cur; };
  list.innerHTML = '';
  ch.forEach((c, i) => {
    const li = document.createElement('li');
    li.style.paddingLeft = (6 + c.depth * 14) + 'px';
    const len = (ch[i + 1] ? ch[i + 1].start : sentences().length) - c.start;
    li.textContent = c.title;
    const small = document.createElement('small');
    const paint = () => {
      const k = chapterKey(c), mark = k in marks ? (marks[k] ? ' · ✓ marked read' : ' · marked unread') : '';
      small.textContent = (i === cur ? `${Math.round(chapterProgress(i, R.idx) * 100)}% · ` : '') + `${len} sentences${mark}`;
      li.classList.toggle('read', isRead(i));
    };
    paint();
    li.appendChild(small);
    if (i === cur) { li.classList.add('current'); const bar = document.createElement('div'); bar.className = 'bar'; bar.innerHTML = `<div style="width:${chapterProgress(i, R.idx) * 100}%"></div>`; li.appendChild(bar); }
    const press = longPress(li, () => {
      const k = chapterKey(c), read = !isRead(i);
      if (read === i < cur) delete marks[k]; else marks[k] = read;      // back to the default = no override
      paint(); persist();
      toast(read ? '✓ Marked as read' : 'Marked as unread');
    });
    li.onclick = () => { if (press.consumed()) return; closeSheets(); show(c.start, { instant: true }); };
    list.appendChild(li);
  });
  requestAnimationFrame(() => { const c = list.children[cur]; if (c) c.scrollIntoView({ block: 'center' }); });
}

// Long-press (~500 ms, cancelled by moving/scrolling) or right-click on desktop. The click that ends a long-press
// is swallowed (consumed()), so it doesn't also jump to the chapter.
function longPress(el, onLong) {
  let timer = null, x0 = 0, y0 = 0, fired = false;
  const cancel = () => { clearTimeout(timer); timer = null; el.classList.remove('pressing'); };
  const fire = () => { cancel(); fired = true; onLong(); };
  el.addEventListener(PTR.down, e => {
    fired = false;
    if (e.button > 0) return;                    // right button: contextmenu follows
    x0 = pt(e).clientX; y0 = pt(e).clientY;
    el.classList.add('pressing');
    timer = setTimeout(fire, 500);
  });
  el.addEventListener(PTR.move, e => { if (timer && Math.hypot(pt(e).clientX - x0, pt(e).clientY - y0) > 10) cancel(); });
  for (const ev of PTR.up) el.addEventListener(ev, () => { if (timer) cancel(); });
  el.addEventListener('contextmenu', e => { e.preventDefault(); if (!fired) fire(); });   // desktop right-click / Android long-press
  return { consumed: () => { const f = fired; fired = false; return f; } };
}

let toastTimer = null;
function toast(msg) {
  const el = $('#toast'); el.textContent = msg; el.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 1600);
}

// ---------------------------------------------------------------- settings (#19 #23 #25 #28)
const SCHEMA = [
  ['Display'],
  ['theme', 'Theme', 'select', THEMES],
  ['font', 'Font', 'select', Object.keys(FONTS)],
  ['fontSize', 'Text size', 'step', { step: 2, min: 14, max: 48, fmt: v => v + 'px' }],
  ['lineHeight', 'Line height', 'step', { step: 0.1, min: 1, max: 2.5, fmt: v => v.toFixed(1) }],
  ['align', 'Alignment', 'select', ['left', 'center', 'justify']],
  ['dim', 'Night dim (all books)', 'step', { step: 10, min: 0, max: 80, fmt: v => v ? v + '%' : 'off' }],
  ['minimal', 'Minimal display', 'toggle'],
  ['fullscreen', 'Fullscreen', 'toggle'],
  ['Reading'],
  ['typewriter', 'Typewriter effect', 'toggle'],
  ['cps', 'Typing speed', 'step', { step: 5, min: 5, max: 200, fmt: v => v + ' cps' }],
  ['sceneBreaks', 'Mark scene changes (* * *)', 'toggle'],
  ['chapterCue', 'Mark untitled chapters (◆)', 'toggle'],
  ['RSVP & bionic'],
  ['bionic', 'Bionic reading', 'toggle'],
  ['rsvp', 'RSVP (word by word)', 'toggle'],
  ['wpm', 'RSVP speed', 'step', { step: 10, min: 50, max: 1000, fmt: v => v + ' wpm' }],
  ['rsvpRampFrom', 'Start slower by', 'step', { step: 10, min: 0, max: 200, fmt: v => v ? '−' + v + ' wpm' : 'off' }],
  ['rsvpRamp', 'Speed-up time', 'step', { step: 5, min: 0, max: 120, fmt: v => v + ' s' }],
  ['rsvpVary', 'Speed variation', 'step', { step: 5, min: 0, max: 100, fmt: v => v ? '±' + v + ' wpm' : 'off' }],
  ['rsvpEndPause', 'Pause at sentence end', 'step', { step: 50, min: 0, max: 3000, fmt: v => (v / 1000).toFixed(2) + ' s' }],
  ['rsvpDialoguePause', 'Extra after dialogue', 'step', { step: 50, min: 0, max: 3000, fmt: v => '+' + (v / 1000).toFixed(2) + ' s' }],
  ['rsvpDialogue', 'Dialogue style', 'select', ['border', 'grey', 'none']],
  ['rsvpChapterPause', 'Pause at chapter change', 'step', { step: 250, min: 0, max: 10000, fmt: v => (v / 1000).toFixed(2) + ' s' }],
  ['eyeRest', 'Eye rest every', 'step', { step: 1, min: 0, max: 60, fmt: v => v ? v + ' min' : 'off' }],
  ['eyeRestFor', 'Eye rest length', 'step', { step: 5, min: 5, max: 120, fmt: v => v + ' s' }],
  ['Auto mode'],
  ['auto', 'Auto mode', 'toggle'],
  ['autoBase', 'Pause after sentence', 'step', { step: 100, min: 0, max: 5000, fmt: v => (v / 1000).toFixed(1) + ' s' }],
  ['autoPerChar', 'Extra per character', 'step', { step: 5, min: 0, max: 200, fmt: v => v + ' ms' }],
  ['keepAwake', 'Keep screen on (auto/RSVP)', 'toggle'],
  ['Sound'],
  ['sound', 'Typing sound', 'select', Object.keys(SOUNDS), SOUNDS],
  ['volume', 'Volume', 'range', { min: 0, max: 100, step: 5 }],
  ['blipEvery', 'Sound every N letters', 'step', { step: 1, min: 1, max: 6, fmt: v => String(v) }],
];

function renderSettings() {
  const body = $('#settingsBody'); body.innerHTML = '';
  for (const [key, label, type, opt, names] of SCHEMA) {
    if (!label) { const h = document.createElement('h3'); h.textContent = key; body.appendChild(h); continue; }
    const row = document.createElement('div'); row.className = 'row';
    const l = document.createElement('span'); l.textContent = label; row.appendChild(l);
    const ctl = document.createElement('div'); ctl.className = 'ctl';
    if (type === 'toggle') {
      const b = document.createElement('button'); b.className = 'switch' + (S[key] ? ' on' : ''); b.setAttribute('aria-pressed', S[key]);
      b.onclick = () => { set(key, !S[key]); b.classList.toggle('on', S[key]); };
      ctl.appendChild(b);
    } else if (type === 'select') {
      const sel = document.createElement('select');
      for (const o of opt) sel.add(new Option((names && names[o]) || o, o, false, S[key] === o));
      sel.onchange = () => { set(key, sel.value); if (key === 'sound') { audio.unlock(); audio.blip(S.sound); } };
      ctl.appendChild(sel);
    } else if (type === 'step') {
      const cur = () => key === 'dim' ? dimLevel() : S[key];          // night dim is global (#37)
      const val = document.createElement('span'); val.className = 'val'; val.textContent = opt.fmt(cur());
      const mk = (txt, d) => { const b = document.createElement('button'); b.textContent = txt;
        b.onclick = () => { const v = +Math.min(opt.max, Math.max(opt.min, cur() + d * opt.step)).toFixed(2);
          if (key === 'dim') setDim(v); else set(key, v); val.textContent = opt.fmt(cur()); }; return b; };
      ctl.append(mk('−', -1), val, mk('+', 1));
    } else if (type === 'range') {
      const r = document.createElement('input'); Object.assign(r, { type: 'range', min: opt.min, max: opt.max, step: opt.step, value: S[key] });
      r.oninput = () => set(key, +r.value);
      r.onchange = () => { audio.unlock(); audio.blip(S.sound); };
      ctl.appendChild(r);
    }
    row.appendChild(ctl); body.appendChild(row);
  }
  const act = document.createElement('div'); act.className = 'actions';
  const def = document.createElement('button'); def.textContent = 'Use for new books';
  def.onclick = async () => { await saveDefaults({ ...S, auto: false }); def.textContent = 'Saved ✓'; };
  const lib = document.createElement('button'); lib.textContent = '← Library';
  lib.onclick = () => { closeSheets(); onExit(); };
  const notes = document.createElement('button'); notes.textContent = '✎ Notes';     // reachable in minimal display too
  notes.onclick = () => { closeSheets(); setPaused(true); openSheet('notes'); };
  act.append(lib, notes, def); body.appendChild(act);
  renderStats(body);
}

function renderStats(body) {        // reading records (#40)
  const st = book.state.stats; if (!st) return;
  track();
  let left = 0; for (let i = R.idx + 1; i < sentences().length; i++) left += countWords(sentences()[i]);
  const h = document.createElement('h3'); h.textContent = 'Stats'; body.appendChild(h);
  for (const [label, value] of statRows(st, left)) {
    const row = document.createElement('div'); row.className = 'row stat';
    const l = document.createElement('span'); l.textContent = label;
    const v = document.createElement('span'); v.className = 'stat-val'; v.textContent = value;
    row.append(l, v); body.appendChild(row);
  }
}

function set(key, value) {
  if (key === 'theme' && (value === 'VHS') !== (S.font === 'VT323')) {      // the VHS theme brings its own font (#17)
    if (value === 'VHS') S.font = 'VT323';
    else if (S.theme === 'VHS') S.font = 'Courier Prime';
    if (!$('#settingsSheet').hidden) requestAnimationFrame(renderSettings);
  }
  S[key] = value;
  applySettings();
  if (key === 'rsvp' || key === 'bionic' || key === 'sceneBreaks' || key === 'chapterCue') show(R.idx, { instant: true });
  if (key === 'fullscreen') setFullscreen(S.fullscreen);              // inside the toggle's tap = allowed
  // Auto starts right away only from the HUD ▶ (a tap on the reader); from the Settings sheet it waits, paused (#39).
  if (key === 'auto') { if (S.auto) { audio.unlock(); if ($('#sheetBg').hidden) setPaused(false); if (R.phase === 'holding') hold(); else if (R.phase === 'done') next(true); } else if (R.phase === 'holding') clear(); }
  persist();
}

// x-height / size of a reading font, so the second font (italic / bold, #55) gets the same visual size.
const aspects = {};
async function readAspect(font) {
  if (font in aspects) return aspects[font];
  const fam = FONTS[font] || FONTS['Courier Prime'];
  try { await document.fonts.load('100px ' + fam, 'x'); } catch { /* measure the fallback */ }
  const c = document.createElement('canvas').getContext('2d');
  c.font = '100px ' + fam;
  const a = c.measureText('x').actualBoundingBoxAscent / 100;
  return (aspects[font] = a > 0.2 && a < 0.9 ? +a.toFixed(3) : 0);
}
function applySettings() {
  const st = document.documentElement.style;
  st.setProperty('--read-font', FONTS[S.font] || FONTS['Courier Prime']);
  st.setProperty('--alt-font', ALT_FONT(S.font));
  const f = S.font;
  readAspect(f).then(a => { if (S && S.font === f) st.setProperty('--read-aspect', a || 'none'); });
  st.setProperty('--read-size', S.fontSize + 'px');
  st.setProperty('--read-lh', S.lineHeight);
  st.setProperty('--read-align', S.align);
  document.body.dataset.theme = S.theme;
  document.body.classList.toggle('minimal', !!S.minimal);
  document.querySelector('meta[name=theme-color]').content = getComputedStyle(document.body).getPropertyValue('--bg').trim();
  audio.setVolume(S.volume);
  updateWake();
  if (book) updateHud();
}

// ---------------------------------------------------------------- sheets
const RENDER = { settings: () => renderSettings(), chapters: () => renderChapters(), notes: () => renderNotes(), words: () => renderWords(), gallery: () => renderGallery(), note: () => {} };
function openSheet(which) {
  RENDER[which]();
  $('#sheetBg').hidden = false; $(`#${which}Sheet`).hidden = false;
}
function closeSheets() {
  const wasOpen = !$('#sheetBg').hidden;
  $('#sheetBg').hidden = true;
  document.querySelectorAll('.sheet').forEach(el => { el.hidden = true; });
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  const sel = getSelection();
  if (!sel.isCollapsed && !textEl.contains(sel.anchorNode)) sel.removeAllRanges();   // or the next tap is swallowed
  if (wasOpen) flushAll();                  // stays paused: reading resumes only on the owner's tap (#39)
}
$('#sheetBg').onclick = closeSheets;
document.querySelectorAll('.sheet .close').forEach(b => { b.onclick = closeSheets; });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { if (book) setPaused(true); persist(); flushAll(); }   // back = still paused (#39)
  track();
});
addEventListener('pagehide', () => { persist(); flushAll(); });

// ---------------------------------------------------------------- notes per book (#2)
// Free text kept in the book's state record (state.notes), which survives removing the book (#32).
const notesEl = $('#notesText'), notesStatus = $('#notesStatus');
function renderNotes() {
  notesEl.value = book.state.notes || '';
  notesStatus.textContent = '';
}
notesEl.addEventListener('input', () => {
  book.state.notes = notesEl.value;
  persist();                                    // debounced write (db.putSoon), flushed on close / page hide
  notesStatus.textContent = 'saved';
});
$('#btnQuote').onclick = () => {
  const ch = (book.parsed.chapters[chapterIndex(R.idx)] || {}).title;
  const quote = `> ${sentences()[R.idx]}${ch && ch !== '—' ? ` (${ch})` : ''}\n`;
  const v = notesEl.value, at = notesEl.selectionStart != null ? notesEl.selectionStart : v.length;
  const before = v.slice(0, at), lead = before && !before.endsWith('\n') ? '\n' : '';
  notesEl.value = before + lead + quote + v.slice(at);
  notesEl.dispatchEvent(new Event('input'));
  notesEl.focus();
  notesEl.selectionStart = notesEl.selectionEnd = (before + lead + quote).length;
};

// ---------------------------------------------------------------- word lookup (#4)
// No dictionary plumbing: the owner's `french` / `english` apps sit in Android's text-selection menu, so the sheet
// just shows each word big and already selected. Plus Google define, Share and Copy.
const ELISION = /^(?:l|d|j|m|n|s|t|c|qu|jusqu|lorsqu|puisqu|quoiqu)['’](.+)$/i;
const CLITIC = new Set(['t', 'il', 'ils', 'elle', 'elles', 'on', 'je', 'tu', 'nous', 'vous', 'moi', 'toi', 'lui', 'le', 'la', 'les', 'leur', 'y', 'en', 'ce']);
function wordsOf(text) {
  const seen = new Set(), out = [];
  for (let w of text.match(/[\p{L}\p{M}\p{N}]+(?:[-'’][\p{L}\p{M}\p{N}]+)*/gu) || []) {
    w = w.replace(ELISION, '$1');                           // l’homme → homme, qu’il → il
    const parts = w.split('-');
    if (parts.length > 1 && parts.slice(1).some(p => CLITIC.has(p.toLowerCase()))) w = parts[0];   // demanda-t-il → demanda
    if (w.length < 2 || /^\p{N}+$/u.test(w) || seen.has(w.toLowerCase())) continue;
    seen.add(w.toLowerCase()); out.push(w);
  }
  return out;
}
function renderWords() {
  const text = sentences()[R.idx] || '';
  $('#wordSentence').textContent = text;
  const list = $('#wordList'); list.innerHTML = '';
  for (const w of wordsOf(text)) {
    const b = document.createElement('button'); b.textContent = w;
    b.onclick = () => showWord(w);
    list.appendChild(b);
  }
  $('#wordPick').hidden = false; $('#wordDetail').hidden = true;
}
function showWord(w) {
  $('#wordPick').hidden = true; $('#wordDetail').hidden = false;
  const big = $('#wordBig'); big.textContent = w;
  $('#wordDefine').href = 'https://www.google.com/search?q=define+' + encodeURIComponent(w);
  $('#wordShare').hidden = !navigator.share;
  $('#wordCopy').textContent = 'Copy';
  const range = document.createRange(); range.selectNodeContents(big);      // pre-selected → selection menu
  const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
}
$('#wordBack').onclick = () => { getSelection().removeAllRanges(); $('#wordPick').hidden = false; $('#wordDetail').hidden = true; };
$('#wordShare').onclick = () => { if (navigator.share) navigator.share({ text: $('#wordBig').textContent }).catch(() => {}); };
$('#wordCopy').onclick = async () => {
  try { await navigator.clipboard.writeText($('#wordBig').textContent); $('#wordCopy').textContent = 'Copied ✓'; }
  catch { $('#wordCopy').textContent = 'Copy failed'; }
};

// ---------------------------------------------------------------- images (#27)
// parsed.images = [{ at, path, alt }]: the image comes right before sentence `at` (at === length → after the last one).
let picsAt = new Map();          // sentence index → images shown above it
function indexImages() {
  picsAt = new Map();
  const last = sentences().length - 1;
  for (const img of book.parsed.images || []) {
    const at = Math.min(img.at, last);
    if (!picsAt.has(at)) picsAt.set(at, []);
    picsAt.get(at).push(img);
  }
  $('#btnGallery').hidden = !uniqueImages().length;
}
const uniqueImages = () => (book.parsed.images || []).filter((im, i, a) => a.findIndex(x => x.path === im.path) === i);

function showPics(i) {
  const box = $('#pics'); box.innerHTML = '';
  for (const img of picsAt.get(i) || []) {
    const el = document.createElement('img'); el.alt = img.alt || '';
    el.onclick = e => { e.stopPropagation(); openViewer(img, { inline: true }); };
    assetUrl(img.path).then(u => { if (u) el.src = u; else el.remove(); });
    box.appendChild(el);
  }
}

function renderGallery() {
  const body = $('#galleryBody'); body.innerHTML = '';
  const ch = book.parsed.chapters, last = sentences().length - 1;
  let grid = null, curCh = -1;
  for (const img of uniqueImages()) {
    const ci = chapterIndex(Math.min(img.at, last));
    if (ci !== curCh) {
      curCh = ci;
      const h = document.createElement('h3'); const t = (ch[ci] || {}).title; h.textContent = t === '—' ? 'Start' : t || '';
      grid = document.createElement('div'); grid.className = 'gallery-grid';
      body.append(h, grid);
    }
    const el = document.createElement('img'); el.alt = img.alt || ''; el.loading = 'lazy';
    el.onclick = () => openViewer(img);
    assetUrl(img.path).then(u => { if (u) el.src = u; });
    grid.appendChild(el);
  }
}

// Full-screen viewer. It pushes a history entry so the phone's back button closes it (and not the reader).
let viewing = null;              // { img }
async function openViewer(img, { inline = false } = {}) {
  if (inline) setPaused(true);
  viewing = { img };
  const ci = chapterIndex(Math.min(img.at, sentences().length - 1));
  $('#viewerCaption').textContent = [(book.parsed.chapters[ci] || {}).title, img.alt].filter(t => t && t !== '—' && !/^(image|img|cover|logo)$/i.test(t)).join(' · ');
  $('#viewerGo').hidden = inline;
  $('#viewerImg').src = (await assetUrl(img.path)) || '';
  $('#viewer').hidden = false;
  history.pushState({ viewer: true }, '');
}
function closeViewer({ fromHistory = false } = {}) {
  if (!viewing) return;
  viewing = null;
  $('#viewer').hidden = true; $('#viewerImg').removeAttribute('src');
  if (!fromHistory && history.state && history.state.viewer) history.back();      // stays paused (#39)
}
addEventListener('popstate', () => { if (viewing) closeViewer({ fromHistory: true }); });
$('#viewerBack').onclick = $('#viewerClose').onclick = () => closeViewer();
$('#viewerGo').onclick = () => {
  const at = Math.min(viewing.img.at, sentences().length - 1);
  closeViewer(); closeSheets(); show(at, { instant: true });
};

// ---------------------------------------------------------------- footnotes (#30)
// parsed.notes[sentence] = [{ label, target: 'path#id', pos }], parsed.footnotes['path#id'] = text (collected while
// parsing). A target the parser didn't see is looked up in the EPUB file itself.
function footMark(m) {
  const b = document.createElement('button');
  b.className = 'fn h'; b.textContent = m.label; b.title = 'Note ' + m.label;
  b.addEventListener(PTR.down, e => e.stopPropagation());
  b.onclick = e => { e.stopPropagation(); openNote(m); };
  R.fn.push({ el: b, cp: m.cp });
  return b;
}
async function openNote(m) {
  setPaused(true);
  $('#noteTitle').textContent = 'Note ' + m.label;
  const body = $('#noteBody');
  body.textContent = (book.parsed.footnotes || {})[m.target] || '…';
  openSheet('note');
  if (!(book.parsed.footnotes || {})[m.target]) {
    const [path, id] = m.target.split('#');
    const src = await assetText(path);
    body.textContent = (src && id && findNote(src, id)) || 'Note not found in this book.';
  }
}

// ---------------------------------------------------------------- fullscreen
// Firefox Android has no fullscreen menu entry; pages may only request it from a tap. Back gesture exits it.
function setFullscreen(on) {
  const el = document.documentElement;
  const ok = p => { if (p && p.catch) p.catch(() => {}); };   // no fullscreen API at all on iOS 12: nothing happens
  if (on && !document.fullscreenElement && el.requestFullscreen) ok(el.requestFullscreen({ navigationUI: 'hide' }));
  else if (!on && document.fullscreenElement && document.exitFullscreen) ok(document.exitFullscreen());
}
