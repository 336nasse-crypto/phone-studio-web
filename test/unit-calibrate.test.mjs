// Unit tests for calibrate.js — MATH.md §1: median delay across 5 clicks,
// bounds 5–600 ms, minimum 3 of 5 clicks heard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cal = require('../calibrate.js');

// Deterministic noise (LCG) so the suite is reproducible.
function noise(n, amp, seed = 12345) {
  const x = new Float32Array(n);
  let s = seed >>> 0;
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    x[i] = amp * ((s / 4294967296) * 2 - 1);
  }
  return x;
}

// A fake calibration recording: clicks scheduled at render times, heard back
// `delaysMs[k]` later (null = not heard), recording starts at firstSampleTime.
function recording(sr, delaysMs, { firstSampleTime = 10.0, noiseAmp = 0.002, gain = 0.5 } = {}) {
  const click = cal.makeClickSamples(sr);
  const scheduled = delaysMs.map((_, k) => firstSampleTime + cal.FIRST_CLICK_DELAY + k * cal.CLICK_SPACING);
  const len = Math.round((cal.FIRST_CLICK_DELAY + delaysMs.length * cal.CLICK_SPACING + 1) * sr);
  const x = noise(len, noiseAmp);
  delaysMs.forEach((d, k) => {
    if (d === null) return;
    const at = Math.round((scheduled[k] - firstSampleTime) * sr) + Math.round(d / 1000 * sr);
    for (let i = 0; i < click.length && at + i < len; i++) x[at + i] += gain * click[i];
  });
  return { samples: x, scheduled, firstSampleTime };
}

test('constants match MATH.md: 5 clicks, 5–600 ms, min 3 heard', () => {
  assert.equal(cal.CLICK_COUNT, 5);
  assert.equal(cal.MIN_PLAUSIBLE_DELAY, 0.005);
  assert.equal(cal.MAX_PLAUSIBLE_DELAY, 0.6);
  assert.equal(cal.MINIMUM_CLICKS_DETECTED, 3);
});

test('makeClickSamples: 12 ms burst, sharp onset, faded tail', () => {
  const c = cal.makeClickSamples(48000);
  assert.equal(c.length, 576);
  assert.equal(c[0], 0);
  assert.ok(Math.abs(c[6]) > 0.5, 'full amplitude within the first cycle');
  assert.ok(Math.abs(c[c.length - 1]) < 0.01, 'fades to ~0');
});

test('injected delays are measured within 1 ms at 48 kHz and 44.1 kHz', () => {
  for (const sr of [48000, 44100]) {
    for (const d of [12, 187, 234, 480]) {
      const rec = recording(sr, [d, d, d, d, d]);
      const r = cal.measureDelays(rec.samples, sr, rec.scheduled, rec.firstSampleTime);
      assert.equal(r.ok, true, sr + '/' + d + ': ' + r.error);
      assert.equal(r.detected, 5);
      assert.ok(Math.abs(r.medianMs - d) < 1, sr + '/' + d + ' -> ' + r.medianMs);
      assert.equal(r.delaySeconds, r.medianSamples / sr);
    }
  }
});

test('the median rejects outlier clicks', () => {
  const rec = recording(48000, [150, 152, 400, 151, 20]);
  const r = cal.measureDelays(rec.samples, 48000, rec.scheduled, rec.firstSampleTime);
  assert.equal(r.ok, true);
  assert.ok(Math.abs(r.medianMs - 151) < 1, String(r.medianMs));
  assert.equal(r.delaysMs.length, 5);
});

test('3 of 5 heard is enough; 2 of 5 fails with a plain-words error', () => {
  const three = recording(48000, [200, null, 200, null, 200]);
  const r3 = cal.measureDelays(three.samples, 48000, three.scheduled, three.firstSampleTime);
  assert.equal(r3.ok, true);
  assert.equal(r3.detected, 3);
  const two = recording(48000, [200, null, null, null, 200]);
  const r2 = cal.measureDelays(two.samples, 48000, two.scheduled, two.firstSampleTime);
  assert.equal(r2.ok, false);
  assert.equal(r2.detected, 2);
  assert.match(r2.error, /only hear 2 of 5/);
});

test('below 5 ms is rejected as implausible', () => {
  const rec = recording(48000, [2, 2, 2, 2, 2]);
  const r = cal.measureDelays(rec.samples, 48000, rec.scheduled, rec.firstSampleTime);
  assert.equal(r.ok, false);
  assert.match(r.error, /outside the believable range/);
  assert.ok(r.medianMs <= 3);
});

test('just above 5 ms is accepted', () => {
  const rec = recording(48000, [6, 6, 6, 6, 6]);
  const r = cal.measureDelays(rec.samples, 48000, rec.scheduled, rec.firstSampleTime);
  assert.equal(r.ok, true, r.error);
});

test('silence and empty input fail cleanly', () => {
  const sched = [10.5, 11.1, 11.7, 12.3, 12.9];
  const silent = cal.measureDelays(new Float32Array(48000 * 4), 48000, sched, 10);
  assert.equal(silent.ok, false);
  assert.equal(silent.detected, 0);
  const empty = cal.measureDelays(new Float32Array(0), 48000, sched, 10);
  assert.equal(empty.ok, false);
  assert.match(empty.error, /heard nothing/);
});

test('clicks scheduled before the first recorded sample are skipped, not mis-timed', () => {
  const rec = recording(48000, [150, 150, 150, 150, 150]);
  const sched = [rec.firstSampleTime - 1, ...rec.scheduled];
  const r = cal.measureDelays(rec.samples, 48000, sched, rec.firstSampleTime);
  assert.equal(r.ok, true);
  assert.equal(r.detected, 5);
});

test('findOnset: below -40 dBFS is not a click; NaN samples are ignored', () => {
  const x = noise(48000, 0.005);
  assert.equal(cal.findOnset(x, 0, x.length, 48000), null);
  const y = new Float32Array(4800);
  y[100] = NaN;
  y.set(cal.makeClickSamples(48000), 1000);
  assert.equal(cal.findOnset(y, 0, y.length, 48000), 1001); // sample 0 of the burst is sin(0) = 0
  assert.equal(cal.findOnset(y, 10, 10, 48000), null);
});
