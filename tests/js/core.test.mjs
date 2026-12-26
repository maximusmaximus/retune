import test from "node:test";
import assert from "node:assert/strict";

import {
  PRESETS,
  a4ToC4,
  c4ToA4,
  centsBetween,
  compensateRatioForClock,
  formatCents,
  formatHz,
  getPreset,
  makeTuningSpec,
  octaveMarkers,
} from "../../docs/js/tuning.js";
import { abxBinomialPValue, createAbxSession } from "../../docs/js/abx.js";
import {
  encodeWavBytes,
  fftRadix2,
  measurePeakHz,
  retunePhaseVocoderChannel,
  retuneVarispeedChannel,
} from "../../docs/js/dsp.js";

test("tuning math matches A4=432 Hz reference", () => {
  const spec = makeTuningSpec(432, "A4", 440);
  assert.ok(Math.abs(spec.ratio - 432 / 440) < 1e-12);
  assert.ok(Math.abs(spec.cents - -31.76665363) < 1e-5);
  assert.ok(Math.abs(c4ToA4(a4ToC4(432)) - 432) < 1e-9);
  assert.equal(formatHz(432), "432");
  assert.equal(formatCents(0), "0.00 cents");
  assert.equal(formatCents(-31.7666), "-31.77 cents");
  assert.ok(getPreset("verdi-432"));
  assert.ok(PRESETS.length >= 8);
});

test("octave markers and clock drift compensation", () => {
  const markers = octaveMarkers(432, "A");
  const a4 = markers.find((m) => m.label === "A4");
  const a2 = markers.find((m) => m.label === "A2");
  assert.ok(a4 && Math.abs(a4.hz - 432) < 1e-9);
  assert.ok(a2 && Math.abs(a2.hz - 108) < 1e-9);

  const comp = compensateRatioForClock(432 / 440, 100);
  assert.ok(Math.abs(comp * (1 + 100e-6) - 432 / 440) < 1e-12);
});

test("ABX exact binomial p-value and session scoring", () => {
  assert.equal(abxBinomialPValue(0, 0), 1);
  assert.ok(Math.abs(abxBinomialPValue(4, 4) - 1 / 16) < 1e-12);
  assert.ok(Math.abs(abxBinomialPValue(8, 10) - 56 / 1024) < 1e-12);

  // Deterministic RNG sequence choosing A, B, A.
  const vals = [0.1, 0.9, 0.2, 0.8];
  let idx = 0;
  const session = createAbxSession(() => vals[idx++ % vals.length]);
  assert.equal(session.getCurrentX(), "A");
  const s1 = session.guess("A");
  assert.equal(s1.correct, 1);
  assert.equal(s1.streak, 1);
  const s2 = session.guess("A"); // actual is B
  assert.equal(s2.correct, 1);
  assert.equal(s2.trials, 2);
  assert.equal(s2.streak, 0);
  session.reset();
  assert.equal(session.getState().trials, 0);
});

test("FFT round-trip identity", () => {
  const n = 64;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  const orig = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    re[i] = Math.sin((2 * Math.PI * 5 * i) / n) + 0.3 * Math.cos((2 * Math.PI * 11 * i) / n);
    orig[i] = re[i];
  }
  fftRadix2(re, im, false);
  fftRadix2(re, im, true);
  for (let i = 0; i < n; i += 1) {
    assert.ok(Math.abs(re[i] - orig[i]) < 1e-10);
    assert.ok(Math.abs(im[i]) < 1e-10);
  }
});

test("JS phase vocoder retunes 440 Hz -> 432 Hz within 0.25 cents preserving length", () => {
  const sr = 48000;
  const len = Math.round(sr * 1.1);
  const sig = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    sig[i] = 0.7 * Math.sin((2 * Math.PI * 440 * i) / sr);
  }
  const out = retunePhaseVocoderChannel(sig, 432 / 440, { fftSize: 4096 });
  assert.equal(out.length, sig.length);
  const peak = measurePeakHz(out, sr, 350, 500);
  const errCents = Math.abs(centsBetween(peak.hz, 432));
  assert.ok(errCents < 0.25, `expected <0.25 cents, got ${errCents.toFixed(4)} cents (${peak.hz.toFixed(4)} Hz)`);

  const vari = retuneVarispeedChannel(sig, 432 / 440);
  assert.equal(vari.length, Math.round(len / (432 / 440)));
  const vPeak = measurePeakHz(vari, sr, 350, 500);
  assert.ok(Math.abs(centsBetween(vPeak.hz, 432)) < 0.15);
});

test("WAV encoder emits valid 16-bit and 24-bit RIFF/WAVE headers", () => {
  const ch = new Float32Array([0, 0.5, -0.5, 0.25]);
  const wav16 = encodeWavBytes([ch, ch], 48000, 16);
  const wav24 = encodeWavBytes([ch], 44100, 24);
  const tag = (b, off) => String.fromCharCode(b[off], b[off + 1], b[off + 2], b[off + 3]);
  assert.equal(tag(wav16, 0), "RIFF");
  assert.equal(tag(wav16, 8), "WAVE");
  assert.equal(wav16.length, 44 + 4 * 2 * 2);
  assert.equal(tag(wav24, 0), "RIFF");
  assert.equal(wav24.length, 44 + 4 * 1 * 3);
});
