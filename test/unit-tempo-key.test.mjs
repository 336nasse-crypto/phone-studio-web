// Unit tests for tempo-detect.js and key-detect.js on synthetic signals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tempo = require('../tempo-detect.js');
const keyd = require('../key-detect.js');

function clickTrain(bpm, sr, secs, firstAt = 0.25) {
  const x = new Float32Array(Math.round(secs * sr));
  const period = 60 / bpm;
  const len = Math.round(0.02 * sr);
  for (let t = firstAt; t < secs; t += period) {
    const s = Math.round(t * sr);
    for (let j = 0; j < len && s + j < x.length; j++) {
      x[s + j] += 0.5 * Math.sin(2 * Math.PI * 1000 * j / sr) * Math.exp(-j / (0.004 * sr));
    }
  }
  return x;
}

const BPMS = [60, 70, 85, 90, 100, 120, 128, 140, 150, 170, 175];

test('tempo: true BPM is always one of {bpm, bpmAlt} within 2 BPM (48 kHz and 44.1 kHz)', () => {
  for (const sr of [48000, 44100]) {
    for (const bpm of BPMS) {
      const r = tempo.detectTempo(clickTrain(bpm, sr, 20), sr);
      const hit = Math.abs(r.bpm - bpm) <= 2 || Math.abs(r.bpmAlt - bpm) <= 2;
      assert.ok(hit, `${sr} Hz ${bpm} BPM -> ${r.bpm} / ${r.bpmAlt}`);
      assert.ok(r.confidence > 0 && r.confidence <= 1);
      assert.ok(Math.abs(r.periodSeconds - 60 / r.bpm) < 0.01);
    }
  }
});

test('tempo: the pair is an exact half/double on the other side of 100 BPM', () => {
  for (const bpm of BPMS) {
    const r = tempo.detectTempo(clickTrain(bpm, 48000, 20), 48000);
    if (r.bpm < 100) assert.ok(Math.abs(r.bpmAlt - r.bpm * 2) < 0.11, `${r.bpm}/${r.bpmAlt}`);
    else assert.ok(Math.abs(r.bpmAlt - r.bpm / 2) < 0.11, `${r.bpm}/${r.bpmAlt}`);
  }
});

test('tempo: primary is the true tempo (no octave error) where the period is near a whole number of hops', () => {
  // 48 kHz, hop 512: 120 BPM (46.9 hops), 128 BPM (43.9), 85 BPM (66.2).
  for (const bpm of [85, 120, 128]) {
    const r = tempo.detectTempo(clickTrain(bpm, 48000, 20), 48000);
    assert.ok(Math.abs(r.bpm - bpm) <= 1, `${bpm} -> ${r.bpm}`);
  }
});

test('tempo: grid start offset is the first hit', () => {
  const r = tempo.detectTempo(clickTrain(120, 48000, 10, 0.75), 48000);
  assert.ok(Math.abs(r.gridStartOffsetSeconds - 0.75) <= 0.012, String(r.gridStartOffsetSeconds));
});

test('tempo: empty, short and silent inputs return nulls with a reason', () => {
  assert.equal(tempo.detectTempo(null, 48000).reason, 'no-audio');
  assert.equal(tempo.detectTempo(new Float32Array(10), 0).reason, 'no-audio');
  assert.equal(tempo.detectTempo(new Float32Array(48000), 48000).reason, 'too-short');
  const s = tempo.detectTempo(new Float32Array(48000 * 5), 48000);
  assert.equal(s.reason, 'silent');
  assert.equal(s.bpm, null);
});

// ---- key detection ------------------------------------------------------------

const hz = (m) => 440 * Math.pow(2, (m - 69) / 12);

function progression(chords, sr, secsPer, cents = 0) {
  const x = new Float32Array(Math.round(chords.length * secsPer * sr));
  chords.forEach((ch, ci) => {
    const s0 = Math.round(ci * secsPer * sr);
    const s1 = Math.round((ci + 1) * secsPer * sr);
    for (const m of ch) {
      const f = hz(m) * Math.pow(2, cents / 1200);
      for (let i = s0; i < s1; i++) x[i] += 0.2 * Math.sin(2 * Math.PI * f * i / sr);
    }
  });
  return x;
}

// I-IV-V-I in major, i-iv-V-i in minor, with a bass note.
const KEYS = {
  'C major': [[48, 60, 64, 67], [53, 60, 65, 69], [55, 59, 62, 67], [48, 60, 64, 67]],
  'F# major': [[42, 54, 58, 61], [47, 54, 59, 63], [49, 53, 56, 61], [42, 54, 58, 61]],
  'A minor': [[45, 57, 60, 64], [50, 57, 62, 65], [52, 56, 59, 64], [45, 57, 60, 64]],
  'E minor': [[40, 52, 55, 59], [45, 52, 57, 60], [47, 54, 59, 63], [40, 52, 55, 59]]
};

test('key: in-tune progressions are detected at 48 kHz and 44.1 kHz', () => {
  for (const sr of [48000, 44100]) {
    for (const [name, chords] of Object.entries(KEYS)) {
      const r = keyd.detectKey(progression(chords, sr, 2), sr);
      assert.equal(r.key, name, `${sr}: ${name} -> ${r.key}`);
      assert.ok(r.confidence > 0.3, `${name} confidence ${r.confidence}`);
      assert.equal(r.top2[0].key, name);
    }
  }
});

test('key: a few cents off A440 (real-world tuning) does not change the key', () => {
  for (const cents of [-15, 7, 20]) {
    for (const [name, chords] of Object.entries(KEYS)) {
      const r = keyd.detectKey(progression(chords, 48000, 2, cents), 48000);
      assert.equal(r.key, name, `${name} at ${cents} cents -> ${r.key}`);
    }
  }
});

test('key: plain triads land on their own key', () => {
  assert.equal(keyd.detectKey(progression([[60, 64, 67]], 48000, 4), 48000).key, 'C major');
  assert.equal(keyd.detectKey(progression([[57, 60, 64]], 48000, 4), 48000).key, 'A minor');
});

test('key: relative major/minor', () => {
  assert.equal(keyd.relativeKey('C', 'major'), 'A minor');
  assert.equal(keyd.relativeKey('A', 'minor'), 'C major');
  assert.equal(keyd.relativeKey('E', 'minor'), 'G major');
  assert.equal(keyd.relativeKey('F#', 'major'), 'Eb minor');
  assert.equal(keyd.relativeKey('H', 'major'), null);
  const r = keyd.detectKey(progression(KEYS['A minor'], 48000, 2), 48000);
  assert.equal(r.relative, 'C major');
});

test('key: empty, short and silent inputs return a null key with a reason', () => {
  assert.equal(keyd.detectKey(null, 48000).reason, 'no-audio');
  assert.equal(keyd.detectKey(new Float32Array(100), 48000).reason, 'too-short');
  const s = keyd.detectKey(new Float32Array(48000 * 2), 48000);
  assert.equal(s.reason, 'silent');
  assert.equal(s.key, null);
});
