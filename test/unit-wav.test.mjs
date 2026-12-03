// Unit tests for wav.js — header fields byte-exact, round trips, odd layouts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const wav = require('../wav.js');

const ascii = (view, off, len) => String.fromCharCode(...new Uint8Array(view.buffer, off, len));

function ramp(n) {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = Math.sin(i * 0.37) * 0.8;
  return x;
}

test('encodeWavFloat32 writes a byte-exact float32 mono header', () => {
  const samples = ramp(1000);
  const buf = wav.encodeWavFloat32(samples, 48000);
  const v = new DataView(buf);
  assert.equal(buf.byteLength, 44 + 4000);
  assert.equal(ascii(v, 0, 4), 'RIFF');
  assert.equal(v.getUint32(4, true), 36 + 4000, 'RIFF size = file size - 8');
  assert.equal(ascii(v, 8, 4), 'WAVE');
  assert.equal(ascii(v, 12, 4), 'fmt ');
  assert.equal(v.getUint32(16, true), 16, 'fmt chunk size');
  assert.equal(v.getUint16(20, true), 3, 'format code 3 = IEEE float');
  assert.equal(v.getUint16(22, true), 1, 'mono');
  assert.equal(v.getUint32(24, true), 48000, 'sample rate');
  assert.equal(v.getUint32(28, true), 48000 * 4, 'byte rate');
  assert.equal(v.getUint16(32, true), 4, 'block align');
  assert.equal(v.getUint16(34, true), 32, 'bits per sample');
  assert.equal(ascii(v, 36, 4), 'data');
  assert.equal(v.getUint32(40, true), 4000, 'data length');
  assert.equal(v.getFloat32(44 + 4 * 7, true), samples[7]);
});

test('encodeWav16 writes a byte-exact PCM16 header and clamps', () => {
  const buf = wav.encodeWav16(new Float32Array([0, 1, -1, 2, -2, 0.5]), 44100);
  const v = new DataView(buf);
  assert.equal(buf.byteLength, 44 + 12);
  assert.equal(v.getUint32(4, true), 36 + 12);
  assert.equal(v.getUint16(20, true), 1, 'format code 1 = PCM');
  assert.equal(v.getUint16(22, true), 1);
  assert.equal(v.getUint32(24, true), 44100);
  assert.equal(v.getUint32(28, true), 44100 * 2);
  assert.equal(v.getUint16(32, true), 2);
  assert.equal(v.getUint16(34, true), 16);
  assert.equal(v.getUint32(40, true), 12);
  const pcm = [0, 1, 2, 3, 4, 5].map((i) => v.getInt16(44 + 2 * i, true));
  assert.deepEqual(pcm, [0, 32767, -32767, 32767, -32767, 16384]);
});

test('float32 round trip is bit-exact at 48 kHz and 44.1 kHz', () => {
  for (const sr of [48000, 44100]) {
    const samples = ramp(4801);
    const out = wav.decodeWavFloat32(wav.encodeWavFloat32(samples, sr));
    assert.equal(out.sampleRate, sr);
    assert.equal(out.channels, 1);
    assert.deepEqual(Array.from(out.samples), Array.from(samples));
  }
});

test('PCM16 round trip is within one quantization step', () => {
  const samples = ramp(2000);
  const out = wav.decodeWavFloat32(wav.encodeWav16(samples, 48000));
  assert.equal(out.samples.length, samples.length);
  for (let i = 0; i < samples.length; i++) {
    assert.ok(Math.abs(out.samples[i] - samples[i]) < 2 / 32768, 'sample ' + i);
  }
});

test('empty input encodes to a valid 44-byte file and decodes to zero samples', () => {
  const buf = wav.encodeWavFloat32(new Float32Array(0), 48000);
  assert.equal(buf.byteLength, 44);
  const out = wav.decodeWavFloat32(buf);
  assert.equal(out.samples.length, 0);
  assert.equal(out.sampleRate, 48000);
});

