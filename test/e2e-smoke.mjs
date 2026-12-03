/* e2e-smoke.mjs — headless-browser smoke test for the PWA.
 *
 * Run:   node test/e2e-smoke.mjs
 * Env:   E2E_SHOTS=<dir>   where screenshots go (default: os.tmpdir())
 *        E2E_HEADED=1      show the browser
 *
 * Needs Playwright + Chromium already installed (it is required via
 * createRequire so a global / NODE_PATH install resolves; this file
 * never installs anything). Exit code 0 = every check passed.
 *
 * What it does, in one real Chromium page with an iPhone-13-sized
 * viewport (Chromium, not WebKit — the iOS UA is kept so the app's
 * iOS paths run, deviceScaleFactor 1):
 *   1. Serves this repo with a tiny built-in http server on
 *      127.0.0.1 (a secure context, so the service worker can
 *      register) with real MIME types (.js, .webmanifest, .wasm, ...).
 *   2. Boots the app and fails on ANY uncaught page error or
 *      console.error (404s for icon-*.png are tolerated — those
 *      icons are being added separately).
 *   3. Checks the studio renders (title, transport, the beat row)
 *      and that the service worker registers and activates.
 *   4. Imports a synthesized click-track WAV through the real
 *      #beat-file input (setInputFiles) and waits for the beat row
 *      to show it, then checks the beat blob landed in IndexedDB.
 *   5. Records a ~3 s take on the selected layer with Chromium's
 *      fake microphone (--use-fake-device-for-media-stream), stops
 *      it, and waits for the save. The v55 path is exercised for
 *      real: saveTakeVerified() writes the take and reads it back
 *      through db.js's run() wrapper (with its TX_TIMEOUT_MS bound).
 *      The test then reads IndexedDB itself and requires the take
 *      row with non-empty rawWav + alignedWav blobs, and no leftover
 *      takeChunks / takeRecovery rows for it (they are deleted only
 *      after a verified save).
 *   5b. Play/Stop, Rewind, the Sound panel, Key sheet, Loop and Setup
 *      open/close without errors.
 *   5c. v55 DB-timeout path, forced for real: a second IndexedDB
 *      connection holds a readwrite transaction on `takes`, so the
 *      next take's save queues past db.js TX_TIMEOUT_MS (10 s). The
 *      save-failed box + "Try saving again" must appear, the chunk
 *      safety copy must stay, and the retry (hold released) must save,
 *      read back and clean up the chunks.
 *   6. Reloads the page and confirms both takes survived in IndexedDB,
 *      in the localStorage session list, and on the Takes screen;
 *      the beat reloads from IndexedDB too.
 *   6b. Lost connection: site IndexedDB is cleared over CDP, which
 *      force-closes the app's open connection (the iOS "Connection to
 *      Indexed Database server lost" case); the next write (a beat
 *      re-import) must reopen the DB instead of failing.
 *   7. Screenshots after boot, after the take, and after reload.
 *
 * Gaps (cannot be proven in headless Chromium — documented, not
 * faked):
 *   - Bluetooth / headphone calibration needs a real acoustic
 *     loopback (speaker -> air -> mic). The fake mic plays a fixed
 *     beep, so the route detection's result is whatever the fake
 *     signal produces; the test only requires that the detection
 *     does not crash the page or block the take.
 *   - Audio CONTENT is not judged (pitch, timing, residual
 *     alignment): the fake device's tone is not a voice over a beat.
 *   - iOS-only behaviour (Safari AudioContext quirks, ITP 7-day
 *     eviction, Wake Lock on iOS < 18.4, Home Screen install) is not
 *     reproducible in Chromium.
 *   - In this Chromium, IndexedDB readwrite transactions serialise
 *     DB-wide, so the 5c hold also delays chunk writes (they time out
 *     and land after release). WebKit's per-store scheduling may differ.
 *   - The fake mic's tone clips, so the "That take clipped" notice is
 *     expected and is not treated as a failure.
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = process.env.E2E_SHOTS || os.tmpdir();
const HEADED = process.env.E2E_HEADED === '1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8'
};

// ------------------------------------------------------------ reporting

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail ? ' — ' + detail : ''));
  if (!ok) failures += 1;
  return ok;
}

// ------------------------------------------------------------ server

function startServer() {
  const server = http.createServer((req, res) => {
    let urlPath;
    try {
      urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    } catch (e) {
      res.writeHead(400); res.end(); return;
    }
    if (urlPath.endsWith('/')) urlPath += 'index.html';
    const file = path.normalize(path.join(ROOT, urlPath));
    if (!file.startsWith(ROOT + path.sep) || file.includes(`${path.sep}.git${path.sep}`)) {
      res.writeHead(403); res.end(); return;
    }
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Content-Length': st.size,
        'Cache-Control': 'no-cache'
      });
      if (req.method === 'HEAD') { res.end(); return; }
      fs.createReadStream(file).pipe(res);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

// ------------------------------------------------------------ beat

/* A 4 s, 44.1 kHz, 16-bit mono click track at 120 BPM: a 30 ms
 * decaying 1 kHz burst on every beat. */
