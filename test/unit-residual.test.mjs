// Unit tests for residual.js — README/MATH.md §5 rules:
// median offset, MAD <= 40 ms, apply only a late residual in (15 ms, 300 ms),
// never correct an early vocal, minimum 3 matched onsets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const residual = require('../residual.js');
const { judgeOffsets, matchOffsets, verify, detectOnsets } = residual;
const SR = 48000;

const ms = (x) => x / 1000;

test('constants match MATH.md §5', () => {
  assert.equal(residual.APPLY_THRESHOLD, 0.015);
  assert.equal(residual.MAX_PLAUSIBLE_RESIDUAL, 0.3);
  assert.equal(residual.MAX_MAD, 0.04);
  assert.equal(residual.MINIMUM_ONSETS, 3);
  assert.equal(residual.WINDOW_SECONDS, 30);
});

test('late residual inside (15, 300) ms is applied as the median offset', () => {
  const r = judgeOffsets([ms(118), ms(120), ms(122), ms(119), ms(121)], SR);
  assert.equal(r.verdict, 'applied');
  assert.equal(r.residualSeconds, ms(120));
  assert.equal(r.trimSamples, Math.round(0.12 * SR));
  assert.equal(r.onsetCount, 5);
});

test('exactly 15 ms is NOT applied (open interval) — within tolerance', () => {
  const r = judgeOffsets([0.015, 0.015, 0.015], SR);
  assert.equal(r.verdict, 'within-tolerance');
  assert.equal(r.trimSamples, 0);
  assert.equal(judgeOffsets([0.0151, 0.0151, 0.0151], SR).verdict, 'applied');
});

test('exactly 300 ms is NOT applied — rejected as implausible; just under is applied', () => {
  const r = judgeOffsets([0.3, 0.3, 0.3], SR);
  assert.equal(r.verdict, 'rejected-implausible');
  assert.equal(r.trimSamples, 0);
  assert.equal(r.residualSeconds, 0.3);
  const ok = judgeOffsets([0.299, 0.299, 0.299], SR);
  assert.equal(ok.verdict, 'applied');
  assert.equal(ok.trimSamples, Math.round(0.299 * SR));
});

test('an early vocal is recorded, never corrected', () => {
  for (const off of [-0.016, -0.05, -0.2]) {
    const r = judgeOffsets([off, off, off], SR);
    assert.equal(r.verdict, 'early-not-corrected');
    assert.equal(r.trimSamples, 0);
    assert.equal(r.residualSeconds, off);
  }
  // Early but within 15 ms: within tolerance, still no trim.
  const small = judgeOffsets([-0.015, -0.01, -0.012], SR);
  assert.equal(small.verdict, 'within-tolerance');
  assert.equal(small.trimSamples, 0);
});

test('MAD gate: exactly 40 ms passes, just over refuses', () => {
  // median 0, deviations exactly [0, 0.04, 0.04] -> MAD 0.04 (allowed).
  const pass = judgeOffsets([-0.04, 0, 0.04], SR);
  assert.equal(pass.verdict, 'within-tolerance');
  const passLate = judgeOffsets([0.06, 0.1, 0.139], SR);
  assert.equal(passLate.verdict, 'applied');
  assert.equal(judgeOffsets([-0.0401, 0, 0.0401], SR).verdict, 'unverified-onsets-disagree');
  const fail = judgeOffsets([0.05, 0.1, 0.15], SR);
  assert.equal(fail.verdict, 'unverified-onsets-disagree');
  assert.equal(fail.trimSamples, 0);
  assert.equal(fail.residualSeconds, 0.1);
});

test('median is robust to an outlier', () => {
  const r = judgeOffsets([0.05, 0.05, 0.05, 0.05, 0.24], SR);
  assert.equal(r.verdict, 'applied');
  assert.equal(r.residualSeconds, 0.05);
});

test('fewer than 3 offsets (incl. empty) is unverified', () => {
  for (const offs of [[], [0.1], [0.1, 0.1]]) {
    const r = judgeOffsets(offs, SR);
    assert.equal(r.verdict, 'unverified-too-few-onsets');
    assert.equal(r.trimSamples, 0);
    assert.equal(r.residualSeconds, null);
    assert.equal(r.onsetCount, offs.length);
  }
});

