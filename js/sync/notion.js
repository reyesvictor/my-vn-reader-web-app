// Cloud sync through Notion (#36). The token lives only on this device (IndexedDB kv 'sync'): never in the repo or a URL.
// The owner's internal integration is connected to one Notion database (or a page: the app then creates the database).
// One row per book + one row 'defaults':
//   title = book title · Key = book id (content hash) or 'defaults' · Updated = updatedAt (ms) · Data = JSON split in
//   2000-char pieces · Parts = number of pieces · EPUB = the .epub, in several files when it is bigger than Notion's
//   per-file limit (5 MB on the free plan): book.part1of3.epub, … glued back together on download
// Most recent change wins, per row. EPUBs are uploaded once; other devices download them on demand (library "On Notion").
import * as db from '../store/db.js';

const API = 'https://api.notion.com/v1/', VERSION = '2022-06-28';
const PROPS = { Key: { rich_text: {} }, Updated: { number: {} }, Data: { rich_text: {} }, Parts: { number: {} }, EPUB: { files: {} } };
const SINGLE_PART_MAX = 20 * 1024 * 1024;
export const testing = { pieceMax: 0 };           // tests: force small EPUB pieces
const sleep = ms => new Promise(r => setTimeout(r, ms));

export const getConfig = async () => (await db.get('kv', 'sync')) || {};
export async function setConfig(patch) { const c = { ...(await getConfig()), ...patch }; await db.put('kv', 'sync', c); return c; }

export class SyncError extends Error {
  constructor(status, message) { super(status === 401 ? 'Notion refused the token (revoked or expired): paste a new one.' : message); this.status = status; }
}