function clickTrackWav(seconds = 4, rate = 44100, bpm = 120) {
  const n = Math.round(seconds * rate);
  const data = Buffer.alloc(n * 2);
  const every = Math.round(rate * 60 / bpm);
  const clickLen = Math.round(0.03 * rate);
  for (let i = 0; i < n; i += 1) {
    const k = i % every;
    let v = 0;
    if (k < clickLen) v = Math.sin(2 * Math.PI * 1000 * k / rate) * Math.exp(-k / (clickLen / 4)) * 0.8;
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767))), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

// ------------------------------------------------------------ page probes

/* Reads the app's IndexedDB directly (not through the app), so the
 * persistence claim does not depend on the app's own code. */
function idbSnapshot(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('phone-studio');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const names = Array.from(db.objectStoreNames);
      const out = { stores: names, takes: [], beats: [], chunks: 0, recovery: 0 };
      const want = ['takes', 'beats', 'takeChunks', 'takeRecovery'].filter((s) => names.includes(s));
      if (!want.length) { db.close(); resolve(out); return; }
      const tx = db.transaction(want, 'readonly');
      if (names.includes('takes')) {
        tx.objectStore('takes').getAll().onsuccess = (e) => {
          out.takes = e.target.result.map((t) => ({
            id: t.id,
            sessionId: t.sessionId,
            track: t.track,
            raw: t.rawWav ? t.rawWav.size : 0,
            aligned: t.alignedWav ? t.alignedWav.size : 0,
            duration: t.duration
          }));
        };
      }
      if (names.includes('beats')) {
        tx.objectStore('beats').getAll().onsuccess = (e) => {
          out.beats = e.target.result.map((b) => ({ sessionId: b.sessionId, originalName: b.originalName, size: b.blob ? b.blob.size : 0 }));
        };
      }
      if (names.includes('takeChunks')) tx.objectStore('takeChunks').count().onsuccess = (e) => { out.chunks = e.target.result; };
      if (names.includes('takeRecovery')) tx.objectStore('takeRecovery').count().onsuccess = (e) => { out.recovery = e.target.result; };
      tx.oncomplete = () => { db.close(); resolve(out); };
      tx.onerror = () => reject(tx.error);
    };
  }));
}

function sessionSnapshot(page) {
  return page.evaluate(() => {
    let sessions = [];
    try { sessions = JSON.parse(localStorage.getItem('ps.sessions.v1') || '[]'); } catch (e) { /* ignore */ }
    const current = localStorage.getItem('ps.currentSession.v1');
    const s = sessions.find((x) => x.id === current) || sessions[0] || null;
    if (!s) return null;
    const takeIds = [];
    Object.keys(s.tracks || {}).forEach((k) => {
      ((s.tracks[k] && s.tracks[k].takes) || []).forEach((t) => takeIds.push(t.id));
    });
    return { id: s.id, beatFileName: s.beatFileName, beatOriginalName: s.beatOriginalName, takeIds };
  });
}

