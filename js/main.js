// App entry: hash routing between the library (#/) and the reader (#/read/<id>).
import { importFile, openBook, removeBook, listBooks, defaultSettings } from './store/library.js';
import { openReader, closeReader } from './ui/reader.js';
import { get, flushAll } from './store/db.js';
import { loadDim } from './dim.js';
import { syncNow, pushChanges, downloadEpub, getConfig, setConfig } from './sync/notion.js';

const $ = s => document.querySelector(s);
const status = msg => { $('#libStatus').textContent = msg || ''; };

async function route() {
  const m = location.hash.match(/^#\/read\/(\w+)/);
  if (m) {
    try {
      const book = await openBook(m[1]);
      $('#library').hidden = true; $('#reader').hidden = false;
      openReader(book, { exit: () => { location.hash = '#/'; } });
    } catch (e) { status(e.message); location.hash = '#/'; }
  } else {
    closeReader();
    $('#reader').hidden = true; $('#library').hidden = false;
    document.body.dataset.theme = (await defaultSettings()).theme;
    document.querySelector('meta[name=theme-color]').content = getComputedStyle(document.body).getPropertyValue('--bg').trim();
    await renderLibrary();
    runSync();
  }
}

async function renderLibrary() {
  const { books } = await listBooks();
  const list = $('#bookList'); list.innerHTML = '';
  const last = await get('kv', 'lastBook');
  const cont = books.find(b => b.id === last);
  $('#continue').innerHTML = '';
  if (cont) {
    const b = document.createElement('button'); b.className = 'continue';
    b.innerHTML = `<small>Continue</small>`; b.append(cont.title);
    b.onclick = () => { location.hash = '#/read/' + cont.id; };
    $('#continue').appendChild(b);
  }
  await renderSyncParts();
  if (!books.length) { list.innerHTML = '<li class="lib-foot">No books yet. Import an EPUB.</li>'; return; }
  for (const book of books) {
    const pct = Math.round(((book.index || 0) + 1) / Math.max(1, book.total) * 100);
    const li = document.createElement('li'); li.className = 'book';
    const open = document.createElement('button'); open.className = 'open';
    const t = document.createElement('span'); t.className = 't'; t.textContent = book.title;
    const a = document.createElement('span'); a.className = 'a'; a.textContent = `${book.author ? book.author + ' · ' : ''}${book.index ? pct + '%' : 'new'}`;
    const bar = document.createElement('div'); bar.className = 'bar'; bar.innerHTML = `<div style="width:${book.index ? pct : 0}%"></div>`;
    open.append(t, a, bar);
    open.onclick = () => { location.hash = '#/read/' + book.id; };
    const del = document.createElement('button'); del.className = 'del'; del.textContent = '✕'; del.title = 'Remove';
    del.onclick = async () => {
      if (!confirm(`Remove “${book.title}” from the library?\n\nProgress and settings are kept: import the same file again to restore them.`)) return;
      await removeBook(book.id); renderLibrary();
    };
    li.append(open, del); list.appendChild(li);
  }
}

// ---------------------------------------------------------------- Notion sync (#36)
const pct = b => Math.round(((b.index || 0) + 1) / Math.max(1, b.total || 1) * 100);
async function renderSyncParts() {
  const cfg = await getConfig();
  $('#libFoot').textContent = cfg.token
    ? 'Synced with Notion: progress, settings, notes and EPUBs. Removing a book keeps its progress and settings.'
    : 'Books stay on this device (nothing is uploaded, ☁ to sync with Notion). Removing a book keeps its progress and settings: import the same file again to get them back.';
  const remote = cfg.token ? cfg.remote || [] : [];
  const list = $('#cloudList'); list.innerHTML = '';
  $('#cloudHead').hidden = !remote.length;
  for (const r of remote) {
    const li = document.createElement('li'); li.className = 'book cloud';
    const open = document.createElement('button'); open.className = 'open';
    const t = document.createElement('span'); t.className = 't'; t.textContent = r.title;
    const a = document.createElement('span'); a.className = 'a';
    a.textContent = `${r.author ? r.author + ' · ' : ''}${r.index ? pct(r) + '%' : 'new'} · tap to download`;
    open.append(t, a);
    open.onclick = async () => {
      try {
        status(`Downloading “${r.title}”…`);
        const { id } = await importFile(await downloadEpub(r.pageId));
        await setConfig({ remote: (await getConfig()).remote.filter(x => x.id !== r.id) });
        status(''); location.hash = '#/read/' + id;
      } catch (e) { status(e.message); console.error(e); }
    };
    li.append(open); list.appendChild(li);
  }
}

let syncing = null;
function runSync() {
  if (!syncing) syncing = (async () => {
    try {
      const r = await syncNow(status, n => confirm(
        `First sync on this device: Notion already has ${n} of the same item(s) (book progress, default settings).\n\n` +
        `OK = keep THIS device's (it replaces Notion's).\nCancel = take Notion's (it replaces this device's).`) ? 'local' : 'remote');
      if (r) {
        const bits = [r.pulled && `${r.pulled} ↓`, r.pushed && `${r.pushed} ↑`, r.uploaded && `${r.uploaded} EPUB uploaded`].filter(Boolean);
        status(`Synced with Notion ✓${bits.length ? ' (' + bits.join(', ') + ')' : ''}` +
          (r.skipped.length ? ` · not uploaded: ${r.skipped.join(', ')}` : ''));
      }
    } catch (e) { await setConfig({ error: e.message }); status(e.message); console.error(e); }
    syncing = null;
    if (!$('#library').hidden) renderLibrary();
    renderSyncInfo();
  })();
  return syncing;
}
document.addEventListener('visibilitychange', () => {   // the reader saved first (its listener runs before this one)
  if (document.visibilityState === 'hidden' && !syncing) flushAll().then(pushChanges).catch(e => console.warn('sync push', e));
});

async function renderSyncInfo() {
  const cfg = await getConfig();
  $('#syncInfo').textContent = !cfg.token ? 'Sync is off.'
    : cfg.error ? cfg.error
    : cfg.lastSync ? `Last sync: ${new Date(cfg.lastSync).toLocaleString()}` : 'Not synced yet.';
  $('#syncNowBtn').disabled = $('#syncOff').disabled = !cfg.token;
}
$('#btnSync').onclick = async () => {
  const cfg = await getConfig();
  $('#syncToken').value = cfg.token || '';
  await renderSyncInfo();
  $('#sheetBg').hidden = false; $('#syncSheet').hidden = false;
};
$('#syncSave').onclick = async () => {
  const token = $('#syncToken').value.trim();
  if (!/^(ntn_|secret_)\S{20,}$/.test(token)) {
    $('#syncInfo').textContent = 'That is not a Notion token: it starts with ntn_ (Notion → integration → API token → copy).'; return;
  }
  const old = await getConfig();
  await setConfig({ token, error: '',
    ...(token !== old.token && { dbId: '', pages: {}, synced: {}, maxUpload: 0, lastSync: 0 }) });   // another integration: find its database again, first sync again
  $('#syncInfo').textContent = 'Syncing…';
  await runSync();
};
$('#syncNowBtn').onclick = () => { $('#syncInfo').textContent = 'Syncing…'; runSync(); };
$('#syncOff').onclick = async () => {
  if (!confirm('Turn off Notion sync on this device?\n\nNothing is deleted, here or on Notion.')) return;
  await setConfig({ token: '', error: '' });
  renderSyncInfo(); renderLibrary(); status('');
};

$('#fileInput').onchange = async e => {
  const files = [...e.target.files]; e.target.value = '';
  let lastId = null;
  for (const [i, f] of files.entries()) {
    status(`Importing ${i + 1}/${files.length}: ${f.name}…`);
    try { const r = await importFile(f); lastId = r.id; if (r.restored) status(`Restored saved progress for ${f.name}`); }
    catch (err) { status(`Failed: ${f.name} — ${err.message}`); console.error(err); return; }
  }
  if (files.length === 1 && lastId) location.hash = '#/read/' + lastId;
  else { status(`Imported ${files.length} books.`); renderLibrary(); }
};

// Safari 12 (every browser on iOS 12) ignores `gap` in flexbox: css/app.css then spaces with margins.
(() => {
  const t = document.createElement('div');
  t.style.cssText = 'display:flex;flex-direction:column;row-gap:1px;position:absolute;visibility:hidden';
  t.append(document.createElement('div'), document.createElement('div'));
  document.body.append(t);
  if (t.scrollHeight !== 1) document.documentElement.classList.add('no-flexgap');
  t.remove();
})();

addEventListener('hashchange', route);
loadDim();
route();
if ('serviceWorker' in navigator && isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});