let lastCall = 0;
async function call(token, path, { method = 'GET', body, keepalive = false } = {}) {
  for (let attempt = 0; ; attempt++) {
    const wait = lastCall + 340 - Date.now();         // Notion allows ~3 requests/s
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    const headers = { Authorization: 'Bearer ' + token, 'Notion-Version': VERSION };
    let payload = body;
    if (body && !(body instanceof FormData)) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    let r;
    try { r = await fetch(API + path, { method, headers, body: payload, keepalive }); }
    catch { throw new SyncError(0, 'No connection to Notion.'); }
    if (r.status === 429 && attempt < 4) { await sleep((+r.headers.get('Retry-After') || 1) * 1000); continue; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new SyncError(r.status, `Notion: ${j.message || r.status}`);
    return j;
  }
}

const plain = rt => (rt || []).map(t => (t.plain_text != null ? t.plain_text : t.text && t.text.content != null ? t.text.content : '')).join('');
// 2000-character pieces (Notion's limit per text object), never cutting a surrogate pair.
export function pieces(s, n = 2000) {
  const out = [];
  for (let i = 0; i < s.length;) {
    let j = Math.min(i + n, s.length);
    if (j < s.length && /[\uD800-\uDBFF]/.test(s[j - 1])) j--;
    out.push(s.slice(i, j)); i = j;
  }
  return out;
}

// ---------------------------------------------------------------- database
async function findDatabase(token, cfg) {
  if (cfg.dbId) {
    try { return await call(token, 'databases/' + cfg.dbId); } catch (e) { if (e.status !== 404) throw e; }
  }
  const dbs = (await call(token, 'search', { method: 'POST', body: { filter: { property: 'object', value: 'database' }, page_size: 50 } }))
    .results.filter(d => !d.archived && !d.in_trash);
  const name = d => plain(d.title);
  const d = dbs.find(d => d.properties.Key && d.properties.Data) || dbs.find(d => /vn.?reader/i.test(name(d))) || dbs[0];
  if (d) return d;
  const page = (await call(token, 'search', { method: 'POST', body: { filter: { property: 'object', value: 'page' }, page_size: 50 } }))
    .results.find(p => !p.archived && !p.in_trash && (p.parent || {}).type !== 'database_id');
  if (!page) throw new SyncError(0, 'Notion: connect a page or database to the integration (page ⋯ → Connections).');
  return call(token, 'databases', { method: 'POST', body: { parent: { type: 'page_id', page_id: page.id },
    title: [{ type: 'text', text: { content: 'VN Reader sync' } }], properties: { Book: { title: {} }, ...PROPS } } });
}
async function openDatabase(token) {
  let d = await findDatabase(token, await getConfig());
  const missing = Object.fromEntries(Object.entries(PROPS).filter(([k, v]) => (d.properties[k] || {}).type !== Object.keys(v)[0]));
  if (Object.keys(missing).length) d = await call(token, 'databases/' + d.id, { method: 'PATCH', body: { properties: missing } });
  await setConfig({ dbId: d.id });
  return { id: d.id, title: Object.keys(d.properties).find(k => d.properties[k].type === 'title') };
}

async function fullText(token, pageId, propId) {      // query results stop at 25 text pieces
  let out = [], cursor;
  do {
    const r = await call(token, `pages/${pageId}/properties/${encodeURIComponent(propId)}?page_size=100${cursor ? '&start_cursor=' + cursor : ''}`);
    out = out.concat((r.results || []).map(x => x.rich_text));
    cursor = r.has_more && r.next_cursor;
  } while (cursor);
  return out;
}

async function readRows(token, dbase) {
  const rows = new Map(); let cursor;
  do {
    const r = await call(token, `databases/${dbase.id}/query`, { method: 'POST', body: { page_size: 100, ...(cursor && { start_cursor: cursor }) } });
    for (const p of r.results) {
      const P = p.properties, key = plain(P.Key && P.Key.rich_text);
      if (!key) continue;
      let rt = (P.Data && P.Data.rich_text) || [];
      if (rt.length < ((P.Parts && P.Parts.number) || 0)) rt = await fullText(token, p.id, P.Data.id);
      let data = null;
      try { data = JSON.parse(plain(rt)); } catch { /* half-written row: ignored, the newest side rewrites it */ }
      const row = { pageId: p.id, key, updated: (P.Updated && P.Updated.number) || 0, data, hasFile: !!(P.EPUB && P.EPUB.files && P.EPUB.files.length) };
      const prev = rows.get(key);
      if (!prev || row.updated > prev.updated) rows.set(key, row);
    }
    cursor = r.has_more && r.next_cursor;
  } while (cursor);
  return rows;
}

async function writeRow(token, dbase, { pageId, key, title, data, updated, keepalive = false }) {
  const parts = pieces(JSON.stringify(data));
  if (parts.length > 100) throw new SyncError(0, `“${title}”: too much to sync (notes over ~200 KB).`);
  const properties = {
    [dbase.title]: { title: [{ text: { content: String(title || key).slice(0, 1900) } }] },
    Key: { rich_text: [{ text: { content: key } }] }, Updated: { number: updated },
    Data: { rich_text: parts.map(c => ({ text: { content: c } })) }, Parts: { number: parts.length },
  };
  if (pageId) { await call(token, 'pages/' + pageId, { method: 'PATCH', body: { properties }, keepalive }); return pageId; }
  return (await call(token, 'pages', { method: 'POST', body: { parent: { database_id: dbase.id }, properties }, keepalive })).id;
}

async function uploadEpub(token, pageId, blob, name, limit) {
  const size = testing.pieceMax || Math.min(limit, SINGLE_PART_MAX) - 65536;
  const n = Math.ceil(blob.size / size), files = [];
  if (n > 50) throw new SyncError(0, 'too big');
  for (let i = 0; i < n; i++) {
    const part = n === 1 ? name : name.replace(/\.epub$/, `.part${i + 1}of${n}.epub`);
    const up = await call(token, 'file_uploads', { method: 'POST', body: { filename: part, content_type: 'application/epub+zip' } });
    const fd = new FormData();
    fd.append('file', new Blob([blob.slice(i * size, (i + 1) * size)], { type: 'application/epub+zip' }), part);
    await call(token, `file_uploads/${up.id}/send`, { method: 'POST', body: fd });
    files.push({ type: 'file_upload', file_upload: { id: up.id }, name: part });
  }
  await call(token, 'pages/' + pageId, { method: 'PATCH', body: { properties: { EPUB: { files } } } });
}

const fileName = title => (String(title || 'book').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').trim().slice(0, 80) || 'book') + '.epub';

// ---------------------------------------------------------------- sync
// Full sync (library view): pull newer rows, push newer local state, upload EPUBs Notion doesn't have yet.
// First sync of a device (or of a new token) when Notion already has some of the same rows: `chooseFirst(n)` says
// which side wins, 'local' (this device replaces Notion) or 'remote'. Timestamps from two devices that never synced
// mean nothing (a quick test on a laptop must not beat months of reading on the phone).
// Returns { pulled, pushed, uploaded, skipped: [titles too big], remote: [books on Notion only] }.
export async function syncNow(onStatus = () => {}, chooseFirst = async () => 'remote') {
  const cfg = await getConfig();
  if (!cfg.token) return null;
  const token = cfg.token;
  onStatus('Syncing with Notion…');
  const dbase = await openDatabase(token);
  const limit = cfg.maxUpload || (((await call(token, 'users/me')).bot || {}).workspace_limits || {}).max_file_upload_size_in_bytes || 5 * 1024 * 1024;
  const rows = await readRows(token, dbase);
  const pages = {}; rows.forEach((r, k) => { pages[k] = r.pageId; });
  const res = { pulled: 0, pushed: 0, uploaded: 0, skipped: [], remote: [] };

  if (!cfg.lastSync) {
    const shared = [];
    for (const k of rows.keys()) if (k !== 'defaults' && await db.get('state', k)) shared.push(k);
    if (rows.has('defaults') && await db.get('kv', 'defaults')) shared.push('defaults');
    if (shared.length && await chooseFirst(shared.length) === 'local') {
      const now = Date.now();                           // this device's copy becomes the newest everywhere
      for (const k of shared) {
        if (k === 'defaults') await db.put('kv', 'defaultsAt', now);
        else await db.put('state', k, { ...(await db.get('state', k)), updatedAt: now });
      }
    }
  }

  // Default settings
  const def = await db.get('kv', 'defaults'), defAt = (await db.get('kv', 'defaultsAt')) || 0, rDef = rows.get('defaults');
  if (rDef && rDef.data && rDef.updated > defAt) {
    await db.put('kv', 'defaults', rDef.data); await db.put('kv', 'defaultsAt', rDef.updated); res.pulled++;
  } else if (def && (!rDef || defAt > rDef.updated)) {
    pages.defaults = await writeRow(token, dbase, { pageId: rDef && rDef.pageId, key: 'defaults', title: 'Default settings', data: def, updated: defAt || Date.now() });
    res.pushed++;
  }

  // Per-book state (progress, settings, notes, stats) + book info for the "On Notion" list
  const ids = new Set([...(await db.keys('state')), ...[...rows.keys()].filter(k => k !== 'defaults')]);
  const synced = { ...(cfg.synced || {}) };
  for (const id of ids) {
    const [state, meta, row] = [await db.get('state', id), await db.get('meta', id), rows.get(id)];
    const local = (state && state.updatedAt) || 0, remote = row && row.data ? row.updated : -1;
    if (row && row.data && remote > local) {
      await db.put('state', id, { ...row.data.state, updatedAt: remote });
      if (meta && row.data.meta) await db.put('meta', id, { ...meta, total: row.data.meta.total != null ? row.data.meta.total : meta.total });
      synced[id] = remote; res.pulled++;
    } else if (state && local > remote) {
      const info = meta ? { title: meta.title, author: meta.author, total: meta.total } : (row && row.data && row.data.meta) || { title: id };
      pages[id] = await writeRow(token, dbase, { pageId: row && row.pageId, key: id, title: info.title, data: { v: 1, meta: info, state }, updated: local });
      synced[id] = local; res.pushed++;
    } else if (state && local === remote) synced[id] = local;   // already equal: nothing for pushChanges to send
  }

  // EPUB files: upload the ones Notion doesn't have (once), list the ones only Notion has
  for (const id of await db.keys('files')) {
    if ((rows.get(id) || {}).hasFile || !pages[id]) continue;
    const [blob, meta] = [await db.get('files', id), await db.get('meta', id)];
    if (!blob) continue;
    onStatus(`Uploading “${(meta && meta.title) || id}” to Notion…`);
    try { await uploadEpub(token, pages[id], blob, fileName(meta && meta.title), limit); res.uploaded++; }
    catch (e) { if (e.status === 401) throw e; res.skipped.push(`${(meta && meta.title) || id} (${e.message})`); console.warn(e); }
  }
  for (const [id, row] of rows) {
    if (id === 'defaults' || !row.hasFile || await db.get('meta', id)) continue;
    const state = await db.get('state', id);
    res.remote.push({ id, pageId: row.pageId, ...((row.data && row.data.meta) || { title: id }), index: (state && state.index) || 0 });
  }
  await setConfig({ pages, synced, remote: res.remote, maxUpload: limit, titleProp: dbase.title, lastSync: Date.now(), error: '' });
  return res;
}

// Quick push when the app goes to the background: only rows changed since the last sync, small requests (keepalive).
export async function pushChanges() {
  const cfg = await getConfig();
  if (!cfg.token || !cfg.dbId || !cfg.pages) return;
  const dbase = { id: cfg.dbId, title: cfg.titleProp || null };
  if (!dbase.title) return;                              // known after one full sync
  const synced = { ...(cfg.synced || {}) };
  for (const id of await db.keys('state')) {
    const state = await db.get('state', id);
    if (!(state && state.updatedAt) || state.updatedAt <= (synced[id] || 0) || !cfg.pages[id]) continue;
    const meta = await db.get('meta', id);
    const info = meta ? { title: meta.title, author: meta.author, total: meta.total } : { title: id };
    const data = { v: 1, meta: info, state };
    await writeRow(cfg.token, dbase, { pageId: cfg.pages[id], key: id, title: info.title, data, updated: state.updatedAt,
      keepalive: JSON.stringify(data).length < 50000 });
    synced[id] = state.updatedAt;
  }
  await setConfig({ synced });
}

// Download a book that is only on Notion (file URLs expire after an hour: always ask for a fresh one).
export async function downloadEpub(pageId) {
  const { token } = await getConfig();
  const page = await call(token, 'pages/' + pageId);
  const part = f => +((f.name.match(/\.part(\d+)of\d+\.epub$/) || [])[1] || 0);
  const files = [...((page.properties.EPUB && page.properties.EPUB.files) || [])].sort((a, b) => part(a) - part(b));
  if (!files.length) throw new SyncError(0, 'This book has no file on Notion.');
  const blobs = [];
  for (const f of files) {
    const r = await fetch((f.file && f.file.url) || (f.external && f.external.url));
    if (!r.ok) throw new SyncError(r.status, `Download failed (${r.status}).`);
    blobs.push(await r.blob());
  }
  return new Blob(blobs, { type: 'application/epub+zip' });
}