test('matchOffsets pairs each vocal onset with its nearest beat, drops > 250 ms and NaN', () => {
  const beats = [0, 0.5, 1, 1.5, 2];
  const offs = matchOffsets([0.1, 0.62, NaN, 1.45, 3.0], beats);
  assert.equal(offs.length, 3);
  assert.ok(Math.abs(offs[0] - 0.1) < 1e-12);
  assert.ok(Math.abs(offs[1] - 0.12) < 1e-12);
  assert.ok(Math.abs(offs[2] + 0.05) < 1e-12);
  assert.deepEqual(matchOffsets([0.1, 0.2], []), []);
  assert.deepEqual(matchOffsets([], beats), []);
  // exactly 250 ms is still a match
  assert.deepEqual(matchOffsets([0.25], [0]), [0.25]);
});

// ---- end to end through verify() with synthetic beat + vocal ----------------

function burst(x, atSec, durSec, freq, amp) {
  const s = Math.round(atSec * SR);
  const n = Math.round(durSec * SR);
  for (let i = 0; i < n && s + i < x.length; i++) x[s + i] += amp * Math.sin(2 * Math.PI * freq * i / SR);
}

function scene({ residualSec, leadInSec = 1.0, hits = 8, spacing = 1.0 }) {
  const beat = new Float32Array(Math.round((hits * spacing + 1) * SR));
  const vocal = new Float32Array(Math.round((leadInSec + hits * spacing + 1) * SR));
  for (let k = 0; k < hits; k++) {
    const t = 0.2 + k * spacing;
    burst(beat, t, 0.05, 80, 0.9);
    burst(vocal, leadInSec + t + residualSec, 0.4, 220, 0.5);
  }
  return { beat, vocal, base: Math.round(leadInSec * SR) };
}

test('verify(): 120 ms late vocal is trimmed by ~120 ms', () => {
  const { beat, vocal, base } = scene({ residualSec: 0.12 });
  const r = verify(vocal, beat, base, SR);
  assert.equal(r.verdict, 'applied');
  assert.ok(Math.abs(r.residualSeconds - 0.12) <= 0.011, String(r.residualSeconds));
  assert.equal(r.trimSamples, Math.round(r.residualSeconds * SR));
});

test('verify(): on-time vocal is within tolerance; early vocal is not corrected', () => {
  const onTime = scene({ residualSec: 0 });
  assert.equal(verify(onTime.vocal, onTime.beat, onTime.base, SR).verdict, 'within-tolerance');
  const early = scene({ residualSec: -0.08 });
  const r = verify(early.vocal, early.beat, early.base, SR);
  assert.equal(r.verdict, 'early-not-corrected');
  assert.equal(r.trimSamples, 0);
});

test('verify(): empty / silent inputs never trim', () => {
  const { beat, vocal, base } = scene({ residualSec: 0.1 });
  assert.equal(verify(new Float32Array(0), beat, base, SR).verdict, 'unverified-too-few-onsets');
  assert.equal(verify(vocal, new Float32Array(0), base, SR).verdict, 'unverified-too-few-onsets');
  const silent = verify(new Float32Array(SR * 5), beat, 0, SR);
  assert.equal(silent.verdict, 'unverified-too-few-onsets');
  assert.equal(silent.trimSamples, 0);
});

test('detectOnsets: NaN samples are treated as quiet, not as onsets', () => {
  const x = new Float32Array(SR * 2);
  burst(x, 0.5, 0.1, 440, 0.5);
  for (let i = Math.round(1.2 * SR); i < Math.round(1.3 * SR); i++) x[i] = NaN;
  const on = detectOnsets(x, SR, -25, 0.25);
  assert.equal(on.length, 1);
  assert.ok(Math.abs(on[0] - 0.5) <= 0.01);
  assert.deepEqual(detectOnsets(new Float32Array(SR), SR, -25, 0.25), []);
});
