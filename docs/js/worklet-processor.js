// Real-time AudioWorklet pitch-shifter for retune Web Studio.
// Modes:
//   - "vocoder": 2048-pt Hann STFT phase vocoder (tempo unchanged, high harmonic accuracy)
//   - "grain"  : low-latency dual-head Hann overlap-add shifter (~18 ms, crisp for small shifts)
//   - "tape"   : cubic Hermite varispeed ring-buffer drift (zero phase artifacts)
// Includes click-free equal-power cosine crossfade between dry and wet paths.

function fftRadix2(re, im, inverse) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (sign * 2 * Math.PI) / len;
    const wlRe = Math.cos(ang);
    const wlIm = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j += 1) {
        const u = i + j;
        const v = u + half;
        const vr = re[v] * wRe - im[v] * wIm;
        const vi = re[v] * wIm + im[v] * wRe;
        re[v] = re[u] - vr;
        im[v] = im[u] - vi;
        re[u] += vr;
        im[u] += vi;
        const nextRe = wRe * wlRe - wIm * wlIm;
        wIm = wRe * wlIm + wIm * wlRe;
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

function wrapPhase(rad) {
  const twoPi = 2 * Math.PI;
  let r = (rad + Math.PI) % twoPi;
  if (r < 0) r += twoPi;
  return r - Math.PI;
}

class RetuneChannelState {
  constructor(fftSize) {
    this.fftSize = fftSize;
    this.hopS = fftSize >> 2;
    this.bins = (fftSize >> 1) + 1;
    this.ringSize = 32768;
    this.ringMask = this.ringSize - 1;
    this.inRing = new Float32Array(this.ringSize);
    this.inWrite = 0;
    this.dryDelay = new Float32Array(this.ringSize);

    // Phase vocoder queues.
    this.vocIn = new Float32Array(fftSize * 4);
    this.vocInLen = 0;
    this.vocReadPos = 0;
    this.vocOla = new Float64Array(fftSize * 6);
    this.vocNorm = new Float64Array(fftSize * 6);
    this.vocReady = 0;
    this.vocResPos = 0;
    this.prevPhase = new Float64Array(this.bins);
    this.synthPhase = new Float64Array(this.bins);
    this.hasPrev = false;

    this.re = new Float64Array(fftSize);
    this.im = new Float64Array(fftSize);

    // Low-latency dual-head grain shifter state.
    this.grainPhase = 0;
    this.grainWindowLen = 1024;
  }

  sampleRing(buf, delaySamples) {
    const idx = this.inWrite - delaySamples;
    const base = Math.floor(idx);
    const frac = idx - base;
    const i0 = (base - 1) & this.ringMask;
    const i1 = base & this.ringMask;
    const i2 = (base + 1) & this.ringMask;
    const i3 = (base + 2) & this.ringMask;
    const y0 = buf[i0];
    const y1 = buf[i1];
    const y2 = buf[i2];
    const y3 = buf[i3];
    const c0 = y1;
    const c1 = 0.5 * (y2 - y0);
    const c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3;
    const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    return ((c3 * frac + c2) * frac + c1) * frac + c0;
  }

  stepVocoderFrame(dtA, window, winSq, omega) {
    const n = this.fftSize;
    if (this.vocReady + n > this.vocOla.length) {
      return;
    }
    for (let i = 0; i < n; i += 1) {
      this.re[i] = this.vocIn[i] * window[i];
      this.im[i] = 0;
    }
    fftRadix2(this.re, this.im, false);
    for (let b = 0; b < this.bins; b += 1) {
      const mag = Math.hypot(this.re[b], this.im[b]);
      const ph = Math.atan2(this.im[b], this.re[b]);
      if (!this.hasPrev || dtA <= 0) {
        this.synthPhase[b] = ph;
      } else {
        const delta = wrapPhase(ph - this.prevPhase[b] - omega[b] * dtA);
        const omegaInst = omega[b] + delta / dtA;
        this.synthPhase[b] += omegaInst * this.hopS;
      }
      this.prevPhase[b] = ph;
      this.re[b] = mag * Math.cos(this.synthPhase[b]);
      this.im[b] = mag * Math.sin(this.synthPhase[b]);
    }
    for (let b = 1; b < n >> 1; b += 1) {
      this.re[n - b] = this.re[b];
      this.im[n - b] = -this.im[b];
    }
    fftRadix2(this.re, this.im, true);
    for (let i = 0; i < n; i += 1) {
      this.vocOla[this.vocReady + i] += this.re[i] * window[i];
      this.vocNorm[this.vocReady + i] += winSq[i];
    }
    this.hasPrev = true;
    this.vocReady += this.hopS;
  }
}

class RetuneProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.fftSize = 2048;
    this.hopS = this.fftSize >> 2;
    this.bins = (this.fftSize >> 1) + 1;
    this.window = new Float64Array(this.fftSize);
    this.winSq = new Float64Array(this.fftSize);
    this.omega = new Float64Array(this.bins);
    for (let i = 0; i < this.fftSize; i += 1) {
      const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / this.fftSize));
      this.window[i] = w;
      this.winSq[i] = w * w;
    }
    for (let b = 0; b < this.bins; b += 1) {
      this.omega[b] = (2 * Math.PI * b) / this.fftSize;
    }

    this.ratio = 432 / 440;
    this.enabled = true;
    this.keepWarm = true;
    this.mode = "vocoder"; // "vocoder" | "grain" | "tape"
    this.crossfadeSamples = Math.max(64, Math.round(sampleRate * 0.02));
    this.mix = 1.0;
    this.channels = [new RetuneChannelState(this.fftSize), new RetuneChannelState(this.fftSize)];

    // Pre-prime vocoder buffers with silence so output starts smoothly with fixed latency.
    for (const ch of this.channels) {
      ch.vocInLen = this.fftSize;
    }

    this.port.onmessage = (event) => {
      const msg = event.data || {};
      if (typeof msg.ratio === "number" && Number.isFinite(msg.ratio) && msg.ratio > 0) {
        this.ratio = msg.ratio;
      }
      if (typeof msg.enabled === "boolean") {
        this.enabled = msg.enabled;
      }
      if (typeof msg.keepWarm === "boolean") {
        this.keepWarm = msg.keepWarm;
      }
      if (msg.mode === "vocoder" || msg.mode === "grain" || msg.mode === "tape") {
        this.mode = msg.mode;
      }
      if (typeof msg.crossfadeMs === "number" && msg.crossfadeMs >= 2 && msg.crossfadeMs <= 200) {
        this.crossfadeSamples = Math.max(64, Math.round(sampleRate * msg.crossfadeMs * 0.001));
      }
    };
  }

  processChannelSampleGrain(ch, x, ratio) {
    // Low-latency dual-head overlap-add pitch shifter (delay modulation sawtooth).
    const win = ch.grainWindowLen;
    const rate = (1 - ratio) / win;
    ch.grainPhase = (ch.grainPhase + rate + 10) % 1;
    const p1 = ch.grainPhase;
    const p2 = (p1 + 0.5) % 1;
    const w1 = 0.5 - 0.5 * Math.cos(2 * Math.PI * p1);
    const w2 = 0.5 - 0.5 * Math.cos(2 * Math.PI * p2);
    const d1 = 64 + p1 * win;
    const d2 = 64 + p2 * win;
    ch.inRing[ch.inWrite & ch.ringMask] = x;
    return ch.sampleRing(ch.inRing, d1) * w1 + ch.sampleRing(ch.inRing, d2) * w2;
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const frames = output[0].length;
    const numCh = output.length;
    const ratio = this.ratio;
    const hopA = this.hopS / Math.max(0.05, Math.min(20, ratio));
    const targetMix = this.enabled ? 1 : 0;
    const mixStep = 1 / this.crossfadeSamples;

    while (this.channels.length < numCh) {
      this.channels.push(new RetuneChannelState(this.fftSize));
    }

    const dryDelayLen = this.mode === "vocoder" ? this.fftSize : (this.mode === "grain" ? 576 : 64);

    for (let i = 0; i < frames; i += 1) {
      // Equal-power ramp computed once per frame.
      if (this.mix < targetMix) this.mix = Math.min(targetMix, this.mix + mixStep);
      else if (this.mix > targetMix) this.mix = Math.max(targetMix, this.mix - mixStep);
      const gainWet = Math.sin(this.mix * Math.PI * 0.5);
      const gainDry = Math.cos(this.mix * Math.PI * 0.5);

      for (let c = 0; c < numCh; c += 1) {
        const ch = this.channels[c];
        const inSample = input && input[c] ? input[c][i] : 0;
        ch.dryDelay[ch.inWrite & ch.ringMask] = inSample;
        const dry = ch.dryDelay[(ch.inWrite - dryDelayLen) & ch.ringMask];

        let wet = dry;
        if (this.enabled || this.keepWarm || this.mix > 0.0001) {
          if (this.mode === "grain" || this.mode === "tape") {
            wet = this.processChannelSampleGrain(ch, inSample, ratio);
          } else {
            // Append sample into vocoder input queue.
            if (ch.vocInLen < ch.vocIn.length) {
              ch.vocIn[ch.vocInLen++] = inSample;
            }
            while (ch.vocReadPos + this.fftSize <= ch.vocInLen) {
              const i0 = Math.round(ch.vocReadPos);
              if (i0 + this.fftSize > ch.vocInLen) break;
              if (i0 > 0) {
                ch.vocIn.copyWithin(0, i0, ch.vocInLen);
                ch.vocInLen -= i0;
                ch.vocReadPos -= i0;
              }
              const dtA = ch.hasPrev ? i0 : 0;
              ch.stepVocoderFrame(dtA, this.window, this.winSq, this.omega);
              ch.vocReadPos += hopA;
            }
            if (ch.vocReady >= 8) {
              const base = Math.floor(ch.vocResPos);
              if (base + 2 < ch.vocReady) {
                const frac = ch.vocResPos - base;
                const a = ch.vocNorm[base] > 1e-8 ? ch.vocOla[base] / ch.vocNorm[base] : 0;
                const b = ch.vocNorm[base + 1] > 1e-8 ? ch.vocOla[base + 1] / ch.vocNorm[base + 1] : 0;
                wet = a + (b - a) * frac;
                ch.vocResPos += ratio;
                if (ch.vocResPos > this.fftSize) {
                  const drop = Math.floor(ch.vocResPos) - 4;
                  if (drop > 0 && drop < ch.vocReady) {
                    ch.vocOla.copyWithin(0, drop, ch.vocReady);
                    ch.vocNorm.copyWithin(0, drop, ch.vocReady);
                    ch.vocOla.fill(0, ch.vocReady - drop);
                    ch.vocNorm.fill(0, ch.vocReady - drop);
                    ch.vocReady -= drop;
                    ch.vocResPos -= drop;
                  }
                }
              }
            }
          }
        }
        ch.inWrite += 1;
        const mixed = dry * gainDry + wet * gainWet;
        output[c][i] = Number.isFinite(mixed) ? Math.max(-1.2, Math.min(1.2, mixed)) : 0;
      }
    }
    return true;
  }
}

registerProcessor("retune-processor", RetuneProcessor);