async function shot(page, name) {
  const file = path.join(SHOTS, `e2e-${name}.png`);
  await page.screenshot({ path: file, fullPage: false });
  console.log('      screenshot: ' + file);
  return file;
}

// ------------------------------------------------------------ main

async function main() {
  // A hung step must fail the run, not hang CI.
  const watchdog = setTimeout(() => {
    console.log('FAIL  watchdog: the run took longer than 170 s');
    process.exit(1);
  }, 170000);
  watchdog.unref();
  fs.mkdirSync(SHOTS, { recursive: true });
  const server = await startServer();
  const base = `http://127.0.0.1:${server.address().port}/`;
  console.log('serving ' + ROOT + ' at ' + base);

  const browser = await chromium.launch({
    headless: !HEADED,
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required'
    ]
  });

  // iPhone 13 minus the WebKit-only bits: Chromium engine, DPR 1.
  const { defaultBrowserType, deviceScaleFactor, ...iphone } = devices['iPhone 13'];
  const context = await browser.newContext({
    ...iphone,
    deviceScaleFactor: 1,
    permissions: ['microphone']
  });

  const problems = [];
  const consoleLog = [];
  const tolerated = (text, url) => /icon-[^/]*\.png/.test(url || '') || /icon-[^/]*\.png/.test(text || '');
  context.on('weberror', (err) => problems.push('weberror: ' + (err.error() && err.error().stack || err.error())));

  const page = await context.newPage();
  page.on('pageerror', (err) => problems.push('pageerror: ' + (err.stack || err.message)));
  page.on('console', (msg) => {
    const text = msg.text();
    const url = msg.location() && msg.location().url;
    consoleLog.push(`[${msg.type()}] ${text}`);
    if (msg.type() === 'error' && !tolerated(text, url)) problems.push('console.error: ' + text + (url ? ' @ ' + url : ''));
  });
  page.on('response', (res) => {
    if (res.status() >= 400 && !tolerated('', res.url())) problems.push(`HTTP ${res.status()} ${res.url()}`);
  });
  // The app confirms before destructive steps; a stray dialog must
  // not hang the run.
  page.on('dialog', (d) => { problems.push('unexpected dialog: ' + d.message()); d.dismiss().catch(() => {}); });

  try {
    // ---- 1. boot
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForSelector('#transport-record', { state: 'visible' });
    // The heavy modules load on idle (<= 2 s) and the boot route
    // detection may run (~4.5 s, mic already granted). Let both settle.
    await page.waitForFunction(() => !document.getElementById('transport-record').disabled, null, { timeout: 15000 });
    check('boot: studio view visible', await page.isVisible('#studio-view'));
    check('boot: song title rendered', (await page.textContent('#topbar-song-name')).trim().length > 0,
      JSON.stringify(await page.textContent('#topbar-song-name')));
    const rows = await page.$$eval('#tracks > *', (els) => els.length);
    check('boot: track rows rendered', rows >= 4, rows + ' rows (beat + 3 vocal layers expected)');
    const beatRowText = await page.textContent('#tracks');
    check('boot: beat row offers an import', /import/i.test(beatRowText), beatRowText.slice(0, 80));

    // ---- 2. service worker
    const sw = await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return { supported: false };
      const reg = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise((r) => setTimeout(() => r(null), 15000))
      ]);
      return { supported: true, ready: !!reg, active: !!(reg && reg.active), scope: reg && reg.scope };
    });
    check('service worker registers + activates', sw.supported && sw.ready && sw.active, JSON.stringify(sw));
    await shot(page, '1-boot');

    // ---- 3. beat import through the real file input
    const wav = clickTrackWav();
    await page.setInputFiles('#beat-file', { name: 'click-120.wav', mimeType: 'audio/wav', buffer: wav });
    await page.waitForFunction(() => /click-120\.wav/.test(document.getElementById('tracks').textContent) &&
      !/Loading…/.test(document.getElementById('tracks').textContent), null, { timeout: 30000 });
    check('beat import: beat row shows the file', true);
    const errVisible = await page.isVisible('#error-box');
    check('beat import: no error box', !errVisible, errVisible ? await page.textContent('#error-text') : '');
    let db = await idbSnapshot(page);
    check('beat import: blob stored in IndexedDB', db.beats.length === 1 && db.beats[0].size === wav.length,
      JSON.stringify(db.beats));
    let sess = await sessionSnapshot(page);
    check('beat import: session references the beat', sess && sess.beatOriginalName === 'click-120.wav', JSON.stringify(sess));

    // ---- 4. record a take with the fake mic
    await page.waitForFunction(() => !document.getElementById('transport-record').disabled, null, { timeout: 15000 });
    const takesBefore = db.takes.length;
    await page.click('#transport-record');
    await page.waitForFunction(() => document.getElementById('transport-record').classList.contains('recording'),
      null, { timeout: 20000 });
    check('record: take started (button shows Stop)', true,
      await page.getAttribute('#transport-record', 'aria-label'));
    await page.waitForTimeout(3000);
    await shot(page, '2-recording');
    await page.click('#transport-record');
    // The save is done when the take row is in IDB and the chunk
    // safety copy is gone (deleted only after a verified read-back).
    await page.waitForFunction(() => new Promise((resolve) => {
      const req = indexedDB.open('phone-studio');
      req.onsuccess = () => {
        const d = req.result;
        const tx = d.transaction(['takes'], 'readonly');
        const c = tx.objectStore('takes').count();
        c.onsuccess = () => { d.close(); resolve(c.result > 0); };
        c.onerror = () => { d.close(); resolve(false); };
      };
      req.onerror = () => resolve(false);
    }), null, { timeout: 30000, polling: 250 });
    await page.waitForFunction(() => !document.getElementById('transport-record').classList.contains('recording') &&
      !document.getElementById('transport-record').disabled, null, { timeout: 20000 });
    await page.waitForTimeout(1000); // chunk/recovery cleanup runs after the verified save
    db = await idbSnapshot(page);
    const newTakes = db.takes.slice(takesBefore);
    check('save: one take row in IndexedDB', newTakes.length === 1, JSON.stringify(db.takes));
    const take = newTakes[0] || {};
    check('save: read-back blobs non-empty', take.raw > 44 && take.aligned > 44,
      `rawWav ${take.raw} B, alignedWav ${take.aligned} B`);
    check('save: chunk safety copy cleaned up', db.chunks === 0 && db.recovery === 0,
      `takeChunks ${db.chunks}, takeRecovery ${db.recovery}`);
    sess = await sessionSnapshot(page);
    check('save: take listed in the session', !!(sess && sess.takeIds.includes(take.id)), JSON.stringify(sess && sess.takeIds));
    const errAfterTake = await page.isVisible('#error-box') ? await page.textContent('#error-text') : '';
    console.log('      after-take message: ' + (errAfterTake || '(none)'));
    check('save: no save-failure error shown', !/could not be saved|Try saving again|timed out/i.test(errAfterTake), errAfterTake);
    await shot(page, '3-after-take');
    if (await page.isVisible('#error-box')) await page.click('#error-dismiss');

    // ---- 4b. the other core controls must not throw
    await page.click('#transport-play');
    await page.waitForFunction(() => document.getElementById('transport-play').getAttribute('aria-label') === 'Stop',
      null, { timeout: 15000 });
    await page.waitForTimeout(1500);
    const lineMoved = await page.textContent('#time-label');
    check('play: playback starts (Play becomes Stop)', true, 'time label ' + lineMoved);
    await page.click('#transport-play');
    await page.waitForFunction(() => document.getElementById('transport-play').getAttribute('aria-label') === 'Play',
      null, { timeout: 10000 });
    check('play: playback stops', true);
    await page.click('#transport-rewind');
    await page.click('#fx-open');
    check('sound panel opens', await page.isVisible('#fx-panel'));
    const pills = await page.$$eval('#preset-pills button', (els) => els.length);
    check('sound panel: preset pills rendered', pills >= 1, pills + ' pills');
    await page.click('#fx-close');
    check('sound panel closes', !(await page.isVisible('#fx-panel')));
    await page.click('#topbar-key');
    check('key sheet opens', await page.isVisible('#key-sheet'));
    await page.click('#key-sheet-close');
    check('key sheet closes', !(await page.isVisible('#key-sheet')));
    await page.click('#loop-toggle');
    await page.waitForTimeout(200);
    await page.click('#loop-toggle');
    await page.click('#setup-open');
    check('setup view opens', await page.isVisible('#setup-view'));
    await page.click('#setup-back');
    check('setup view closes', await page.isVisible('#studio-view'));

    // ---- 4c. v55 DB-timeout path, for real: a second connection
    // holds a readwrite transaction on the `takes` store (kept alive
    // with a chain of gets), so the app's save queues behind it and
    // db.js's 10 s TX_TIMEOUT_MS must fire. The app must show the
    // save-failed box with "Try saving again", keep the chunk safety
    // copy, and the retry (after the hold is released) must save +
    // read back.
    await page.evaluate(() => new Promise((resolve, reject) => {
      const req = indexedDB.open('phone-studio');
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const d = req.result;
        const tx = d.transaction(['takes'], 'readwrite');
        const store = tx.objectStore('takes');
        window.__holdTakes = true;
        window.__holdReleased = false;
        const spin = () => { if (window.__holdTakes) store.get('__e2e-hold__').onsuccess = spin; };
        spin();
        tx.oncomplete = () => { d.close(); window.__holdReleased = true; };
        resolve();
      };
    }));
    await page.waitForFunction(() => !document.getElementById('transport-record').disabled, null, { timeout: 15000 });
    await page.click('#transport-record');
    await page.waitForFunction(() => document.getElementById('transport-record').classList.contains('recording'),
      null, { timeout: 20000 });
    await page.waitForTimeout(2500);
    await page.click('#transport-record');
    const tHeld = Date.now();
    await page.waitForFunction(() => document.getElementById('error-box').style.display !== 'none' &&
      document.getElementById('error-retry').style.display !== 'none', null, { timeout: 30000 });
    const heldMsg = await page.textContent('#error-text');
    check('db timeout: save-failed box with "Try saving again" appears', /could not be saved/.test(heldMsg),
      `after ${((Date.now() - tHeld) / 1000).toFixed(1)} s: ${heldMsg.slice(0, 70)}…`);
    await shot(page, '4-save-timeout');
    // Release the hold. (In this Chromium, IndexedDB is SQLite-backed
    // and readwrite transactions serialise DB-wide, so the hold also
    // queued the take's chunk writes; they land once it is released.)
    await page.evaluate(() => { window.__holdTakes = false; });
    await page.waitForFunction(() => window.__holdReleased === true, null, { timeout: 10000 });
    await page.waitForTimeout(1500);
    db = await idbSnapshot(page);
    check('db timeout: chunk safety copy kept while the take is unsaved', db.chunks > 0 && db.recovery > 0,
      `takeChunks ${db.chunks}, takeRecovery ${db.recovery}`);
    check('db timeout: retry button still offered', await page.isVisible('#error-retry'));
    await page.click('#error-retry');
    await page.waitForFunction(() => !/could not be saved/.test(document.getElementById('error-text').textContent) ||
      document.getElementById('error-box').style.display === 'none', null, { timeout: 20000 });
    await page.waitForTimeout(1000);
    db = await idbSnapshot(page);
    check('db timeout: retry saves the take (2 takes in IndexedDB)', db.takes.length === 2 &&
      db.takes.every((t) => t.raw > 44 && t.aligned > 44), JSON.stringify(db.takes.map((t) => [t.raw, t.aligned])));
    check('db timeout: chunks cleaned up after the verified retry', db.chunks === 0 && db.recovery === 0,
      `takeChunks ${db.chunks}, takeRecovery ${db.recovery}`);
    sess = await sessionSnapshot(page);
    check('db timeout: both takes listed in the session', !!(sess && sess.takeIds.length === 2), JSON.stringify(sess && sess.takeIds));
    if (await page.isVisible('#error-box')) await page.click('#error-dismiss');

    // ---- 5. reload: the take must still be there
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('#transport-record', { state: 'visible' });
    await page.waitForFunction(() => /click-120\.wav/.test(document.getElementById('tracks').textContent) &&
      !/Loading…|loading…/.test(document.getElementById('tracks').textContent), null, { timeout: 30000 });
    check('reload: beat restored from IndexedDB', true);
    db = await idbSnapshot(page);
    const persisted = db.takes.find((t) => t.id === take.id);
    check('reload: take still in IndexedDB', !!persisted && persisted.raw === take.raw && persisted.aligned === take.aligned,
      JSON.stringify(persisted));
    sess = await sessionSnapshot(page);
    check('reload: take still in the session list', !!(sess && sess.takeIds.includes(take.id)));
    check('reload: both takes (incl. the timed-out + retried one) survive', db.takes.length === 2 &&
      !!(sess && sess.takeIds.length === 2), `${db.takes.length} in IndexedDB, ${sess && sess.takeIds.length} in the session`);
    await page.click('#takes-open');
    await page.waitForSelector('#take-sheet', { state: 'visible' });
    await page.waitForFunction(() => document.querySelectorAll('#sheet-list button').length > 0, null, { timeout: 10000 });
    const sheetText = await page.textContent('#sheet-list');
    check('reload: Takes screen lists the take', /take\s*1|#1|1/i.test(sheetText), sheetText.replace(/\s+/g, ' ').slice(0, 120));
    await shot(page, '5-takes-after-reload');
    await page.click('#sheet-close');
    await page.waitForTimeout(300);
    await shot(page, '6-studio-after-reload');

    // ---- 6. lost DB connection (the iOS "Connection to Indexed
    // Database server lost" case): the browser force-closes the
    // app's open IndexedDB connection. Chromium does that when site
    // data is cleared over CDP (it fires `close` on the connection).
    // The app must reopen on its next write instead of failing every
    // save until the page is reloaded.
    const cdp = await context.newCDPSession(page);
    await cdp.send('Storage.clearDataForOrigin', { origin: base.replace(/\/$/, ''), storageTypes: 'indexeddb' });
    await page.waitForTimeout(500);
    await page.setInputFiles('#beat-file', { name: 'click-again.wav', mimeType: 'audio/wav', buffer: wav });
    await page.waitForFunction(() => /click-again\.wav/.test(document.getElementById('tracks').textContent) ||
      document.getElementById('error-box').style.display !== 'none', null, { timeout: 30000 });
    const lostMsg = await page.isVisible('#error-box') ? await page.textContent('#error-text') : '';
    db = await idbSnapshot(page);
    check('lost connection: next write reopens the DB (beat re-import lands)',
      !lostMsg && db.beats.length === 1 && db.beats[0].originalName === 'click-again.wav',
      lostMsg || JSON.stringify(db.beats));
  } catch (err) {
    check('flow completed without a step timing out', false, err.message.split('\n')[0]);
    try { await shot(page, 'failure'); } catch (e) { /* ignore */ }
  } finally {
    check('no uncaught page errors / console.error / HTTP errors', problems.length === 0,
      problems.length ? '\n        ' + problems.join('\n        ') : '');
    if (failures || process.env.E2E_VERBOSE === '1') {
      console.log('--- page console (last 40) ---');
      consoleLog.slice(-40).forEach((l) => console.log('  ' + l));
    }
    await browser.close();
    server.close();
  }

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nall e2e checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
