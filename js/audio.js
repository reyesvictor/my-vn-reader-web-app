// Typing sounds with Web Audio (the owner's test showed it does not pause Poweramp in Firefox — #6).
// Several sound types (#5) + volume (#23). New .ogg files: drop them in sfx/type/ and add them to FILES.
const FILES = { blip: 'sfx/blip_high.ogg' };

let ctx = null, master = null;
const buffers = {};
const live = new Set();                        // typing sounds still playing, so stop() can cut them

// How far the speakers lag behind the screen (Firefox Android: often 100-300 ms). Blips due later than the end of
// the sentence are skipped, so the sound ends with the text instead of trailing after it.
export function latency() {
  if (!ctx) return 0;
  const l = (ctx.baseLatency || 0) + (ctx.outputLatency || 0);
  return l > 0 ? l : 0.15;
}

function track(node) { live.add(node); node.onended = () => live.delete(node); }
export function stop() {
  for (const n of live) { try { n.stop(); } catch {} }
  live.clear();
}

export function unlock() {                     // call from a user gesture; never await (resume can stay pending)
  if (!ctx) {
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    master = ctx.createGain(); master.connect(ctx.destination);
    for (const [k, url] of Object.entries(FILES)) {
      // callback form: Safari 12 has no promise decodeAudioData (and no Ogg: 'blip' then falls back to a tone)
      fetch(url).then(r => r.arrayBuffer())                     // ios12-ok: Response, not Blob
        .then(b => new Promise((res, rej) => ctx.decodeAudioData(b, res, rej))).then(buf => { buffers[k] = buf; }).catch(() => {});
    }
  }
  if (ctx.state === 'suspended') ctx.resume();
}

export function setVolume(pct) { if (master) master.gain.value = Math.max(0, Math.min(1, pct / 100)); }

function tone(type, freq, dur, gain) {
  const t = ctx.currentTime, o = ctx.createOscillator(), g = ctx.createGain();
  o.type = type; o.frequency.value = freq;
  g.gain.setValueAtTime(gain, t); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g); g.connect(master); o.start(t); o.stop(t + dur + 0.01); track(o);
}
function noise(dur, gain, freq) {
  const len = Math.floor(ctx.sampleRate * dur), buf = ctx.createBuffer(1, len, ctx.sampleRate), d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 3;
  const src = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
  f.type = 'bandpass'; f.frequency.value = freq; f.Q.value = 1.2; g.gain.value = gain;
  src.buffer = buf; src.connect(f); f.connect(g); g.connect(master); src.start(); track(src);
}

export function blip(kind) {
  if (!ctx || ctx.state !== 'running' || kind === 'off') return;
  switch (kind) {
    case 'blip': if (buffers.blip) { const s = ctx.createBufferSource(); s.buffer = buffers.blip; s.connect(master); s.start(); track(s); }
      else tone('sine', 620 + Math.random() * 40, 0.05, 0.25);   // .ogg not decodable (iOS 12) or not loaded yet
      break;
    case 'soft': tone('sine', 620 + Math.random() * 40, 0.05, 0.25); break;
    case 'square': tone('square', 880 + Math.random() * 60, 0.045, 0.08); break;
    case 'typewriter': noise(0.03, 0.9, 2500 + Math.random() * 800); break;
  }
}
export function next(kind) {
  if (!ctx || ctx.state !== 'running' || kind === 'off') return;
  tone('triangle', 520, 0.06, 0.18); setTimeout(() => tone('triangle', 780, 0.08, 0.14), 55);
}
