// Unit tests for retune.js (pitch math, smoothing, analyze/render on sines,
// Butterworth low-pass) and voice-ref.js (loader contract with a fake fetch).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const retune = require('../retune.js');
const tune = require('../tune-worklet.js');
const SR = 48000;

function sine(freq, secs, amp = 0.3, sr = SR) {
  const x = new Float32Array(Math.round(secs * sr));
  for (let i = 0; i < x.length; i++) x[i] = amp * Math.sin(2 * Math.PI * freq * i / sr);
  return x;
}

// Frequency from rising zero crossings over [from, to) seconds.
function zcFreq(x, from, to, sr = SR) {
  const a = Math.round(from * sr), b = Math.round(to * sr);
  let first = -1, last = -1, n = 0;
  for (let i = a + 1; i < b; i++) {
    if (x[i - 1] < 0 && x[i] >= 0) {
      const t = i - 1 + x[i - 1] / (x[i - 1] - x[i]);
      if (first < 0) first = t; else n++;
      last = t;
    }
  }
  return n > 0 ? n / ((last - first) / sr) : null;
}

const cents = (a, b) => 1200 * Math.log2(a / b);

test('cents/semitone conversion: midiForHz/hzForMidi are inverses, 100 cents per semitone', () => {
  assert.equal(tune.midiForHz(440), 69);
  assert.ok(Math.abs(tune.midiForHz(261.6255653) - 60) < 1e-6);
  for (const m of [36, 57.25, 69, 84.5]) assert.ok(Math.abs(tune.midiForHz(tune.hzForMidi(m)) - m) < 1e-9);
  assert.ok(Math.abs(tune.midiForHz(440 * Math.pow(2, 50 / 1200)) - 69.5) < 1e-9);
});

test('snapping to scale: nearest in-key note for A minor / D minor / chromatic', () => {
  const am = tune.scaleMaskForKey('A minor');
  assert.equal(tune.nearestInScaleNote(tune.midiForHz(228), am), 57); // between A3 and Bb3 -> A3
  assert.equal(tune.nearestInScaleNote(58.6, am), 59); // Bb not in A minor -> B
  assert.equal(tune.nearestInScaleNote(60.2, am), 60);
  const dm = tune.scaleMaskForKey('D minor');
  assert.equal(tune.isInScale(58, dm), true); // Bb is in D minor
  assert.equal(tune.isInScale(61, dm), false); // C# is not (natural minor)
  assert.equal(tune.nearestInScaleNote(61.4, tune.scaleMaskForKey('C chromatic')), 61);
  assert.equal(tune.scaleMaskForKey('nonsense'), dm, 'unparseable key falls back to D minor');
});

test('noteName: MIDI to scientific pitch name', () => {
  assert.equal(retune.noteName(69), 'A4');
  assert.equal(retune.noteName(60), 'C4');
  assert.equal(retune.noteName(57.4), 'A3');
  assert.equal(retune.noteName(57.6), 'Bb3');
  assert.equal(retune.noteName(21), 'A0');
  assert.equal(retune.noteName(0), 'C-1');
});

test('smoothTrack: kills a one-hop glitch, fills short gaps, keeps long pauses', () => {
  assert.deepEqual(retune.smoothTrack([100, 100, 500, 100, 100]), [100, 100, 100, 100, 100]);
  const filled = retune.smoothTrack([100, null, null, 200]);
  assert.deepEqual(filled.map((v) => Math.round(v)), [100, 133, 167, 200]);
  assert.deepEqual(retune.smoothTrack([null, 100, 100]), [null, 100, 100]);
  const longGap = [100, ...new Array(25).fill(null), 100];
  assert.equal(retune.smoothTrack(longGap)[10], null);
  assert.deepEqual(retune.smoothTrack([]), []);
});

test('analyze: a 220 Hz sine sings around A3, fully in A minor', () => {
  const a = retune.analyze(sine(220, 1.5), SR, 'A minor');
  assert.ok(Math.abs(cents(a.medianF0, 220)) < 5, String(a.medianF0));
  assert.equal(a.dominantNote, 'A3');
  assert.equal(a.inKeyFraction, 1);
  assert.ok(a.voicedFraction > 0.9);
  assert.ok(Math.abs(a.totalSeconds - 1.5) < 1e-9);
});

