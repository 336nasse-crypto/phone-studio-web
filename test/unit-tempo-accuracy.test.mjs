// Accuracy tests for tempo-detect.js: the PRIMARY bpm must be the true
// tempo (not its half/double) for click trains and for a drum-kit-like
// synthetic beat, at 44.1 kHz and 48 kHz, across 70-180 BPM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tempo = require('../tempo-detect.js');

const RATES = [44100, 48000];
const BPMS = [70, 75, 80, 85, 90, 95, 100, 105, 110, 115, 120, 125, 128, 130,
  135, 140, 145, 150, 155, 160, 165, 170, 175, 180];

// Deterministic PRNG (mulberry32) so failures are reproducible.
function rng(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clickTrain(bpm, sr, secs, firstAt = 0.25) {
  const x = new Float32Array(Math.round(secs * sr));
  const period = 60 / bpm;
  const len = Math.round(0.02 * sr);
  for (let k = 0; ; k++) {
    const t = firstAt + k * period;
    if (t >= secs) break;
    const s = Math.round(t * sr);
    for (let j = 0; j < len && s + j < x.length; j++) {
      x[s + j] += 0.5 * Math.sin(2 * Math.PI * 1000 * j / sr) * Math.exp(-j / (0.004 * sr));
    }
  }
  return x;
}

// Kick on 1 and 3, snare on 2 and 4, closed hats on every 8th, a
// little background noise. Amplitudes are rough drum-kit proportions.
function drumBeat(bpm, sr, secs, seed = 1, firstAt = 0.1) {
  const rand = rng(seed + bpm * 7 + sr);
  const x = new Float32Array(Math.round(secs * sr));
  const beat = 60 / bpm;
  const kickLen = Math.round(0.25 * sr);
  const snareLen = Math.round(0.18 * sr);
  const hatLen = Math.round(0.05 * sr);
  function kick(s) {
    let ph = 0;
    for (let j = 0; j < kickLen && s + j < x.length; j++) {
      const t = j / sr;
      const f = 50 + 70 * Math.exp(-t / 0.03);
      ph += 2 * Math.PI * f / sr;
      x[s + j] += 0.8 * Math.sin(ph) * Math.exp(-t / 0.08);
    }
  }
  function snare(s) {
    for (let j = 0; j < snareLen && s + j < x.length; j++) {
      const t = j / sr;
      const env = Math.exp(-t / 0.05);
      x[s + j] += env * (0.35 * (rand() * 2 - 1) + 0.25 * Math.sin(2 * Math.PI * 190 * t));
    }
  }
  function hat(s) {
    let prev = 0;
    for (let j = 0; j < hatLen && s + j < x.length; j++) {
      const n = rand() * 2 - 1;
      x[s + j] += 0.12 * (n - prev) * Math.exp(-(j / sr) / 0.012); // crude high-pass
      prev = n;
    }
  }
  for (let b = 0; ; b++) {
    const t = firstAt + b * beat;
    if (t >= secs) break;
    const s = Math.round(t * sr);
    if (b % 2 === 0) kick(s); else snare(s);
    hat(s);
    const s8 = Math.round((t + beat / 2) * sr);
    if (s8 < x.length) hat(s8);
  }
  for (let i = 0; i < x.length; i++) x[i] += 0.01 * (rand() * 2 - 1);
  return x;
}

function sweep(make, label) {
  const misses = [];
  for (const sr of RATES) {
    for (const bpm of BPMS) {
      const r = tempo.detectTempo(make(bpm, sr), sr);
      if (!(Math.abs(r.bpm - bpm) <= 1)) misses.push(`${sr} Hz ${bpm} -> ${r.bpm} (alt ${r.bpmAlt}, conf ${r.confidence.toFixed(2)})`);
      // The alternative must still be the exact half/double partner.
      const ratio = r.bpmAlt / r.bpm;
      assert.ok(Math.abs(ratio - 2) < 0.01 || Math.abs(ratio - 0.5) < 0.01, `${label} ${sr} ${bpm}: alt ${r.bpmAlt} vs ${r.bpm}`);
    }
  }
  assert.deepEqual(misses, [], `${label}: primary bpm off by more than 1 BPM`);
}

test('tempo accuracy: click trains, primary bpm = true tempo +-1 (70-180 BPM, 44.1 + 48 kHz)', () => {
  sweep((bpm, sr) => clickTrain(bpm, sr, 20), 'click');
});

test('tempo accuracy: kick/snare/hat beat, primary bpm = true tempo +-1 (70-180 BPM, 44.1 + 48 kHz)', () => {
  sweep((bpm, sr) => drumBeat(bpm, sr, 20), 'drums');
});

test('tempo accuracy: a steady click train gets confidence >= 0.8', () => {
  const low = [];
  for (const sr of RATES) {
    for (const bpm of [60, 90, 120, 150]) {
      const r = tempo.detectTempo(clickTrain(bpm, sr, 20), sr);
      if (!(r.confidence >= 0.8)) low.push(`${sr} Hz ${bpm} BPM conf ${r.confidence.toFixed(3)}`);
    }
  }
  assert.deepEqual(low, []);
});

test('tempo accuracy: random clicks (no steady pulse) score lower confidence than a steady train', () => {
  const sr = 48000;
  const rand = rng(99);
  const x = new Float32Array(20 * sr);
  const len = Math.round(0.02 * sr);
  for (let k = 0; k < 40; k++) {
    const s = Math.floor(rand() * (x.length - len));
    for (let j = 0; j < len; j++) x[s + j] += 0.5 * Math.sin(2 * Math.PI * 1000 * j / sr) * Math.exp(-j / (0.004 * sr));
  }
  const r = tempo.detectTempo(x, sr);
  const steady = tempo.detectTempo(clickTrain(120, sr, 20), sr);
  assert.ok(r.confidence < steady.confidence - 0.2, `random ${r.confidence} vs steady ${steady.confidence}`);
});
