// HiDPI Canvas FFT Spectrum Analyzer + Mini Dial Silhouette with A/C octave markers,
// peak-hold trace, original-vs-retuned ghost overlay, and parabolic peak readout.

import { centsBetween, formatHz, octaveMarkers } from "./tuning.js";

function mapFreqToX(freq, width, minHz, maxHz, scale) {
  if (scale === "linear") {
    return ((freq - minHz) / (maxHz - minHz)) * width;
  }
  const logMin = Math.log10(minHz);
  const logMax = Math.log10(maxHz);
  return ((Math.log10(Math.max(freq, minHz)) - logMin) / (logMax - logMin)) * width;
}

function mapDbToY(db, height, minDb = -92, maxDb = 0) {
  const t = (Math.max(minDb, Math.min(maxDb, db)) - minDb) / (maxDb - minDb);
  return height * (1 - t);
}

export function createSpectrumRenderer(canvas, miniCanvas) {
  const ctx = canvas.getContext("2d");
  const miniCtx = miniCanvas ? miniCanvas.getContext("2d") : null;
  let peakHoldDb = null;
  let lastSize = { w: 0, h: 0, dpr: 1 };

  function syncCanvasSize(el, fallbackW, fallbackH) {
    const rect = el.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(rect.width || fallbackW));
    const h = Math.max(1, Math.round(rect.height || fallbackH));
    if (el.width !== Math.round(w * dpr) || el.height !== Math.round(h * dpr)) {
      el.width = Math.round(w * dpr);
      el.height = Math.round(h * dpr);
    }
    return { w, h, dpr };
  }

  function resetPeakHold() {
    peakHoldDb = null;
  }

  function detectPeakHz(dbBins, sampleRate, fftSize) {
    if (!dbBins || dbBins.length < 4) return null;
    const binHz = sampleRate / fftSize;
    const minBin = Math.max(2, Math.floor(25 / binHz));
    const maxBin = Math.min(dbBins.length - 2, Math.ceil(12000 / binHz));
    let best = minBin;
    let bestDb = -160;
    for (let i = minBin; i <= maxBin; i += 1) {
      if (dbBins[i] > bestDb) {
        bestDb = dbBins[i];
        best = i;
      }
    }
    if (bestDb < -74) return null;
    const y0 = dbBins[best - 1];
    const y1 = dbBins[best];
    const y2 = dbBins[best + 1];
    const denom = y0 - 2 * y1 + y2;
    let delta = Math.abs(denom) > 1e-6 ? (0.5 * (y0 - y2)) / denom : 0;
    if (Math.abs(delta) > 1) delta = 0;
    return { hz: (best + delta) * binHz, db: bestDb };
  }

  function drawMini(dbBins, enabled, activeColor) {
    if (!miniCtx || !miniCanvas) return;
    const { w, h, dpr } = syncCanvasSize(miniCanvas, 220, 220);
    miniCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    miniCtx.clearRect(0, 0, w, h);
    if (!dbBins || dbBins.length < 8) return;

    const bars = 40;
    const midY = h * 0.82;
    const maxBarH = h * 0.52;
    const startX = w * 0.14;
    const span = w * 0.72;
    const step = span / bars;
    const barW = Math.max(2, step * 0.62);

    miniCtx.fillStyle = enabled ? activeColor : "rgba(158, 167, 184, 0.34)";
    miniCtx.globalAlpha = enabled ? 0.28 : 0.22;
    for (let i = 0; i < bars; i += 1) {
      // Log-spaced bin mapping for musical mini silhouette.
      const frac = i / (bars - 1);
      const bin = Math.min(
        dbBins.length - 1,
        Math.max(1, Math.round(Math.pow(dbBins.length * 0.45, frac)))
      );
      const norm = Math.max(0, Math.min(1, (dbBins[bin] + 92) / 72));
      const bh = norm * maxBarH;
      miniCtx.fillRect(startX + i * step, midY - bh, barW, bh);
    }
    miniCtx.globalAlpha = 1;
  }

  function render({
    wetBins,
    dryBins,
    sampleRate = 48000,
    fftSize = 8192,
    targetA4Hz = 432,
    markerNote = "A",
    scale = "log",
    enabled = true,
    showPeakHold = true,
    showGhost = true,
  }) {
    const size = syncCanvasSize(canvas, 760, 380);
    lastSize = size;
    const { w, h, dpr } = size;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const padL = 40;
    const padR = 14;
    const padT = 36;
    const padB = 28;
    const plotW = Math.max(40, w - padL - padR);
    const plotH = Math.max(40, h - padT - padB);
    const minHz = 20;
    const maxHz = Math.min(20000, sampleRate * 0.49);
    const minDb = -92;
    const maxDb = 0;

    // Background.
    ctx.fillStyle = "#0e1016";
    ctx.fillRect(0, 0, w, h);

    // Subtle horizontal dB grid.
    ctx.font = '11px ui-monospace, SFMono-Regular, Consolas, monospace';
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (const db of [0, -20, -40, -60, -80]) {
      const y = padT + mapDbToY(db, plotH, minDb, maxDb);
      ctx.strokeStyle = "rgba(255,255,255,0.06)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();
      ctx.fillStyle = "#778196";
      ctx.fillText(`${db}`, padL - 8, y);
    }

    // Frequency axis labels.
    const ticks =
      scale === "log"
        ? [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]
        : [0, 2500, 5000, 7500, 10000, 12500, 15000, 17500, 20000];
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (const f of ticks) {
      if (f < minHz || f > maxHz) continue;
      const x = padL + mapFreqToX(f, plotW, minHz, maxHz, scale);
      ctx.fillStyle = "#778196";
      const label = f >= 1000 ? `${f / 1000}k` : `${f}`;
      ctx.fillText(label, x, padT + plotH + 8);
    }

    // Octave marker lines for A or C in the active tuning.
    const markers = octaveMarkers(targetA4Hz, markerNote, minHz, maxHz);
    ctx.textAlign = "center";
    for (const m of markers) {
      const x = padL + mapFreqToX(m.hz, plotW, minHz, maxHz, scale);
      const isPrimary = m.octave === 4;
      ctx.strokeStyle = isPrimary
        ? (enabled ? "rgba(240,179,84,0.85)" : "rgba(158,167,184,0.5)")
        : "rgba(240,179,84,0.28)";
      ctx.lineWidth = isPrimary ? 1.5 : 1;
      ctx.setLineDash(isPrimary ? [] : [4, 5]);
      ctx.beginPath();
      ctx.moveTo(x, padT);
      ctx.lineTo(x, padT + plotH);
      ctx.stroke();
      ctx.setLineDash([]);

      // Avoid crowding labels on linear scale near low frequencies.
      if (scale === "log" || isPrimary || m.octave >= 5) {
        ctx.fillStyle = isPrimary ? "#f0b354" : "#9ea7b8";
        ctx.font = isPrimary
          ? '600 11px ui-monospace, SFMono-Regular, Consolas, monospace'
          : '10px ui-monospace, SFMono-Regular, Consolas, monospace';
        ctx.textBaseline = "bottom";
        ctx.fillText(m.label, x, padT - 15);
        ctx.fillStyle = isPrimary ? "#f0b354" : "#6b7488";
        ctx.fillText(`${formatHz(m.hz)}`, x, padT - 3);
      }
    }

    const binHz = sampleRate / fftSize;

    // Helper to trace a spectrum curve.
    function traceBins(bins, closeFill) {
      ctx.beginPath();
      let started = false;
      const stride = Math.max(1, Math.floor(bins.length / (plotW * 1.5)));
      for (let i = 1; i < bins.length; i += stride) {
        const freq = i * binHz;
        if (freq < minHz) continue;
        if (freq > maxHz) break;
        const x = padL + mapFreqToX(freq, plotW, minHz, maxHz, scale);
        const y = padT + mapDbToY(bins[i], plotH, minDb, maxDb);
        if (!started) {
          if (closeFill) ctx.moveTo(x, padT + plotH);
          else ctx.moveTo(x, y);
          ctx.lineTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      if (started && closeFill) {
        ctx.lineTo(padL + plotW, padT + plotH);
        ctx.closePath();
      }
      return started;
    }

    // Optional original (dry) ghost overlay.
    if (showGhost && dryBins && dryBins.length > 4) {
      if (traceBins(dryBins, false)) {
        ctx.strokeStyle = "rgba(76,201,240,0.45)";
        ctx.lineWidth = 1.25;
        ctx.stroke();
      }
    }

    // Active spectrum trace + area fill.
    let peak = null;
    if (wetBins && wetBins.length > 4) {
      if (!peakHoldDb || peakHoldDb.length !== wetBins.length) {
        peakHoldDb = new Float32Array(wetBins.length).fill(minDb);
      }
      for (let i = 0; i < wetBins.length; i += 1) {
        peakHoldDb[i] = Math.max(wetBins[i], peakHoldDb[i] - 0.16);
      }

      if (showPeakHold) {
        if (traceBins(peakHoldDb, false)) {
          ctx.strokeStyle = enabled ? "rgba(240,179,84,0.28)" : "rgba(158,167,184,0.22)";
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }

      const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
      if (enabled) {
        grad.addColorStop(0, "rgba(240,179,84,0.34)");
        grad.addColorStop(1, "rgba(240,179,84,0.02)");
      } else {
        grad.addColorStop(0, "rgba(158,167,184,0.26)");
        grad.addColorStop(1, "rgba(158,167,184,0.02)");
      }

      if (traceBins(wetBins, true)) {
        ctx.fillStyle = grad;
        ctx.fill();
      }
      if (traceBins(wetBins, false)) {
        ctx.strokeStyle = enabled ? "#f0b354" : "#9ea7b8";
        ctx.lineWidth = 1.8;
        ctx.stroke();
      }

      peak = detectPeakHz(wetBins, sampleRate, fftSize);
      if (peak) {
        const px = padL + mapFreqToX(peak.hz, plotW, minHz, maxHz, scale);
        const py = padT + mapDbToY(peak.db, plotH, minDb, maxDb);
        ctx.fillStyle = enabled ? "#f0b354" : "#9ea7b8";
        ctx.beginPath();
        ctx.arc(px, py, 3.5, 0, Math.PI * 2);
        ctx.fill();
      }

      drawMini(wetBins, enabled, "#f0b354");
    } else {
      // Quiet idle baseline message.
      ctx.fillStyle = "#6b7488";
      ctx.font = '13px system-ui, -apple-system, Segoe UI, sans-serif';
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(
        "Play the test tone, drop an audio file, or capture tab audio to see live spectrum",
        padL + plotW / 2,
        padT + plotH / 2
      );
      drawMini(null, enabled, "#f0b354");
    }

    const dryPeak = dryBins ? detectPeakHz(dryBins, sampleRate, fftSize) : null;
    const shiftCents = peak && dryPeak ? centsBetween(peak.hz, dryPeak.hz) : null;
    return { peak, dryPeak, shiftCents, size: lastSize };
  }

  return { render, resetPeakHold };
}