// Build a WAV by hand so the layouts the encoder never writes can be tested.
function buildWav({ format = 3, channels = 1, bits = 32, sr = 48000, fmtSize = 16, list = null, dataSizeField = null, frames }) {
  const bps = bits / 8;
  const dataBytes = frames.length * channels * bps;
  const listBytes = list === null ? 0 : 8 + list + (list % 2);
  const total = 12 + 8 + fmtSize + listBytes + 8 + dataBytes;
  const buf = new ArrayBuffer(total);
  const v = new DataView(buf);
  let o = 0;
  const ws = (s) => { for (const c of s) v.setUint8(o++, c.charCodeAt(0)); };
  ws('RIFF'); v.setUint32(o, total - 8, true); o += 4; ws('WAVE');
  ws('fmt '); v.setUint32(o, fmtSize, true); o += 4;
  v.setUint16(o, format, true); v.setUint16(o + 2, channels, true);
  v.setUint32(o + 4, sr, true); v.setUint32(o + 8, sr * channels * bps, true);
  v.setUint16(o + 12, channels * bps, true); v.setUint16(o + 14, bits, true);
  o += fmtSize;
  if (list !== null) { ws('LIST'); v.setUint32(o, list, true); o += 4 + list + (list % 2); }
  ws('data'); v.setUint32(o, dataSizeField === null ? dataBytes : dataSizeField, true); o += 4;
  for (const frame of frames) {
    for (const s of frame) {
      if (format === 3) v.setFloat32(o, s, true);
      else if (bits === 16) v.setInt16(o, Math.round(s * 32767), true);
      else if (bits === 24) { const iv = Math.round(s * 8388607); v.setUint8(o, iv & 255); v.setUint8(o + 1, (iv >> 8) & 255); v.setUint8(o + 2, (iv >> 16) & 255); }
      else if (bits === 8) v.setUint8(o, Math.round(s * 127) + 128);
      o += bps;
    }
  }
  return buf;
}

test('stereo float32 is mixed to mono by averaging', () => {
  const out = wav.decodeWavFloat32(buildWav({ channels: 2, frames: [[0.5, -0.5], [1, 0], [0.25, 0.75]] }));
  assert.equal(out.channels, 2);
  assert.deepEqual(Array.from(out.samples), [0, 0.5, 0.5]);
});

test('PCM 8/24-bit decode to the right values', () => {
  const p24 = wav.decodeWavFloat32(buildWav({ format: 1, bits: 24, frames: [[0.5], [-0.5]] }));
  assert.ok(Math.abs(p24.samples[0] - 0.5) < 1e-6 && Math.abs(p24.samples[1] + 0.5) < 1e-6);
  const p8 = wav.decodeWavFloat32(buildWav({ format: 1, bits: 8, frames: [[0], [1]] }));
  assert.ok(Math.abs(p8.samples[0]) < 1e-9 && Math.abs(p8.samples[1] - 127 / 128) < 1e-9);
});

test('data chunk at an unaligned offset (fmt size 18, odd LIST chunk) decodes instead of throwing', () => {
  const frames = [[0.1], [0.2], [-0.3]];
  for (const opts of [{ fmtSize: 18 }, { list: 3 }, { list: 2 }]) {
    const out = wav.decodeWavFloat32(buildWav({ ...opts, frames }));
    assert.ok(out, JSON.stringify(opts));
    assert.deepEqual(Array.from(out.samples), frames.map((f) => Math.fround(f[0])));
  }
});

test('data size larger than the file (truncated or streamed WAV) decodes what is there', () => {
  const frames = [[0.1], [0.2], [0.3], [0.4]];
  for (const dataSizeField of [0xffffffff, 400]) {
    const out = wav.decodeWavFloat32(buildWav({ dataSizeField, frames }));
    assert.deepEqual(Array.from(out.samples), frames.map((f) => Math.fround(f[0])));
    const pcm = wav.decodeWavFloat32(buildWav({ format: 1, bits: 16, dataSizeField, frames }));
    assert.equal(pcm.samples.length, 4);
  }
});

test('garbage, short and unsupported inputs return null', () => {
  assert.equal(wav.decodeWavFloat32(null), null);
  assert.equal(wav.decodeWavFloat32(new ArrayBuffer(10)), null);
  assert.equal(wav.decodeWavFloat32(new ArrayBuffer(100)), null, 'no RIFF tag');
  assert.equal(wav.decodeWavFloat32(buildWav({ format: 2, bits: 16, frames: [[0]] })), null, 'ADPCM unsupported');
});

