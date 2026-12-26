// Pure-JS DSP engine: radix-2 FFT, phase vocoder, varispeed, pitch detector, and WAV encoder.
// Zero dependencies — runs identically in browsers (Web Studio export) and Node unit tests.

export function fftRadix2(re, im, inverse = false) {
  const n = re.length;
  if (n === 0 || (n & (n - 1)) !== 0) {
    throw new RangeError(`FFT length must be a power of 2, got ${n}`);
  }
  // Bit-reversal permutation.
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (sign * 2 * Math.PI) / len;
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j += 1) {
        const u = i + j;
        const v = u + half;
        const vRe = re[v] * wRe - im[v] * wIm;
        const vIm = re[v] * wIm + im[v] * wRe;
        re[v] = re[u] - vRe;
        im[v] = im[u] - vIm;
        re[u] += vRe;
        im[u] += vIm;
        const nextRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nextRe;
      }
    }
  }
  if (inverse) {
    const inv = 1 / n;
    for (let i = 0; i < n; i += 1) {
      re[i] *= inv;
      im[i] *= inv;
    }
  }
}

export function wrapPhase(rad) {
  const twoPi = 2 * Math.PI;
  let r = (rad + Math.PI) % twoPi;
  if (r < 0) r += twoPi;
  return r - Math.PI;
}

export function hermiteAt(buf, pos) {
  const n = buf.length;
  if (n === 0) return 0;
  const clamped = Math.min(Math.max(pos, 0), Math.max(0, n - 1));
  const i1 = Math.floor(clamped);
  const t = clamped - i1;
  const i0 = Math.max(0, i1 - 1);
  const i2 = Math.min(n - 1, i1 + 1);
  const i3 = Math.min(n - 1, i1 + 2);
  const y0 = buf[i0];
  const y1 = buf[i1];
  const y2 = buf[i2];
  const y3 = buf[i3];
  const c0 = y1;
  const c1 = 0.5 * (y2 - y0);
  const c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3;
  const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
  return ((c3 * t + c2) * t + c1) * t + c0;
}

export function retuneVarispeedChannel(input, ratio) {
  if (!Number.isFinite(ratio) || ratio <= 0) {
    throw new RangeError(`ratio must be positive finite, got ${ratio}`);
  }
  const n = input.length;
  if (n === 0) return new Float32Array(0);
  if (Math.abs(ratio - 1) < 1e-9) return new Float32Array(input);
  const outLen = Math.max(1, Math.round(n / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    out[i] = hermiteAt(input, i * ratio);
  }
  return out;
}

export function retunePhaseVocoderChannel(input, ratio, options = {}) {
  if (!Number.isFinite(ratio) || ratio <= 0) {
    throw new RangeError(`ratio must be positive finite, got ${ratio}`);
  }
  const length = input.length;
  if (length === 0) return new Float32Array(0);
  if (Math.abs(ratio - 1) < 1e-9) return new Float32Array(input);
  if (length * ratio < 4) return retuneVarispeedChannel(input, ratio);

  const fftSize = options.fftSize || 4096;
  const hopS = fftSize >> 2;
  const bins = (fftSize >> 1) + 1;
  const window = new Float64Array(fftSize);
  const winSq = new Float64Array(fftSize);
  const omega = new Float64Array(bins);
  for (let i = 0; i < fftSize; i += 1) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / fftSize));
    window[i] = w;
    winSq[i] = w * w;
  }
  for (let b = 0; b < bins; b += 1) {
    omega[b] = (2 * Math.PI * b) / fftSize;
  }

  const padLeft = fftSize;
  const padRight = fftSize * 2;
  const padded = new Float64Array(padLeft + length + padRight);
  for (let i = 0; i < length; i += 1) {
    const v = input[i];
    padded[padLeft + i] = Number.isFinite(v) ? v : 0;
  }

  const hopA = hopS / ratio;
  const targetStretchedLen = Math.max(1, Math.round(length * ratio));
  const nFrames = Math.ceil((targetStretchedLen + fftSize * 2) / hopS) + 1;
  const olaLen = (nFrames + 1) * hopS + fftSize;
  const ola = new Float64Array(olaLen);
  const norm = new Float64Array(olaLen);

  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  const mag = new Float64Array(bins);
  const phase = new Float64Array(bins);
  const prevPhase = new Float64Array(bins);
  const synthPhase = new Float64Array(bins);
  let hasPrev = false;
  let prevI0 = 0;
  const maxStart = padded.length - fftSize;

  for (let k = 0; k < nFrames; k += 1) {
    const i0 = Math.round(k * hopA);
    if (i0 > maxStart) break;
    const start = Math.max(0, i0);
    for (let i = 0; i < fftSize; i += 1) {
      re[i] = padded[start + i] * window[i];
      im[i] = 0;
    }
    fftRadix2(re, im, false);
    const dtA = start - prevI0;
    for (let b = 0; b < bins; b += 1) {
      const rr = re[b];
      const ii = im[b];
      mag[b] = Math.hypot(rr, ii);
      phase[b] = Math.atan2(ii, rr);
      if (!hasPrev || dtA <= 0) {
        synthPhase[b] = phase[b];
      } else {
        const delta = wrapPhase(phase[b] - prevPhase[b] - omega[b] * dtA);
        const omegaInst = omega[b] + delta / dtA;
        synthPhase[b] += omegaInst * hopS;
      }
      prevPhase[b] = phase[b];
      re[b] = mag[b] * Math.cos(synthPhase[b]);
      im[b] = mag[b] * Math.sin(synthPhase[b]);
    }
    // Mirror Hermitian conjugate for real inverse FFT.
    for (let b = 1; b < fftSize >> 1; b += 1) {
      re[fftSize - b] = re[b];
      im[fftSize - b] = -im[b];
    }
    hasPrev = true;
    prevI0 = start;

    fftRadix2(re, im, true);
    const outPos = k * hopS;
    for (let i = 0; i < fftSize; i += 1) {
      ola[outPos + i] += re[i] * window[i];
      norm[outPos + i] += winSq[i];
    }
  }

  for (let i = 0; i < olaLen; i += 1) {
    if (norm[i] > 1e-8) ola[i] /= norm[i];
  }

  const startIdx = Math.max(0, Math.round(padLeft * ratio));
  const stretched = ola.subarray(startIdx, Math.min(olaLen, startIdx + targetStretchedLen));
  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const v = hermiteAt(stretched, i * ratio);
    out[i] = Number.isFinite(v) ? v : 0;
  }
  return out;
}

