// Raw DEFLATE decoder (RFC 1951) for browsers without DecompressionStream: Safari before 16.4, so every browser on
// iOS 12 (the owner's iPad Air). Same canonical-Huffman decoding as zlib's puff.c. Checked against node's zlib in
// tests/inflate.test.js.
const LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073,
  4097, 6145, 8193, 12289, 16385, 24577];
const DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function huffman(lengths) {                        // { count[len], symbols sorted by code }
  const count = new Uint16Array(16), offs = new Uint16Array(16), symbols = new Uint16Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) count[lengths[i]]++;
  count[0] = 0;
  for (let i = 1; i < 16; i++) offs[i] = offs[i - 1] + count[i - 1];
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) symbols[offs[lengths[i]]++] = i;
  return { count, symbols };
}
let FIXED = null;
function fixed() {
  if (!FIXED) {
    const l = new Uint8Array(288);
    l.fill(8, 0, 144); l.fill(9, 144, 256); l.fill(7, 256, 280); l.fill(8, 280, 288);
    FIXED = [huffman(l), huffman(new Uint8Array(30).fill(5))];
  }
  return FIXED;
}

export function inflateRaw(src, size) {
  let out = new Uint8Array(size > 0 ? size : Math.max(1024, src.length * 4)), n = 0;
  let pos = 0, buf = 0, nbits = 0;
  const room = k => {
    if (n + k <= out.length) return;
    let m = out.length * 2;
    while (m < n + k) m *= 2;
    const o = new Uint8Array(m); o.set(out.subarray(0, n)); out = o;
  };
  const bits = k => {
    while (nbits < k) {
      if (pos >= src.length) throw new Error('Damaged EPUB (compressed data ends early)');
      buf |= src[pos++] << nbits; nbits += 8;
    }
    const v = buf & ((1 << k) - 1);
    buf >>>= k; nbits -= k;
    return v;
  };
  const decode = h => {
    let code = 0, first = 0, index = 0;
    for (let len = 1; len < 16; len++) {
      code |= bits(1);
      const c = h.count[len];
      if (code - c < first) return h.symbols[index + (code - first)];
      index += c; first += c; first <<= 1; code <<= 1;
    }
    throw new Error('Damaged EPUB (bad compressed data)');
  };

  let last = 0;
  do {
    last = bits(1);
    const type = bits(2);
    if (type === 0) {                              // stored: skip to the byte boundary (all buffered bits are from one byte)
      buf = 0; nbits = 0;
      if (pos + 4 > src.length) throw new Error('Damaged EPUB (compressed data ends early)');
      const len = src[pos] | (src[pos + 1] << 8);
      pos += 4;
      if (pos + len > src.length) throw new Error('Damaged EPUB (compressed data ends early)');
      room(len); out.set(src.subarray(pos, pos + len), n); n += len; pos += len;
      continue;
    }
    let lit, dist;
    if (type === 1) [lit, dist] = fixed();
    else if (type === 2) {
      const hlit = bits(5) + 257, hdist = bits(5) + 1, hclen = bits(4) + 4;
      const cl = new Uint8Array(19);
      for (let i = 0; i < hclen; i++) cl[ORDER[i]] = bits(3);
      const ch = huffman(cl), lengths = new Uint8Array(hlit + hdist);
      for (let i = 0; i < hlit + hdist;) {
        const sym = decode(ch);
        if (sym < 16) { lengths[i++] = sym; continue; }
        let rep = 0, val = 0;
        if (sym === 16) { if (!i) throw new Error('Damaged EPUB (bad compressed data)'); val = lengths[i - 1]; rep = 3 + bits(2); }
        else if (sym === 17) rep = 3 + bits(3);
        else rep = 11 + bits(7);
        if (i + rep > hlit + hdist) throw new Error('Damaged EPUB (bad compressed data)');
        while (rep--) lengths[i++] = val;
      }
      lit = huffman(lengths.subarray(0, hlit)); dist = huffman(lengths.subarray(hlit));
    } else throw new Error('Damaged EPUB (bad compressed data)');

    for (;;) {
      let sym = decode(lit);
      if (sym < 256) { room(1); out[n++] = sym; continue; }
      if (sym === 256) break;
      sym -= 257;
      if (sym >= 29) throw new Error('Damaged EPUB (bad compressed data)');
      const len = LBASE[sym] + bits(LEXT[sym]);
      const ds = decode(dist);
      if (ds >= 30) throw new Error('Damaged EPUB (bad compressed data)');
      const d = DBASE[ds] + bits(DEXT[ds]);
      if (d > n) throw new Error('Damaged EPUB (bad compressed data)');
      room(len);
      for (let i = 0; i < len; i++, n++) out[n] = out[n - d];
    }
  } while (!last);
  return n === out.length ? out : out.subarray(0, n);
}
