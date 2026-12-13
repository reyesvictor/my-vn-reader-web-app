// js/core/inflate.js (the iOS 12 unzip fallback) against node's zlib: every block type, and every file of the
// reference EPUBs in data/ when they are there (git-ignored).
import { deflateRawSync, createInflateRaw, constants } from 'node:zlib';
import { Duplex } from 'node:stream';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { inflateRaw } from '../js/core/inflate.js';
import { unzip } from '../js/core/zip.js';

let failed = 0, passed = 0;
const same = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
const check = (name, ok) => { if (ok) passed++; else { failed++; console.error('FAIL', name); } };

const text = Buffer.from('Le pingouin Micha regardait la neige. '.repeat(3000) + 'ÉÀÇ€ fin.\n');
const rand = Buffer.alloc(200000); for (let i = 0; i < rand.length; i++) rand[i] = (Math.random() * 256) | 0;
const mixed = Buffer.concat([text, rand.subarray(0, 70000), text.subarray(0, 5000)]);
for (const [name, data] of [['empty', Buffer.alloc(0)], ['one byte', Buffer.from('x')], ['text', text], ['random', rand], ['mixed', mixed]]) {
  for (const [opt, o] of [['level 0 (stored)', { level: 0 }], ['fixed Huffman', { strategy: constants.Z_FIXED }],
    ['default', {}], ['level 9', { level: 9 }], ['RLE', { strategy: constants.Z_RLE }]]) {
    const z = deflateRawSync(data, o);
    check(`${name} / ${opt}`, same(inflateRaw(z, data.length), data) && same(inflateRaw(z), data));
  }
}
let threw = false;
try { inflateRaw(deflateRawSync(text).subarray(0, 100)); } catch { threw = true; }
check('truncated data throws', threw);

// The zip reader with DecompressionStream hidden, as on iOS 12, on the reference books.
const dir = new URL('../data/', import.meta.url);
const books = existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.epub')) : [];
// reference: zlib behind the DecompressionStream interface (node 18's own one has no 'deflate-raw')
const native = class { constructor() { return Duplex.toWeb(createInflateRaw()); } };
globalThis.DecompressionStream = native;
for (const f of books) {
  const buf = readFileSync(new URL(encodeURIComponent(f), dir));
  const z = await unzip(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
  let ok = true;
  for (const name of z.names()) {
    const ref = await z.bytes(name);                     // native DecompressionStream
    globalThis.DecompressionStream = undefined;
    const got = await z.bytes(name);                     // js/core/inflate.js, as on iOS 12
    globalThis.DecompressionStream = native;
    if (!same(got, ref)) { ok = false; console.error('  differs:', name); }
  }
  check(`${f} (${z.names().length} files)`, ok);
}
if (!books.length) console.log('(no EPUBs in data/: book check skipped)');
console.log(failed ? `${failed} inflate tests FAILED, ${passed} pass` : `all ${passed} inflate tests pass`);
if (failed) process.exit(1);