export function measurePeakHz(samples, sampleRate, minHz = 20, maxHz = sampleRate * 0.49) {
  const srcLen = samples.length;
  if (srcLen < 64) return { hz: 0, db: -120 };
  const cut = srcLen >= 1024 ? Math.floor(srcLen * 0.15) : 0;
  const segLen = Math.min(16384, srcLen - 2 * cut);
  let nFft = 1;
  while (nFft < segLen * 2) nFft <<= 1;
  nFft = Math.min(Math.max(nFft, 4096), 65536);

  const re = new Float64Array(nFft);
  const im = new Float64Array(nFft);
  let winSum = 0;
  for (let i = 0; i < segLen; i += 1) {
    const t = i / Math.max(1, segLen - 1);
    const w =
      0.35875 -
      0.48829 * Math.cos(2 * Math.PI * t) +
      0.14128 * Math.cos(4 * Math.PI * t) -
      0.01168 * Math.cos(6 * Math.PI * t);
    re[i] = samples[cut + i] * w;
    winSum += w;
  }
  fftRadix2(re, im, false);

  const bins = nFft >> 1;
  const binHz = sampleRate / nFft;
  const minBin = Math.max(1, Math.floor(minHz / binHz));
  const maxBin = Math.min(bins - 2, Math.ceil(maxHz / binHz));
  let bestBin = minBin;
  let bestMag = -1;
  for (let b = minBin; b <= maxBin; b += 1) {
    const m = Math.hypot(re[b], im[b]);
    if (m > bestMag) {
      bestMag = m;
      bestBin = b;
    }
  }
  if (bestMag <= 1e-10) return { hz: 0, db: -120 };
  const y0 = Math.log(Math.max(Math.hypot(re[bestBin - 1], im[bestBin - 1]), 1e-20));
  const y1 = Math.log(Math.max(bestMag, 1e-20));
  const y2 = Math.log(Math.max(Math.hypot(re[bestBin + 1], im[bestBin + 1]), 1e-20));
  const denom = y0 - 2 * y1 + y2;
  let delta = Math.abs(denom) > 1e-12 ? (0.5 * (y0 - y2)) / denom : 0;
  if (Math.abs(delta) > 1) delta = 0;
  const amp = (2 * bestMag) / Math.max(winSum, 1e-12);
  return {
    hz: (bestBin + delta) * binHz,
    db: 20 * Math.log10(Math.max(amp, 1e-12)),
  };
}

export function encodeWavBytes(channels, sampleRate, bitDepth = 24) {
  if (!Array.isArray(channels) || channels.length === 0) {
    throw new RangeError("channels must be a non-empty array of Float32Array");
  }
  if (bitDepth !== 16 && bitDepth !== 24) {
    throw new RangeError("bitDepth must be 16 or 24");
  }
  const numChannels = channels.length;
  const frames = channels[0].length;
  const bytesPerSample = bitDepth >> 3;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = frames * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, Math.round(sampleRate), true);
  view.setUint32(28, Math.round(sampleRate) * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < frames; i += 1) {
    for (let ch = 0; ch < numChannels; ch += 1) {
      const raw = channels[ch][i];
      const clamped = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;
      if (bitDepth === 16) {
        view.setInt16(offset, Math.round(clamped * 32767), true);
        offset += 2;
      } else {
        let v = Math.round(clamped * 8388607);
        if (v < 0) v += 0x1000000;
        view.setUint8(offset, v & 0xff);
        view.setUint8(offset + 1, (v >> 8) & 0xff);
        view.setUint8(offset + 2, (v >> 16) & 0xff);
        offset += 3;
      }
    }
  }
  return new Uint8Array(buffer);
}
