# VN Reader — web app

A visual-novel style EPUB reader for the browser, meant to replace the Expo app
([my-vn-reader-app](https://github.com/reyesvictor/my-vn-reader-app), private). Sentence by sentence, with a
typewriter effect, sounds, auto mode, bionic reading and RSVP. Made for phone use (Pixel 7a, Firefox / Chrome) and
installable as a PWA. Also runs on an old iPad stuck on iOS 12 (Safari 12.1, the engine of every iOS 12 browser).

Live: https://reyesvictor.github.io/my-vn-reader-web-app/

## Status
v1: library (import EPUBs, progress kept even after removing a book), sentence-by-sentence reader with typewriter,
auto mode, pause, bionic, RSVP, sounds + volume, wake lock, chapters from the real table of contents with chapter
progress, per-book settings, themes (Cyber, Dark, Light, Snow, Amber, Detective, VHS, Horror, Arcade), night dim, minimal display. Then: notes, word
lookup, images, footnotes, reading stats, chapter read/unread marks, scene-change marks (* * *), untitled-chapter marks (◆). RSVP keeps the fixation
letter on the middle of the screen, flows sentence to sentence, speeds up gently after each resume, marks dialogue and
rests the eyes every few minutes (Settings → RSVP & bionic). The reader always opens paused (tap the middle).
`spike/` is the feasibility test page that validated the web approach on the phone (Firefox).

## Layout
```
index.html, css/app.css     app shell + themes
js/main.js                  routing (#/ library, #/read/<id> reader) + library view
js/ui/reader.js             reader engine (state machine typing → holding → next), HUD, chapters, settings sheets
js/core/zip.js              ZIP reader (native DecompressionStream)
js/core/epub.js             EPUB → sentences / headings / chapters (spine + nav/ncx TOC, #anchors) / images / notes / scene breaks
js/core/splitter.js         sentence splitter (abbreviations, quotes « » „ “ ” "…") — pure, tested in node
js/store/db.js, library.js  IndexedDB (meta, parsed cache, files, per-book state, kv)
js/sync/notion.js           optional sync through the owner's Notion (☁ in the library): state rows + EPUB uploads
js/settings.js audio.js wake.js dim.js (night dim) stats.js (reading records)
fonts/ sfx/ icons/ sw.js manifest.webmanifest
js/core/zip.js, inflate.js  EPUB unzip: DecompressionStream, or a small JS inflate where it is missing (iOS 12)
tests/                      npm test (node ≥ 18, no dependencies): splitter, inflate vs zlib, iOS 12 syntax/API check
```

## Principles
- **No build, no npm dependencies.** Plain HTML/CSS/JS (ES modules) served as static files. Third-party code,
  if ever needed, is vendored as a single `.js` file under `vendor/`.
- **Safari 12 compatible** (an iPad on iOS 12): no `?.` `??` `||=`, class fields, `matchAll`, `Blob.arrayBuffer()`
  (use `new Response(blob).arrayBuffer()`), pointer events without a touch fallback, CSS `inset` or flex `gap` without
  the `.no-flexgap` fallback. `tests/ios12.test.js` (in `npm test`) flags them; a line may opt out with `ios12-ok`.
- Books stay on the device: EPUBs are unzipped in the browser (`DecompressionStream`, or `js/core/inflate.js`) and stored in IndexedDB. The only
  exception is the optional Notion sync (☁), which uploads them to the owner's own Notion with a token typed on the device
  (never stored in this repo).

## Run locally
```bash
python3 -m http.server 8765
```
Then open http://localhost:8765/ (put test EPUBs in the git-ignored `data/` folder). Wake lock, service worker and clipboard need a secure context:
`localhost` counts as one, but a LAN IP does not. On the phone, use the GitHub Pages URL.

## Deploy
GitHub Pages serves the `main` branch root (Settings → Pages → Deploy from a branch → `main` / root).
