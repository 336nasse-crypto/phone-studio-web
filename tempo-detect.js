/* tempo-detect.js — how fast is this beat? (Step 9A)
 *
 * Listens to the imported beat and guesses its tempo, so the tune
 * and (later) the grid know where the downbeats fall.
 *
 * Method (no ML model, no network, no extra library):
 *   1. Loudness envelope: RMS loudness in short slices (~11 ms).
 *   2. Onsets: where the loudness JUMPS up (a kick, a snare, a
 *      hat) — the rising edges only.
 *   3. Autocorrelation: slide the (lightly smoothed) onset pattern
 *      against itself and see which shift lines the hits back up.
 *      Peaks are refined to a fraction of a slice (parabolic
 *      interpolation), weighted by a mild prior toward 80-160 BPM,
 *      and then checked against 1/2 and 1/3 of the shift: if that
 *      shorter shift lines up at least half as well, it is the real
 *      beat and the first pick was a half/third-tempo multiple.
 *      Primary pick from 60-200 BPM.
 *   4. The answer comes as a PAIR: the detected tempo and its
 *      half/double partner nearest 120 BPM (68 <-> 136), because
 *      a beat at 68 and a beat at 136 have the same pulse — the
 *      app shows both and lets Denasse pick.
 *   5. Grid Start Offset: where the first real hit lands, in
 *      seconds — the downbeat the grid starts from. (The mixer in
 *      Phase 4 lines the vocals up to it; v12 only stores it and
 *      lets him nudge it.)
 *
 * Returns { bpm, bpmAlt, confidence, periodSeconds,
 * gridStartOffsetSeconds } or nulls when there is nothing to hear.
 * Confidence is the autocorrelation peak (0..1): a steady click
 * train lands ~0.9, a loose or rubato beat lands low, and the app
 * says so instead of guessing.
 *
 * Pure function of (samples, sampleRate) — no DOM, no storage.
 * Loads in the browser as window.PS.tempodetect; in Node as a module.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.PS = root.PS || {};
    root.PS.tempodetect = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var HOP = 512; // envelope slice, ~11 ms at 48 kHz
  var MIN_BPM = 40;
  var MAX_BPM = 240;
  var SEARCH_MIN_BPM = 60; // primary search: the tempo is usually here
  var SEARCH_MAX_BPM = 200;
  var PRIOR_CENTER_BPM = 113; // log-middle of 80..160 BPM
  var FUNDAMENTAL_RATIO = 0.5; // a 1/2 or 1/3 lag this strong is the real beat
  var MAX_SECONDS = 60; // analyse at most the first 60 s
  var MIN_SECONDS = 2; // shorter than this, no tempo can be heard

  function empty(reason) {
    return {
      bpm: null, bpmAlt: null, confidence: 0,
      periodSeconds: null, gridStartOffsetSeconds: null,
      reason: reason || null
    };
  }

  /* RMS loudness per hop. */
  function envelope(mono) {
    var frames = Math.floor(mono.length / HOP);
    var env = new Float32Array(frames);
    for (var f = 0; f < frames; f++) {
      var sum = 0;
      var base = f * HOP;
      for (var i = 0; i < HOP; i++) {
        var v = mono[base + i];
        sum += v * v;
      }
      env[f] = Math.sqrt(sum / HOP);
    }
    return env;
  }

  /* Onsets: rising edges of the envelope, mean removed so the
   * autocorrelation is not swamped by the overall level. */
  function onsets(env) {
    var n = env.length;
    var out = new Float32Array(n);
    var mean = 0;
    for (var i = 1; i < n; i++) {
      var d = env[i] - env[i - 1];
      out[i] = d > 0 ? d : 0;
      mean += out[i];
    }
    mean /= Math.max(1, n);
    for (var j = 0; j < n; j++) out[j] -= mean;
    return out;
  }

  /* Light smoothing of the onset curve ([1 2 3 2 1]/9). A hit whose
   * true spacing is not a whole number of 512-sample slices lands
   * sometimes in one slice, sometimes the next; without this the
   * autocorrelation splits its peak between two lags and the
   * half-tempo lag (twice as long, often closer to a whole number)
   * can win. Smoothing makes neighbouring lags share the peak so it
   * can be interpolated. */
  function smooth(x) {
    var n = x.length;
    var out = new Float32Array(n);
    var k = [1, 2, 3, 2, 1];
    for (var i = 0; i < n; i++) {
      var s = 0, w = 0;
      for (var j = -2; j <= 2; j++) {
        var t = i + j;
        if (t < 0 || t >= n) continue;
        s += k[j + 2] * x[t];
        w += k[j + 2];
      }
      out[i] = s / w;
    }
    return out;
  }

  /* Autocorrelation at one lag, normalised by the overlap length
   * (so long lags are not punished for having fewer pairs) and by
   * the zero-lag energy (so the value lands in 0..1). */
  function autocorrAt(x, lag, energy0) {
    var n = x.length - lag;
    if (n <= 0 || energy0 <= 0) return 0;
    var sum = 0;
    for (var i = 0; i < n; i++) sum += x[i] * x[i + lag];
    return (sum / n) / (energy0 / x.length);
  }

  /* Parabolic interpolation around integer lag l of the
   * autocorrelation array ac: the fractional lag of the true peak
   * and its height. */
  function refinePeak(ac, l) {
    if (l <= 0 || l >= ac.length - 1) return { lag: l, value: ac[l] };
    var a = ac[l - 1], b = ac[l], c = ac[l + 1];
    var den = a - 2 * b + c;
    if (den >= 0) return { lag: l, value: b };
    var d = 0.5 * (a - c) / den;
    if (d > 0.5) d = 0.5;
    if (d < -0.5) d = -0.5;
    return { lag: l + d, value: b - 0.25 * (a - c) * d };
  }

  /* The strongest local peak of ac with integer lag in [lo, hi]. */
  function peakNear(ac, lo, hi) {
    lo = Math.max(1, lo);
    hi = Math.min(ac.length - 2, hi);
    var best = -1, bestV = -Infinity;
    for (var l = lo; l <= hi; l++) {
      if (ac[l] >= ac[l - 1] && ac[l] >= ac[l + 1] && ac[l] > bestV) {
        bestV = ac[l];
        best = l;
      }
    }
    return best === -1 ? null : refinePeak(ac, best);
  }

  /* Mild tempo prior: a log-Gaussian over BPM centred on ~113 BPM
   * (the middle of 80-160 on a log scale), one octave wide. It only
   * breaks near-ties between a tempo and its half/double; a clearly
   * stronger pulse still wins. */
  function tempoPrior(bpm) {
    var o = Math.log(bpm / PRIOR_CENTER_BPM) / Math.LN2;
    return Math.exp(-0.5 * o * o);
  }

  function detectTempo(mono, sampleRate) {
    if (!mono || !mono.length || !sampleRate || sampleRate <= 0) return empty('no-audio');
    var seconds = mono.length / sampleRate;
    if (seconds < MIN_SECONDS) return empty('too-short');
    var maxLen = Math.floor(MAX_SECONDS * sampleRate);
    var use = mono.length > maxLen ? mono.subarray(0, maxLen) : mono;
    var env = envelope(use);
    if (env.length < 10) return empty('too-short');
    var peak = 0;
    for (var i = 0; i < env.length; i++) if (env[i] > peak) peak = env[i];
    if (peak < 1e-4) return empty('silent');
    var ons = smooth(onsets(env));
    var energy0 = 0;
    for (var j = 0; j < ons.length; j++) energy0 += ons[j] * ons[j];
    if (energy0 <= 0) return empty('no-onsets');
    var hopSeconds = HOP / sampleRate;
    var lagOf = function (b) { return (60 / b) / hopSeconds; };
    var bpmOf = function (l) { return 60 / (l * hopSeconds); };
    // Primary pick from 60..200 BPM (where a song tempo almost
    // always is); the autocorrelation is kept as an array so peaks
    // can be refined to a fractional lag.
    // (One slice of slack each side so a peak sitting right on the
    // edge, e.g. 60 BPM = 93.75 slices at 48 kHz, is still found.)
    var searchMinLag = Math.max(2, Math.floor(lagOf(SEARCH_MAX_BPM)) - 1);
    var searchMaxLag = Math.ceil(lagOf(SEARCH_MIN_BPM)) + 1;
    var acLen = Math.min(ons.length - 1, searchMaxLag + 2);
    if (acLen <= searchMinLag + 1) return empty('too-short');
    var ac = new Float32Array(acLen + 1);
    for (var lag = 1; lag <= acLen; lag++) ac[lag] = autocorrAt(ons, lag, energy0);
    ac[0] = ac[1]; // zero lag is not a candidate; keeps refinePeak sane
    // 1. Best local peak, weighted by the mild prior.
    var best = null, bestScore = -Infinity;
    for (var l = Math.max(1, searchMinLag); l <= Math.min(acLen - 1, searchMaxLag); l++) {
      if (!(ac[l] > 0 && ac[l] >= ac[l - 1] && ac[l] >= ac[l + 1])) continue;
      var pk = refinePeak(ac, l);
      var b = bpmOf(pk.lag);
      if (b < SEARCH_MIN_BPM - 0.5 || b > SEARCH_MAX_BPM + 0.5) continue;
      var sc = pk.value * tempoPrior(b);
      if (sc > bestScore) { bestScore = sc; best = pk; }
    }
    if (!best || best.value <= 0) return empty('no-beat');
    // 2. Fundamental check: if the lag at 1/2 (or 1/3) of the pick
    //    also lines the hits up nearly as well, the pick was a
    //    multiple of the real beat (half/third tempo) — take the
    //    shorter one. A real subdivision (hats between kicks and
    //    snares) scores well below this bar.
    var changed = true;
    while (changed) {
      changed = false;
      for (var k = 2; k <= 3; k++) {
        var target = best.lag / k;
        if (bpmOf(target) > SEARCH_MAX_BPM) continue;
        var sub = peakNear(ac, Math.floor(target) - 1, Math.ceil(target) + 1);
        if (sub && sub.value >= FUNDAMENTAL_RATIO * best.value &&
            bpmOf(sub.lag) <= SEARCH_MAX_BPM) {
          best = sub;
          changed = true;
          break;
        }
      }
    }
    var period = best.lag * hopSeconds;
    var bpm = Math.round((60 / period) * 10) / 10;
    period = 60 / bpm;
    // The partner: the half/double on the other side of 100 BPM.
    // A 68 BPM beat and a 136 BPM beat pulse the same way; 120
    // pairs with 60, 140 with 70, 90 with 180. The detected tempo
    // stays the primary — the partner is the one-tap alternative.
    var bpmAlt = bpm < 100 ? bpm * 2 : bpm / 2;
    // Grid Start Offset: the first slice whose loudness clears 20%
    // of the peak — the first real hit, the downbeat.
    var gridOffset = 0;
    var threshold = peak * 0.2;
    for (var f = 0; f < env.length; f++) {
      if (env[f] >= threshold) {
        gridOffset = f * hopSeconds;
        break;
      }
    }
    return {
      bpm: bpm,
      bpmAlt: Math.round(bpmAlt * 10) / 10,
      confidence: Math.round(Math.max(0, Math.min(1, best.value)) * 1000) / 1000,
      periodSeconds: period,
      gridStartOffsetSeconds: Math.round(gridOffset * 1000) / 1000,
      reason: null
    };
  }

  return {
    detectTempo: detectTempo
  };
});