// WAVE_FORMAT_EXTENSIBLE (0xFFFE): fmt is 40 bytes; cbSize at +16, valid bits at +18,
// channel mask at +20, SubFormat GUID at +24 whose first 2 bytes are the real format.
function buildExtensible({ subFormat, channels = 1, bits = 16, sr = 48000, cbSize = 22, fmtSize = 40, frames }) {
  const bps = bits / 8;
  const dataBytes = frames.length * channels * bps;
  const total = 12 + 8 + fmtSize + 8 + dataBytes;
  const buf = new ArrayBuffer(total);
  const v = new DataView(buf);
  let o = 0;
  const ws = (s) => { for (const c of s) v.setUint8(o++, c.charCodeAt(0)); };
  ws('RIFF'); v.setUint32(o, total - 8, true); o += 4; ws('WAVE');
  ws('fmt '); v.setUint32(o, fmtSize, true); o += 4;
  v.setUint16(o, 0xfffe, true); v.setUint16(o + 2, channels, true);
  v.setUint32(o + 4, sr, true); v.setUint32(o + 8, sr * channels * bps, true);
  v.setUint16(o + 12, channels * bps, true); v.setUint16(o + 14, bits, true);
  if (fmtSize >= 18) v.setUint16(o + 16, cbSize, true);
  if (fmtSize >= 40) {
    v.setUint16(o + 18, bits, true);
    v.setUint32(o + 20, channels === 2 ? 3 : 4, true);
    // KSDATAFORMAT_SUBTYPE_xxx = {0000000X-0000-0010-8000-00aa00389b71}
    const guidTail = [0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71];
    v.setUint16(o + 24, subFormat, true);
    guidTail.forEach((b, i) => v.setUint8(o + 26 + i, b));
  }
  o += fmtSize;
  ws('data'); v.setUint32(o, dataBytes, true); o += 4;
  for (const frame of frames) {
    for (const s of frame) {
      // Scale by 2^(bits-1) like the decoder, so the only error is rounding (<= half a step).
      const full = 2 ** (bits - 1);
      const iv = Math.max(-full, Math.min(full - 1, Math.round(s * full)));
      if (subFormat === 3) v.setFloat32(o, s, true);
      else if (bits === 16) v.setInt16(o, iv, true);
      else if (bits === 24) { v.setUint8(o, iv & 255); v.setUint8(o + 1, (iv >> 8) & 255); v.setUint8(o + 2, (iv >> 16) & 255); }
      else if (bits === 32) v.setInt32(o, iv, true);
      o += bps;
    }
  }
  return buf;
}

test('EXTENSIBLE 24-bit PCM stereo 48 kHz decodes within one quantisation step', () => {
  const frames = [[0.5, -0.5], [0.25, 0.75], [-1, -1], [0.1, 0.3]];
  const out = wav.decodeWavFloat32(buildExtensible({ subFormat: 1, channels: 2, bits: 24, sr: 48000, frames }));
  assert.ok(out);
  assert.equal(out.sampleRate, 48000);
  assert.equal(out.channels, 2);
  assert.equal(out.samples.length, frames.length);
  frames.forEach((f, i) => assert.ok(Math.abs(out.samples[i] - (f[0] + f[1]) / 2) <= 1 / 8388608, 'frame ' + i));
});

test('EXTENSIBLE float32 mono 44.1 kHz decodes exactly', () => {
  const samples = ramp(500);
  const out = wav.decodeWavFloat32(buildExtensible({ subFormat: 3, bits: 32, sr: 44100, frames: Array.from(samples, (s) => [s]) }));
  assert.ok(out);
  assert.equal(out.sampleRate, 44100);
  assert.equal(out.channels, 1);
  assert.deepEqual(Array.from(out.samples), Array.from(samples));
});

test('EXTENSIBLE 16-bit and 32-bit PCM decode within one quantisation step', () => {
  const samples = ramp(300);
  const frames = Array.from(samples, (s) => [s]);
  const p16 = wav.decodeWavFloat32(buildExtensible({ subFormat: 1, bits: 16, frames }));
  const p32 = wav.decodeWavFloat32(buildExtensible({ subFormat: 1, bits: 32, frames }));
  for (let i = 0; i < samples.length; i++) {
    assert.ok(Math.abs(p16.samples[i] - samples[i]) <= 1 / 32768, 'p16 sample ' + i);
    assert.ok(Math.abs(p32.samples[i] - samples[i]) <= 1 / 2147483648 + 1e-7, 'p32 sample ' + i);
  }
});

test('plain PCM 32-bit int (format 1) decodes', () => {
  const v = new DataView(buildWav({ format: 1, bits: 32, frames: [[0], [0]] }));
  v.setInt32(44, 1 << 30, true); v.setInt32(48, -(2 ** 31), true);
  const out = wav.decodeWavFloat32(v.buffer);
  assert.deepEqual(Array.from(out.samples), [0.5, -1]);
});

test('EXTENSIBLE with an unknown SubFormat returns null', () => {
  for (const subFormat of [2, 0x11, 0xfffe, 0]) {
    assert.equal(wav.decodeWavFloat32(buildExtensible({ subFormat, bits: 16, frames: [[0.1], [0.2]] })), null, 'subformat ' + subFormat);
  }
});

test('truncated EXTENSIBLE fmt chunk (cbSize < 22) returns null without throwing', () => {
  const frames = [[0.1], [0.2]];
  for (const opts of [{ cbSize: 0, fmtSize: 18 }, { cbSize: 10, fmtSize: 28 }, { cbSize: 0, fmtSize: 16 }, { cbSize: 21, fmtSize: 40, subFormat: 1 }]) {
    let out;
    assert.doesNotThrow(() => { out = wav.decodeWavFloat32(buildExtensible({ subFormat: 1, bits: 16, ...opts, frames })); }, JSON.stringify(opts));
    assert.equal(out, null, JSON.stringify(opts));
  }
});
