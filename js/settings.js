// Reader settings. Every book stores its own copy (#28); new books start from the saved defaults.
export const DEFAULTS = {
  theme: 'VHS',           // owner's pick (#17); saved defaults still win
  font: 'Courier Prime',
  fontSize: 24,
  lineHeight: 1.5,
  align: 'left',
  typewriter: true,
  cps: 25,
  bionic: false,
  rsvp: false,
  wpm: 250,
  rsvpRampFrom: 50,      // RSVP starts this many wpm slower after each resume…
  rsvpRamp: 20,          // …and speeds up to `wpm` over this many seconds
  rsvpVary: 25,          // then drifts ±this many wpm (slow waves), easier on the eyes
  rsvpEndPause: 300,     // ms on the last word of a sentence (the whole sentence is no longer shown)
  rsvpDialoguePause: 300, // extra ms when that sentence is dialogue
  rsvpDialogue: 'border', // how RSVP shows dialogue words: border / grey / none (italic = the book's italic, #55)
  rsvpChapterPause: 2500, // ms on a chapter title (or the last word before a chapter without one)
  eyeRest: 5,            // RSVP: rest the eyes every N minutes of reading (0 = off)…
  eyeRestFor: 20,        // …for this many seconds, with a countdown
  sceneBreaks: true,     // * * * on the first sentence after a scene / point-of-view change (#42)
  chapterCue: true,      // ◆ with two lines drawing out, on the first sentence of a chapter that has no title in the text (#62)
  auto: false,
  autoBase: 900,         // ms pause after a sentence is fully shown…
  autoPerChar: 15,       // …plus this many ms per character (typing at 25 cps already paces the reading)
  sound: 'blip',
  volume: 60,            // % (#23)
  blipEvery: 2,
  keepAwake: true,       // keep the screen on while auto/RSVP runs (#12)
  minimal: false,        // minimal display (#25)
  fullscreen: false,     // full screen while reading (needs a tap to enter: browser rule)
};

export const THEMES = ['Cyber', 'Dark', 'Light', 'Snow', 'Amber', 'Detective', 'VHS', 'Horror', 'Arcade'];
export const FONTS = {
  'Courier Prime': "'Courier Prime', 'Courier New', monospace",
  'Monocraft': "'Monocraft', monospace",
  'VT323': "'VT323', monospace",             // VHS theme (#17)
  'Press Start 2P': "'Press Start 2P', monospace",   // Arcade theme (#38), optional (very wide: try 14–16px)
  'Serif': "Georgia, 'Noto Serif', serif",
  'Sans': "system-ui, 'Roboto', sans-serif",
};
// Second font for the book's italic / bold (#55): never the reading font, so it can't pass for dialogue. The reader
// scales it to the reading font's x-height (font-size-adjust): VT323 (VHS) is far smaller than the others.
export const ALT_FONT = font => FONTS[font === 'Courier Prime' || font === 'Sans' ? 'Serif' : 'Courier Prime'];
// Settings values that no longer exist → their replacement.
export function migrateSettings(s) {
  if (s.rsvpDialogue === 'italic') s.rsvpDialogue = 'border';     // #55
  return s;
}
export const SOUNDS = { blip: 'Blip', soft: 'Soft click', square: 'Retro square', typewriter: 'Typewriter', off: 'Off' };
