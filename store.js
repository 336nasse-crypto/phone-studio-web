/* store.js — localStorage for sessions, take lists, and calibrations.
 *
 * Sessions (songs): one beat + three vocal tracks, like the native
 * SessionStore. Take WAVs live in IndexedDB (see db.js); this file
 * holds only the lightweight metadata.
 *
 * Calibrations: Safari exposes no Bluetooth device identity, so a
 * calibration is stored under a LABEL THE USER TYPES ("my AirPods"),
 * not a device UID. The user picks which headphones they are wearing
 * before a take; the app uses that pair's measured delay.
 *
 * Loads in the browser as window.PS.store.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.PS = root.PS || {};
    root.PS.store = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var SESSIONS_KEY = 'ps.sessions.v1';
  var CURRENT_KEY = 'ps.currentSession.v1';
  var CALIBRATIONS_KEY = 'ps.calibrations.v1';
  var ACTIVE_CAL_KEY = 'ps.activeCalibration.v1';
  // v54 (QUEUE #173 #2): the monitor toggle survives a reload — the
  // toggle lives in its own key (not in the session: it is a device
  // preference, not a song setting). Absent = on (the v38 default).
  var MONITOR_KEY = 'ps.monitorOn.v1';
  // v40 (QUEUE #124): per-layer volume lives WITH the layer — in
  // the session (session.layerVolumes, kind -> percent). No separate
  // key: a layer's level survives a reload exactly as long as the
  // layer does, because the session is what persists. The master
  // volume key is gone with the master slider (Denasse: no sliders
  // — the phone's hardware buttons are the overall volume).
  var LAYER_VOLUME_DEFAULT = 100; // percent; 0..150 in steps of 25
  var LAB_REPORTS_KEY = 'ps.labReports.v1'; // route-lab reports, keyed by label
  var SEEN_DEVICES_KEY = 'ps.seenDevices.v1'; // audioinput deviceIds seen (Step 0C)
  var BANNER_KEY = 'ps.bannerDismissed.v1'; // which one-time banners were dismissed

  var TRACKS = ['lead', 'adlibs', 'harmonies'];
  // v29 (mockup 12): the layers are named like a song — "Main
  // vocal", not "Lead". The mockup's colors: warm orange for the
  // main vocal, teal for ad-libs, violet for harmonies/doubles.
  var TRACK_NAMES = { lead: 'Main vocal', adlibs: 'Ad-libs', harmonies: 'Harmonies' };
  var TRACK_COLORS = { lead: '#fb923c', adlibs: '#2dd4bf', harmonies: '#a78bfa' };
  // v29: the + Add layer button adds a vocal lane. Names are song
  // parts (not "Layer 4"); colors cycle the palette below.
  var EXTRA_TRACK_NAMES = ['Doubles', 'Harmony', 'Ad-libs 2', 'Backing', 'Layer 5', 'Layer 6', 'Layer 7', 'Layer 8'];
  var EXTRA_TRACK_COLORS = ['#a78bfa', '#f472b6', '#60a5fa', '#4ade80', '#facc15', '#fb7185'];
  var MAX_TRACKS = 8; // 3 built-in + up to 5 added by the + button

  // v29: the ordered lane list for a session — the three built-in
  // vocal tracks plus any lanes the + button added. Old sessions
  // (saved before v29) have no extraTracks; they read as [].
  function trackKinds(session) {
    var kinds = TRACKS.slice();
    (session.extraTracks || []).forEach(function (t) { kinds.push(t.kind); });
    return kinds;
  }

  function trackName(session, kind) {
    if (TRACK_NAMES[kind]) return TRACK_NAMES[kind];
    var extra = (session.extraTracks || []).filter(function (t) { return t.kind === kind; })[0];
    return extra ? extra.name : kind;
  }

  function trackColor(session, kind) {
    if (TRACK_COLORS[kind]) return TRACK_COLORS[kind];
    var extra = (session.extraTracks || []).filter(function (t) { return t.kind === kind; })[0];
    return extra ? extra.color : '#a78bfa';
  }

  // v29: add a vocal lane. Returns the new kind, or null at the cap.
  // The kind is 'extra1', 'extra2', ...; the name comes from the
  // song-part suggestions in order; the color cycles the palette.
  function addExtraTrack(session) {
    if (!session.extraTracks) session.extraTracks = [];
    if (trackKinds(session).length >= MAX_TRACKS) return null;
    var n = session.extraTracks.length + 1;
    var kind = 'extra' + n;
    var name = EXTRA_TRACK_NAMES[session.extraTracks.length] || ('Layer ' + (3 + n));
    var color = EXTRA_TRACK_COLORS[(session.extraTracks.length) % EXTRA_TRACK_COLORS.length];
    session.extraTracks.push({ kind: kind, name: name, color: color });
    if (!session.tracks) session.tracks = {};
    session.tracks[kind] = { takes: [], activeTakeId: null, starredTakeId: null };
    return kind;
  }

  function readJSON(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      if (!raw) return fallback;
      return JSON.parse(raw);
    } catch (e) {
      return fallback;
    }
  }

  function writeJSON(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (e) {
      // Storage full or unavailable — the caller shows the error.
      throw e;
    }
  }

  function newId() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
    return 'id-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e9).toString(36);
  }

  function makeSession(name) {
    var tracks = {};
    TRACKS.forEach(function (kind) {
      // Step 6C (v13.3): starredTakeId is the take marked the best
      // on this track — the default source for every part of a
      // best-of take. One star per track; null means none yet.
      tracks[kind] = { takes: [], activeTakeId: null, starredTakeId: null };
    });
    return {
      id: newId(),
      name: name || 'New Song',
      // v16 (QUEUE #3) — HIS voice defaults. The v13.2 gate is MET:
      // the voice note landed (voice-reference.json, take-2) and
      // EC1/EC2/EC3 settled Natural + E minor (subtle beat hard in
      // both keys; E minor beat D minor in both; take-2 ladder in-key
      // E minor 69.2% vs D minor 60.7%). A new song opens on HIS
      // sound now — never the old Hard / D minor placeholder.
      // The key is settled from the start (keySource 'voice'), so a
      // beat import can never override his voice's key. Strength
      // stays 100; tone and macros are untouched (the reference tone
      // is mic-limited: mid 96.7%, air 0% — it must NOT set EQ).
      key: 'E minor',
      preset: 'natural', // Natural Tune — smooth, keeps his vibrato
      strength: 100, // pitch-correction strength 0-100 (100 = the full snap)
      speed: null, // tune speed 0-100; null = Auto (the preset's own retune time — v11's exact sound)
      // Step 4A (v13.4) — the live chain's One Knob macros, 0-100
      // each. Plain words on screen: Even (keeps loud and quiet
      // parts level), Bright (makes the voice shine), Space (how
      // much room you hear), Punch (makes words hit harder), Warm
      // (rounds the voice out). v50 (QUEUE #164, Denasse's order
      // "Work on the sound"): the defaults are wetter + more
      // levelled than the old all-50 middle — Voloco's sound is
      // a room you can hear, not a dry middle. A take stamps the
      // song's macros when it records, like the preset.
      macros: { even: 60, bright: 50, space: 65, punch: 50, warm: 60 },
      chainOn: true, // the full studio sound (not just the tune) — on by default, off on a slow (Bluetooth-like) route
      // v23 (QUEUE #58, Denasse's order 09:19 — "I want it to sound
      // good while I'm recording"): the full chain runs LIVE by
      // default now — what he hears while singing is the studio
      // sound, not the tune-only light version. lightLive false
      // from the start, so a new song never passes through the
      // light default. v50 (QUEUE #164): old songs no longer keep
      // a stored light flag either — the loadSessions backfill
      // migrates it to false, because the switch that could flip
      // it back is gone (v33 removed it).
      lightLive: false,
      // Step 4B (v13.5) — per-stage bypasses (true = that part of
      // the studio sound is off) + fine tone controls (0-100,
      // 50 = no change from the macros). A take stamps both when
      // it records, like the macros — so changing the song's sound
      // later never rewrites what a take sounds like. The room-
      // noise cut is off by default (bypass.nr true) — the v13.4
      // nrOn switch, now one entry in the bypass set.
      bypass: { nr: true, tonefix: false, lowcut: false, tune: false, even: false, deess: false, tone: false, echo: false, room: false },
      tone: { rumble: 50, presence: 50, air: 50 },
      keyManuallySet: true, // v16: his voice's key is settled from the start — a beat import never overrides it (QUEUE #3)
      // Step 6C (v13.3): the loop region in song seconds
      // { start, end, on } — null until he drags one on the top
      // bar. Recording with the loop on cycles the part and
      // saves one take per pass.
      loop: null,
      bpm: null,
      beatKey: null, // the key the beat detector heard (Step 9A)
      beatKeyConfidence: 0, // 0..1 — below 0.25 the app says it is not sure
      beatBpm: null, // the tempo the beat detector heard
      beatBpmAlt: null, // its half/double partner (68 <-> 136)
      beatGridOffset: null, // where the first real hit lands, seconds (Step 9A; the mixer uses it in Phase 4)
      keySource: 'voice', // v16: the key came from his measured voice (EC1/EC2/EC3) — 'beat' when from the beat, 'manual' when picked by hand
      beatFileName: null,
      beatSha256: null, // v13.8-light: SHA-256 of the beat file as imported — the take JSON carries it so the server render knows which beat a take belongs to
      beatOriginalName: null,
      beatDuration: null,
      tracks: tracks,
      // v54 (QUEUE #173 #14): the monotonic take counter, per track —
      // the next take number to hand out, never derived from the list
      // length (deleting a take must never reuse its number). Old
      // sessions load without it; app.js ensureTakeCounters backfills
      // it from the highest take on each track + 1.
      nextTakeNumbers: {},
      // v29 (mockup 12): lanes added by the + Add layer button —
      // [{ kind, name, color }]. Old sessions load without it.
      extraTracks: [],
      createdAt: new Date().toISOString()
    };
  }

  function loadSessions() {
    var sessions = readJSON(SESSIONS_KEY, null);
    if (!Array.isArray(sessions) || sessions.length === 0) {
      sessions = [makeSession('New Song')];
      writeJSON(SESSIONS_KEY, sessions);
    }
    return sessions;
  }

  function saveSessions(sessions) {
    writeJSON(SESSIONS_KEY, sessions);
  }

  function currentSessionId() {
    return localStorage.getItem(CURRENT_KEY);
  }

  function setCurrentSessionId(id) {
    try { localStorage.setItem(CURRENT_KEY, id); } catch (e) { /* ignore */ }
  }

  // --- Calibrations (keyed by user-typed label) ---

  function loadCalibrations() {
    var cals = readJSON(CALIBRATIONS_KEY, null);
    return cals && typeof cals === 'object' ? cals : {};
  }

  function saveCalibration(label, calibration) {
    var cals = loadCalibrations();
    cals[label] = calibration;
    writeJSON(CALIBRATIONS_KEY, cals);
  }

  function deleteCalibration(label) {
    var cals = loadCalibrations();
    delete cals[label];
    writeJSON(CALIBRATIONS_KEY, cals);
    if (activeCalibrationLabel() === label) setActiveCalibrationLabel(null);
  }

  function activeCalibrationLabel() {
    try { return localStorage.getItem(ACTIVE_CAL_KEY); } catch (e) { return null; }
  }

  function setActiveCalibrationLabel(label) {
    try {
      if (label) localStorage.setItem(ACTIVE_CAL_KEY, label);
      else localStorage.removeItem(ACTIVE_CAL_KEY);
    } catch (e) { /* ignore */ }
  }

  // v54 (QUEUE #173 #2): the monitor toggle, persisted. Read at boot
  // (app.js state.monitorOn), written on every toggle + every path
  // that turns the monitor off for him (AEC refusal, runaway guard,
  // failed start). A stored 'false' is the only off — any other value
  // (including a corrupt one) reads as on, the safe default.
  function monitorOn() {
    try {
      var v = localStorage.getItem(MONITOR_KEY);
      return v === null ? true : v === 'true';
    } catch (e) { return true; }
  }

  function setMonitorOn(on) {
    try { localStorage.setItem(MONITOR_KEY, on ? 'true' : 'false'); } catch (e) { /* ignore */ }
  }

  // --- Per-layer volume (v40, QUEUE #124) — tap + / − on the layer
  // itself, steps of 25, 0..150 percent, default 100. Stored in the
  // session (session.layerVolumes) so it survives a reload with the
  // layer. Old sessions have no map — they read as 100 everywhere.
  // 'beat' is a layer too (the beat lane has the same + / − control).

  function layerVolume(session, kind) {
    var map = (session && session.layerVolumes) || {};
    var v = Number(map[kind]);
    if (!isFinite(v)) return LAYER_VOLUME_DEFAULT;
    return Math.max(0, Math.min(150, Math.round(v)));
  }

  function setLayerVolume(session, kind, v) {
    var next = Math.max(0, Math.min(150, Math.round(Number(v) || 0)));
    if (!session.layerVolumes) session.layerVolumes = {};
    session.layerVolumes[kind] = next;
    return next;
  }

  // v49 (QUEUE #154): per-layer mute — the beat or a voice can be
  // silenced with one tap while playing, and the level is remembered
  // (session.layerMuted, kind -> true). Old sessions have no map —
  // they read as unmuted everywhere. Muting never touches the
  // stored level; the engine applies 0 while the flag is set, and
  // unmuting restores the stored level.
  function layerMuted(session, kind) {
    var map = (session && session.layerMuted) || {};
    return map[kind] === true;
  }

  function setLayerMuted(session, kind, muted) {
    if (!session.layerMuted) session.layerMuted = {};
    session.layerMuted[kind] = !!muted;
    return !!muted;
  }

  function layerVolumes(session) {
    var out = {};
    trackKinds(session || { extraTracks: [] }).forEach(function (k) {
      out[k] = layerVolume(session, k);
    });
    out.beat = layerVolume(session, 'beat');
    return out;
  }

  // --- Route-lab reports (Step 0, keyed by user-typed label) ---

  function loadLabReports() {
    var reports = readJSON(LAB_REPORTS_KEY, null);
    return reports && typeof reports === 'object' ? reports : {};
  }

  function saveLabReport(label, report) {
    var reports = loadLabReports();
    reports[label] = report;
    writeJSON(LAB_REPORTS_KEY, reports);
  }

  function deleteLabReport(label) {
    var reports = loadLabReports();
    delete reports[label];
    writeJSON(LAB_REPORTS_KEY, reports);
  }

  // --- Seen audio input devices (Step 0C) ---
  // Safari exposes no Bluetooth device identity, but after the mic
  // is granted, enumerateDevices gives each input a deviceId. A
  // deviceId never seen before is a new pair of headphones — the app
  // re-prompts for a measurement.

  function loadSeenDevices() {
    var list = readJSON(SEEN_DEVICES_KEY, null);
    return Array.isArray(list) ? list : [];
  }

  function markDeviceSeen(deviceId) {
    if (!deviceId) return;
    var list = loadSeenDevices();
    if (list.indexOf(deviceId) === -1) {
      list.push(deviceId);
      writeJSON(SEEN_DEVICES_KEY, list);
    }
  }

  function hasSeenDevice(deviceId) {
    if (!deviceId) return true; // an unidentified input is not "new"
    return loadSeenDevices().indexOf(deviceId) !== -1;
  }

  // --- One-time banners ---

  function bannerDismissed(name) {
    var dismissed = readJSON(BANNER_KEY, null);
    return !!(dismissed && dismissed[name]);
  }

  function dismissBanner(name) {
    var dismissed = readJSON(BANNER_KEY, null) || {};
    dismissed[name] = true;
    writeJSON(BANNER_KEY, dismissed);
  }

  return {
    TRACKS: TRACKS,
    TRACK_NAMES: TRACK_NAMES,
    TRACK_COLORS: TRACK_COLORS,
    MAX_TRACKS: MAX_TRACKS,
    trackKinds: trackKinds,
    trackName: trackName,
    trackColor: trackColor,
    addExtraTrack: addExtraTrack,
    newId: newId,
    makeSession: makeSession,
    loadSessions: loadSessions,
    saveSessions: saveSessions,
    currentSessionId: currentSessionId,
    setCurrentSessionId: setCurrentSessionId,
    loadCalibrations: loadCalibrations,
    saveCalibration: saveCalibration,
    deleteCalibration: deleteCalibration,
    activeCalibrationLabel: activeCalibrationLabel,
    setActiveCalibrationLabel: setActiveCalibrationLabel,
    monitorOn: monitorOn,
    setMonitorOn: setMonitorOn,
    layerVolume: layerVolume,
    setLayerVolume: setLayerVolume,
    layerVolumes: layerVolumes,
    layerMuted: layerMuted,
    setLayerMuted: setLayerMuted,
    loadLabReports: loadLabReports,
    saveLabReport: saveLabReport,
    deleteLabReport: deleteLabReport,
    loadSeenDevices: loadSeenDevices,
    markDeviceSeen: markDeviceSeen,
    hasSeenDevice: hasSeenDevice,
    bannerDismissed: bannerDismissed,
    dismissBanner: dismissBanner
  };
});