test('analyze: a Bb3 sine is out of A minor; silence is unvoiced', () => {
  const b = retune.analyze(sine(233.08, 1.5), SR, 'A minor');
  assert.equal(b.dominantNote, 'Bb3');
  assert.equal(b.inKeyFraction, 0);
  const s = retune.analyze(new Float32Array(SR), SR, 'A minor');
  assert.equal(s.medianF0, null);
  assert.equal(s.voicedFraction, 0);
  const e = retune.analyze(new Float32Array(0), SR, 'A minor');
  assert.deepEqual(e.pitchTrack, []);
});

test('render (hard, 100%): a 228 Hz sine in A minor comes out at A3 = 220 Hz', () => {
  const x = sine(228, 1.5);
  const track = retune.analyze(x, SR, 'A minor').pitchTrack;
  const y = retune.render(x, SR, { key: 'A minor', preset: 'hard', strength: 100 }, track);
  assert.equal(y.length, x.length);
  const out = zcFreq(y, 0.5, 1.3);
  assert.ok(Math.abs(cents(out, 220)) < 15, `out ${out} Hz`);
  assert.ok(Math.abs(cents(zcFreq(x, 0.5, 1.3), 228)) < 1, 'input untouched');
});

test('lowpassButterworth: -3 dB at cutoff for any order, passband ~1, stopband falls', () => {
  const peak = (fc, order, f) => {
    const s = sine(f, 0.5, 1);
    retune.lowpassButterworth(s, SR, fc, order);
    // Amplitude from RMS (a sample peak under-reads when f divides SR).
    let e = 0, n = 0;
    for (let i = Math.round(0.3 * SR); i < s.length; i++) { e += s[i] * s[i]; n++; }
    return Math.sqrt(2 * e / n);
  };
  for (const order of [2, 4, 10]) assert.ok(Math.abs(peak(8000, order, 8000) - Math.SQRT1_2) < 0.01, 'order ' + order);
  assert.ok(peak(8000, 10, 4000) > 0.99);
  assert.ok(peak(8000, 10, 12000) < 0.01);
  // The figures the source comment quotes for 8.5 kHz, Q = 0.707.
  assert.ok(Math.abs(peak(8500, 2, 3000) - 0.995) < 0.01);
  assert.ok(Math.abs(peak(8500, 2, 8000) - 0.757) < 0.01);
  const x = new Float32Array([1, 2, 3]);
  assert.equal(retune.lowpassButterworth(x, SR, 30000, 4), x, 'cutoff above Nyquist is a no-op');
  assert.deepEqual(Array.from(x), [1, 2, 3]);
});

// ---- voice-ref.js -------------------------------------------------------------

function freshVoiceRef() {
  delete require.cache[require.resolve('../voice-ref.js')];
  return require('../voice-ref.js');
}

async function withFetch(fake, fn) {
  const saved = globalThis.fetch;
  globalThis.fetch = fake;
  try { return await fn(); } finally { globalThis.fetch = saved; }
}

const okResponse = (body) => ({ ok: true, json: () => Promise.resolve(body) });

test('voice-ref: the shipped voice-reference.json passes the loader and is cached', async () => {
  const json = JSON.parse(readFileSync(new URL('../voice-reference.json', import.meta.url), 'utf8'));
  const vr = freshVoiceRef();
  assert.equal(vr.get(), null);
  const ref = await withFetch(async (url) => { assert.equal(url, 'voice-reference.json'); return okResponse(json); }, () => vr.load());
  assert.equal(ref.pitch.medianHz, 219.4);
  assert.equal(vr.get(), ref);
  assert.equal(vr.isLoaded(), true);
});

test('voice-ref: missing file, bad JSON, wrong schema, network error and no fetch all resolve null', async () => {
  const cases = [
    async () => ({ ok: false, json: () => Promise.resolve({}) }),
    async () => ({ ok: true, json: () => Promise.reject(new SyntaxError('bad')) }),
    async () => okResponse({ schemaVersion: 2, pitch: { medianHz: 200 } }),
    async () => okResponse({ schemaVersion: 1, pitch: {} }),
    async () => okResponse(null),
    async () => { throw new TypeError('offline'); },
    undefined
  ];
  for (const fake of cases) {
    const vr = freshVoiceRef();
    const ref = await withFetch(fake, () => vr.load('x.json'));
    assert.equal(ref, null);
    assert.equal(vr.get(), null);
    // isLoaded() means "a load attempt has finished", not "succeeded".
    assert.equal(vr.isLoaded(), true);
  }
});

test('voice-ref: isLoaded() is false before any load attempt finishes', () => {
  const vr = freshVoiceRef();
  assert.equal(vr.isLoaded(), false);
});
