// The owner's iPad Air is stuck on iOS 12, so every browser there is Safari 12.1: one unreadable file and the
// app shows nothing. This scans the app's JS (strings, comments and regex bodies blanked) for syntax and APIs
// Safari 12 lacks. A line may opt out with the comment `ios12-ok` when the use is behind a feature check.
import { readFileSync, readdirSync, statSync } from 'node:fs';

const RULES = [
  [/\?\.(?!\d)/, 'optional chaining ?. (Safari 13.1): use a && a.b'],
  [/\?\?/, 'nullish ?? / ??= (Safari 13.1): use a != null ? a : b'],
  [/(\|\||&&)=/, 'logical assignment ||= &&= (Safari 14)'],
  [/\b\d+_\d/, 'numeric separator (Safari 13)'],
  [/(^|[^\w$])#[A-Za-z_$]/, 'private class member (Safari 14.1)'],
  [/\bstatic\s*\{/, 'static block (Safari 16.4)'],
  [/^\s*(static\s+)?[A-Za-z_$][\w$]*\s*(=[^=>]|;)/, 'class field? (Safari 14): set it in the constructor', inClass],
  [/\.(matchAll|replaceAll|at|findLast|findLastIndex|toSorted|toReversed|hasOwn|allSettled|any|replaceChildren|flatMap)\(/,
    'method missing in Safari 12'],
  [/\.(arrayBuffer|text|stream)\(\)/, 'Blob.arrayBuffer/text/stream (Safari 14): new Response(blob).arrayBuffer()'],
  [/\b(structuredClone|DecompressionStream|CompressionStream|ResizeObserver|AbortSignal\.timeout|Intl\.Segmenter|Intl\.ListFormat|Intl\.RelativeTimeFormat|BroadcastChannel)\b/,
    'API missing in Safari 12'],
  [/\b(on)?pointer(down|up|move|cancel|leave|enter|over|out)\b/, 'pointer events (Safari 13): touch fallback'],
  [/\bnew\s+AudioContext\b/, 'AudioContext is webkitAudioContext in Safari 12'],
  [/\.connect\([^)]*\)\.connect\(/, 'AudioNode.connect() returns nothing in Safari 12: one call per line'],
];
const REGEX_RULES = [[t => /\(\?<[=!]/.test(t), 'regex lookbehind (Safari 16.4)'], [t => /[dv]/.test(t.slice(t.lastIndexOf('/') + 1)), 'regex d/v flag']];
// event names live in strings, which lex() blanks: checked on the raw line
const RAW_RULES = [[/['"`]pointer(down|up|move|cancel|leave|enter|over|out)['"`]/, 'pointer events (Safari 13): touch fallback']];

// Blank out strings, template text, comments and regex bodies, keeping line breaks and the regex literals apart.
function lex(src) {
  let out = '', i = 0, prev = '';
  const regexes = [];
  const keep = c => { out += c; if (!/\s/.test(c)) prev = c; };
  const blank = s => { out += s.replace(/[^\n]/g, ' '); };
  while (i < src.length) {
    const c = src[i], d = src[i + 1];
    if (c === '/' && d === '/') { const j = src.indexOf('\n', i); const e = j < 0 ? src.length : j; blank(src.slice(i, e)); i = e; continue; }
    if (c === '/' && d === '*') { const e = src.indexOf('*/', i + 2) + 2; blank(src.slice(i, e)); i = e; continue; }
    if (c === '`') {                                       // template: blank the text, lex the ${…} expressions
      out += c; let j = i + 1;
      while (j < src.length && src[j] !== '`') {
        if (src[j] === '\\') { blank(src.slice(j, j + 2)); j += 2; continue; }
        if (src[j] === '$' && src[j + 1] === '{') {
          let k = j + 2, depth = 1;
          while (k < src.length && depth) { if (src[k] === '{') depth++; else if (src[k] === '}') depth--; k++; }
          out += '${' + lex(src.slice(j + 2, k - 1)).code + '}'; j = k; continue;
        }
        blank(src[j]); j++;
      }
      out += c; prev = c; i = j + 1; continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      out += c; blank(src.slice(i + 1, j)); out += c; prev = c; i = j + 1; continue;
    }
    if (c === '/' && (/[(,=:[!&|?{};+\-*%<>~^]/.test(prev) || prev === '' || /\b(return|typeof|case|of|in)$/.test(out.trimEnd()))) {
      let j = i + 1, cls = false;
      while (j < src.length && (cls || src[j] !== '/')) { if (src[j] === '\\') j++; else if (src[j] === '[') cls = true; else if (src[j] === ']') cls = false; j++; }
      let k = j + 1; while (/[a-z]/.test(src[k] || '')) k++;
      regexes.push({ text: src.slice(i, k), line: src.slice(0, i).split('\n').length });
      out += '/'; blank(src.slice(i + 1, j)); out += src.slice(j, k); prev = '/'; i = k; continue;
    }
    keep(c); i++;
  }
  return { code: out, regexes };
}

// Lines directly inside a `class { }` body (depth = class depth + 1).
function inClass(lines, n) {
  let depth = 0; const classAt = [];
  for (let i = 0; i <= n; i++) {
    const l = lines[i];
    if (i === n) return classAt.length > 0 && depth === classAt[classAt.length - 1] + 1;
    if (/\bclass\b[^{]*\{/.test(l)) classAt.push(depth);
    for (const ch of l) { if (ch === '{') depth++; else if (ch === '}') { depth--; if (classAt.length && depth === classAt[classAt.length - 1]) classAt.pop(); } }
  }
  return false;
}

const files = [];
(function walk(dir) {
  for (const f of readdirSync(dir)) { const p = `${dir}/${f}`; if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.js')) files.push(p); }
})('js');
files.push('sw.js');

let problems = 0;
for (const f of files) {
  const src = readFileSync(f, 'utf8'), raw = src.split('\n');
  const { code, regexes } = lex(src);
  const lines = code.split('\n');
  lines.forEach((l, n) => {
    if (raw[n].includes('ios12-ok')) return;
    for (const [re, why, only] of RULES) {
      if (re.test(l) && (!only || only(lines, n))) { problems++; console.error(`${f}:${n + 1}: ${why}\n    ${raw[n].trim()}`); }
    }
    for (const [re, why] of RAW_RULES) if (re.test(raw[n])) { problems++; console.error(`${f}:${n + 1}: ${why}\n    ${raw[n].trim()}`); }
  });
  for (const r of regexes) for (const [re, why] of REGEX_RULES) {
    if (re(r.text) && !raw[r.line - 1].includes('ios12-ok')) { problems++; console.error(`${f}:${r.line}: ${why}\n    ${r.text}`); }
  }
}
console.log(problems ? `${problems} iOS 12 problems` : `iOS 12 check: ${files.length} files OK`);
if (problems) process.exit(1);
