/* db.js — IndexedDB storage for takes and beats (the big Blobs).
 *
 * Lightweight metadata (sessions, take lists, calibrations) lives in
 * localStorage (see store.js). The audio itself lives here:
 *   takes: keyed by take id — raw + aligned WAV Blobs + metadata
 *   beats: keyed by session id — the original imported beat file
 *   misc:  keyed by name — the mic-test recording
 *   takeChunks: one record per 48,000-sample chunk written WHILE a
 *     take is recording (Step 1B). Keyed by
 *     `${sessionId}/${track}/${takeId}/${index}` with an index on
 *     takeId, so a take killed mid-record can be rebuilt from its
 *     chunks on the next boot — at most the last partial second is
 *     lost. Chunk rows are deleted once the take is saved.
 *   takeRecovery: one record per take (v25, QUEUE #59) — the sound
 *     identity frozen at record start (key/preset/strength/macros/
 *     chainOn/bypass/tone + the beat fields), keyed by takeId, so
 *     a take killed mid-record and rebuilt from its chunks stamps
 *     what he sang in, not the song's live fields (which may have
 *     changed since the crash). Deleted once the take is saved.
 *
 * Loads in the browser as window.PS.db. Promise-based.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.PS = root.PS || {};
    root.PS.db = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var DB_NAME = 'phone-studio';
  var DB_VERSION = 3;
  var dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    var opening = dbPromise = new Promise(function (resolve, reject) {
      var request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = function () {
        var db = request.result;
        if (!db.objectStoreNames.contains('takes')) {
          var takes = db.createObjectStore('takes', { keyPath: 'id' });
          takes.createIndex('sessionId', 'sessionId', { unique: false });
        }
        if (!db.objectStoreNames.contains('beats')) {
          db.createObjectStore('beats', { keyPath: 'sessionId' });
        }
        if (!db.objectStoreNames.contains('misc')) {
          db.createObjectStore('misc', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('takeChunks')) {
          var chunks = db.createObjectStore('takeChunks', { keyPath: 'key' });
          chunks.createIndex('takeId', 'takeId', { unique: false });
        }
        // v25 (QUEUE #59): one at-record sound-identity row per
        // take, keyed by takeId. Created on upgrade only — a
        // take recorded before v25 simply has no row (the recovery
        // falls back to the session's fields + flags the take).
        if (!db.objectStoreNames.contains('takeRecovery')) {
          db.createObjectStore('takeRecovery', { keyPath: 'takeId' });
        }
      };
      request.onsuccess = function () {
        var db = request.result;
        // e2e fix: never keep a dead connection cached. The browser
        // can close it under the app (iOS "Connection to Indexed
        // Database server lost", site data cleared) and a newer
        // DB_VERSION in another tab asks it to close. Either way
        // the next call must reopen — a cached closed connection
        // made EVERY later save (and "Try saving again") fail with
        // InvalidStateError until the app was reloaded.
        db.onclose = function () { forget(opening); };
        db.onversionchange = function () { db.close(); forget(opening); };
        resolve(db);
      };
      request.onerror = function () { forget(opening); reject(request.error); };
      request.onblocked = function () { forget(opening); reject(new Error('Database is blocked.')); };
    });
    return dbPromise;
  }

  // Drop a cached open() only if it is still the current one.
  function forget(p) {
    if (dbPromise === p) dbPromise = null;
  }

  // db.transaction() on a closing/closed connection throws
  // InvalidStateError (the close event can lag the close). Forget
  // that connection and retry ONCE on a fresh one. work(tx) runs in
  // the same callback that created tx, so the transaction is still
  // active when work issues its first request.
  function withTx(storeName, mode, work) {
    var current = open();
    return current.then(function (db) {
      var tx;
      try {
        tx = db.transaction(storeName, mode);
      } catch (err) {
        if (!err || err.name !== 'InvalidStateError') throw err;
        forget(current);
        return open().then(function (fresh) { return work(fresh.transaction(storeName, mode)); });
      }
      return work(tx);
    });
  }

  // Every transaction is bounded (v55 hardening, QUEUE #190 trace):
  // a transaction that never settles used to hang the save forever
  // with no error and no retry. 10 s is far beyond any healthy
  // local write; past it the caller gets a real rejection and the
  // save-failure path (retry button / chunk recovery) takes over.
  var TX_TIMEOUT_MS = 10000;

  function withTimeout(promise, ms) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        reject(new Error('Database timed out.'));
      }, ms);
      promise.then(function (v) { clearTimeout(timer); resolve(v); },
        function (e) { clearTimeout(timer); reject(e); });
    });
  }

  function run(storeName, mode, fn) {
    return withTimeout(withTx(storeName, mode, function (tx) {
      return new Promise(function (resolve, reject) {
        var store = tx.objectStore(storeName);
        var result;
        try {
          result = fn(store);
        } catch (err) {
          reject(err);
          return;
        }
        tx.oncomplete = function () { resolve(result && result.result !== undefined ? result.result : undefined); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error || new Error('Transaction aborted.')); };
      });
    }), TX_TIMEOUT_MS);
  }

  function put(storeName, value) {
    return run(storeName, 'readwrite', function (store) { return store.put(value); });
  }

  function get(storeName, key) {
    return run(storeName, 'readonly', function (store) { return store.get(key); });
  }

  function remove(storeName, key) {
    return run(storeName, 'readwrite', function (store) { return store.delete(key); });
  }

  function getAllByIndex(storeName, indexName, key) {
    return run(storeName, 'readonly', function (store) {
      return store.index(indexName).getAll(key);
    });
  }

  return {
    open: open,
    saveTake: function (take) { return put('takes', take); },
    getTake: function (id) { return get('takes', id); },
    getTakesBySession: function (sessionId) { return getAllByIndex('takes', 'sessionId', sessionId); },
    deleteTake: function (id) { return remove('takes', id); },
    saveBeat: function (beat) { return put('beats', beat); },
    getBeat: function (sessionId) { return get('beats', sessionId); },
    deleteBeat: function (sessionId) { return remove('beats', sessionId); },
    saveMisc: function (key, value) { return put('misc', { key: key, value: value }); },
    getMisc: function (key) {
      return get('misc', key).then(function (row) { return row ? row.value : undefined; });
    },
    deleteMisc: function (key) { return remove('misc', key); },
    // --- Take chunks (Step 1B): one row per 48,000-sample chunk. ---
    saveTakeChunk: function (chunk) { return put('takeChunks', chunk); },
    getTakeChunks: function (takeId) { return getAllByIndex('takeChunks', 'takeId', takeId); },
    getAllTakeChunks: function () {
      return withTimeout(withTx('takeChunks', 'readonly', function (tx) {
        return new Promise(function (resolve, reject) {
          var req = tx.objectStore('takeChunks').getAll();
          req.onsuccess = function () { resolve(req.result || []); };
          req.onerror = function () { reject(req.error); };
        });
      }), TX_TIMEOUT_MS);
    },
    deleteTakeChunks: function (takeId) {
      return getAllByIndex('takeChunks', 'takeId', takeId).then(function (rows) {
        if (!rows || rows.length === 0) return;
        return withTimeout(withTx('takeChunks', 'readwrite', function (tx) {
          return new Promise(function (resolve, reject) {
            var store = tx.objectStore('takeChunks');
            rows.forEach(function (r) { store.delete(r.key); });
            tx.oncomplete = function () { resolve(); };
            tx.onerror = function () { reject(tx.error); };
          });
        }), TX_TIMEOUT_MS);
      });
    },
    // --- Take recovery record (v25, QUEUE #59): the at-record
    // sound identity, one row per take, keyed by takeId. Written
    // when the first chunk lands; deleted once the take is saved.
    saveTakeRecovery: function (record) { return put('takeRecovery', record); },
    getTakeRecovery: function (takeId) { return get('takeRecovery', takeId); },
    deleteTakeRecovery: function (takeId) { return remove('takeRecovery', takeId); }
  };
});
