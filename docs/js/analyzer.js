// HiDPI Dual IN/OUT Spectrum Analyzer with Overlay, Split, and Delta views,
// optional WebGL2 GPU capability probe, FPS cap / DPR scaling, and A/C octave markers.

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

export function probeWebGpuInfo() {
  try {
    const c = document.createElement("canvas");
    const gl = c.getContext("webgl2") || c.getContext("webgl");
    if (!gl) return { webgl: false, renderer: "Canvas 2D (CPU)" };
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const name = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : "WebGL Accelerated GPU";
    return { webgl: true, renderer: name };
  } catch {
    return { webgl: false, renderer: "Canvas 2D (CPU)" };
  }
}

export function createSpectrumRenderer(canvas, miniCanvas) {
  const ctx = canvas.getContext("2d");
  const miniCtx = miniCanvas ? miniCanvas.getContext("2d") : null;
  let peakHoldDb = null;
  let lastSize = { w: 0, h: 0, dpr: 1 };

  function syncCanvasSize(el, fallbackW, fallbackH, dprCap = 2) {
    const rect = el.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, Math.max(1, dprCap));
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

  function drawMini(dbBins, enabled, activeColor, dprCap = 2) {
    if (!miniCtx || !miniCanvas) return;
    const { w, h, dpr } = syncCanvasSize(miniCanvas, 220, 220, dprCap);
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
      const frac = i / (bars - 1);
      const bin = Math.min(dbBins.length - 1, Math.max(1, Math.round(Math.pow(dbBins.length * 0.45, frac))));
      const norm = Math.max(0, Math.min(1, (dbBins[bin] + 92) / 72));
      const bh = norm * maxBarH;
      miniCtx.fillRect(startX + i * step, midY - bh, barW, bh);
    }
    miniCtx.globalAlpha = 1;
  }

  function drawGridAndMarkers(plotX, plotY, plotW, plotH, {
    sampleRate, targetA4Hz, markerNote, scale, enabled, showLabels = true, title = "", titleColor = "#9ea7b8",
  }) {
    const minHz = 20;
    const maxHz = Math.min(20000, sampleRate * 0.49);
    const minDb = -92;
    const maxDb = 0;

    ctx.font = "10.5px ui-monospace, SFMono-Regular, Consolas, monospace";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (const db of [0, -24, -48, -72]) {
      const y = plotY + mapDbToY(db, plotH, minDb, maxDb);
      ctx.strokeStyle = "rgba(255,255,255,0.06)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(plotX, y);
      ctx.lineTo(plotX + plotW, y);
      ctx.stroke();
      ctx.fillStyle = "#778196";
      ctx.fillText(`${db}`, plotX - 7, y);
    }

    if (showLabels) {
      const ticks =
        scale === "log"
          ? [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]
          : [0, 2500, 5000, 7500, 10000, 12500, 15000, 17500, 20000];
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (const f of ticks) {
        if (f < minHz || f > maxHz) continue;
        const x = plotX + mapFreqToX(f, plotW, minHz, maxHz, scale);
        ctx.fillStyle = "#778196";
        ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, x, plotY + plotH + 6);
      }
    }

    const markers = octaveMarkers(targetA4Hz, markerNote, minHz, maxHz);
    ctx.textAlign = "center";
    for (const m of markers) {
      const x = plotX + mapFreqToX(m.hz, plotW, minHz, maxHz, scale);
      const isPrimary = m.octave === 4;
      ctx.strokeStyle = isPrimary
        ? (enabled ? "rgba(240,179,84,0.85)" : "rgba(158,167,184,0.5)")
        : "rgba(240,179,84,0.22)";
      ctx.lineWidth = isPrimary ? 1.4 : 1;
      ctx.setLineDash(isPrimary ? [] : [4, 5]);
      ctx.beginPath();
      ctx.moveTo(x, plotY);
      ctx.lineTo(x, plotY + plotH);
      ctx.stroke();
      ctx.setLineDash([]);

      if (showLabels && (scale === "log" || isPrimary || m.octave >= 5)) {
        ctx.fillStyle = isPrimary ? "#f0b354" : "#8d96a8";
        ctx.font = isPrimary
          ? "600 10.5px ui-monospace, SFMono-Regular, Consolas, monospace"
          : "10px ui-monospace, SFMono-Regular, Consolas, monospace";
        ctx.textBaseline = "bottom";
        ctx.fillText(m.label, x, plotY - 14);
        ctx.fillStyle = isPrimary ? "#f0b354" : "#677185";
        ctx.fillText(`${formatHz(m.hz)}`, x, plotY - 2);
      }
    }

    if (title) {
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.font = "700 10.5px ui-monospace, SFMono-Regular, Consolas, monospace";
      ctx.fillStyle = titleColor;
      ctx.fillText(title, plotX + 8, plotY + 6);
    }
    return { minHz, maxHz, minDb, maxDb };
  }

  function traceCurve(bins, plotX, plotY, plotW, plotH, sampleRate, fftSize, scale, closeFill, bounds) {
    const binHz = sampleRate / fftSize;
    ctx.beginPath();
    let started = false;
    const stride = Math.max(1, Math.floor(bins.length / (plotW * 1.5)));
    for (let i = 1; i < bins.length; i += stride) {
      const freq = i * binHz;
      if (freq < bounds.minHz) continue;
      if (freq > bounds.maxHz) break;
      const x = plotX + mapFreqToX(freq, plotW, bounds.minHz, bounds.maxHz, scale);
      const y = plotY + mapDbToY(bins[i], plotH, bounds.minDb, bounds.maxDb);
      if (!started) {
        ctx.moveTo(x, closeFill ? plotY + plotH : y);
        ctx.lineTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    if (started && closeFill) {
      ctx.lineTo(plotX + plotW, plotY + plotH);
      ctx.closePath();
    }
    return started;
  }

  function paintPeakDot(peak, plotX, plotY, plotW, plotH, scale, bounds, color) {
    if (!peak) return;
    const px = plotX + mapFreqToX(peak.hz, plotW, bounds.minHz, bounds.maxHz, scale);
    const py = plotY + mapDbToY(peak.db, plotH, bounds.minDb, bounds.maxDb);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(px, py, 3.6, 0, Math.PI * 2);
    ctx.fill();
  }

  function render({
    wetBins,
    dryBins,
    sampleRate = 48000,
    fftSize = 4096,
    targetA4Hz = 432,
    markerNote = "A",
    scale = "log",
    viewMode = "overlay", // "overlay" | "split" | "delta"
    enabled = true,
    showPeakHold = true,
    showGhost = true,
    dprCap = 2,
    decayRate = 0.16,
  }) {
    const size = syncCanvasSize(canvas, 760, 360, dprCap);
    lastSize = size;
    const { w, h, dpr } = size;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = "#0e1016";
    ctx.fillRect(0, 0, w, h);

    const padL = 40;
    const padR = 14;
    const plotW = Math.max(40, w - padL - padR);
    const activeColor = enabled ? "#f0b354" : "#9ea7b8";
    const inColor = "#4cc9f0";

    const peak = wetBins ? detectPeakHz(wetBins, sampleRate, fftSize) : null;
    const dryPeak = dryBins ? detectPeakHz(dryBins, sampleRate, fftSize) : null;
    const shiftCents = peak && dryPeak ? centsBetween(peak.hz, dryPeak.hz) : null;

    if (wetBins && wetBins.length > 4) {
      if (!peakHoldDb || peakHoldDb.length !== wetBins.length) {
        peakHoldDb = new Float32Array(wetBins.length).fill(-92);
      }
      for (let i = 0; i < wetBins.length; i += 1) {
        peakHoldDb[i] = Math.max(wetBins[i], peakHoldDb[i] - decayRate);
      }
    }

    if (viewMode === "split") {
      const gap = 22;
      const topY = 34;
      const bandH = Math.max(60, Math.floor((h - topY - 28 - gap) / 2));
      const botY = topY + bandH + gap;

      // Top lane: INPUT (440 Hz reference source, cyan)
      const bIn = drawGridAndMarkers(padL, topY, plotW, bandH, {
        sampleRate, targetA4Hz: 440, markerNote, scale, enabled: true, showLabels: false,
        title: dryPeak ? `IN · ${formatHz(dryPeak.hz)} Hz (${dryPeak.db.toFixed(1)} dB)` : "IN (ORIGINAL)",
        titleColor: inColor,
      });
      // Bottom lane: OUTPUT (retuned signal, amber)
      const bOut = drawGridAndMarkers(padL, botY, plotW, bandH, {
        sampleRate, targetA4Hz, markerNote, scale, enabled, showLabels: true,
        title: peak ? `OUT · ${formatHz(peak.hz)} Hz (${peak.db.toFixed(1)} dB)` : `OUT (A4 = ${formatHz(targetA4Hz)} Hz)`,
        titleColor: activeColor,
      });

      // Divider rule
      ctx.strokeStyle = "rgba(255,255,255,0.12)";
      ctx.beginPath();
      ctx.moveTo(padL, topY + bandH + gap / 2);
      ctx.lineTo(padL + plotW, topY + bandH + gap / 2);
      ctx.stroke();

      if (dryBins && dryBins.length > 4) {
        const gIn = ctx.createLinearGradient(0, topY, 0, topY + bandH);
        gIn.addColorStop(0, "rgba(76,201,240,0.32)");
        gIn.addColorStop(1, "rgba(76,201,240,0.03)");
        if (traceCurve(dryBins, padL, topY, plotW, bandH, sampleRate, fftSize, scale, true, bIn)) {
          ctx.fillStyle = gIn; ctx.fill();
        }
        if (traceCurve(dryBins, padL, topY, plotW, bandH, sampleRate, fftSize, scale, false, bIn)) {
          ctx.strokeStyle = inColor; ctx.lineWidth = 1.6; ctx.stroke();
        }
        paintPeakDot(dryPeak, padL, topY, plotW, bandH, scale, bIn, inColor);
      }

      if (wetBins && wetBins.length > 4) {
        const gOut = ctx.createLinearGradient(0, botY, 0, botY + bandH);
        gOut.addColorStop(0, enabled ? "rgba(240,179,84,0.34)" : "rgba(158,167,184,0.25)");
        gOut.addColorStop(1, "rgba(240,179,84,0.03)");
        if (traceCurve(wetBins, padL, botY, plotW, bandH, sampleRate, fftSize, scale, true, bOut)) {
          ctx.fillStyle = gOut; ctx.fill();
        }
        if (traceCurve(wetBins, padL, botY, plotW, bandH, sampleRate, fftSize, scale, false, bOut)) {
          ctx.strokeStyle = activeColor; ctx.lineWidth = 1.7; ctx.stroke();
        }
        paintPeakDot(peak, padL, botY, plotW, bandH, scale, bOut, activeColor);
      } else {
        ctx.fillStyle = "#6b7488";
        ctx.font = "12.5px system-ui, -apple-system, Segoe UI, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("Start a test tone, audio file, or capture to compare IN vs OUT frequencies", padL + plotW / 2, topY + bandH + gap / 2);
      }
      drawMini(wetBins, enabled, activeColor, dprCap);
      return { peak, dryPeak, shiftCents, size: lastSize };
    }

    const padT = 36;
    const padB = 26;
    const plotH = Math.max(60, h - padT - padB);
    const bounds = drawGridAndMarkers(padL, padT, plotW, plotH, {
      sampleRate, targetA4Hz, markerNote, scale, enabled, showLabels: true,
      title: viewMode === "delta" ? "DELTA (OUT − IN dB)" : "",
      titleColor: "#9ea7b8",
    });

    if (viewMode === "delta") {
      // Midline at 0 dB delta; positive (amber) = energy shifted here, negative (cyan) = shifted away.
      const midY = padT + plotH / 2;
      ctx.strokeStyle = "rgba(255,255,255,0.22)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, midY);
      ctx.lineTo(padL + plotW, midY);
      ctx.stroke();

      if (wetBins && dryBins && wetBins.length === dryBins.length) {
        const binHz = sampleRate / fftSize;
        const stride = Math.max(1, Math.floor(wetBins.length / (plotW * 1.5)));
        ctx.lineWidth = 1.6;
        for (let i = 1; i < wetBins.length; i += stride) {
          const freq = i * binHz;
          if (freq < bounds.minHz) continue;
          if (freq > bounds.maxHz) break;
          const diff = Math.max(-40, Math.min(40, wetBins[i] - dryBins[i]));
          if (Math.abs(diff) < 0.8) continue;
          const x = padL + mapFreqToX(freq, plotW, bounds.minHz, bounds.maxHz, scale);
          const y = midY - (diff / 40) * (plotH * 0.46);
          ctx.strokeStyle = diff > 0 ? "rgba(240,179,84,0.85)" : "rgba(76,201,240,0.75)";
          ctx.beginPath();
          ctx.moveTo(x, midY);
          ctx.lineTo(x, y);
          ctx.stroke();
        }
      } else {
        ctx.fillStyle = "#6b7488";
        ctx.font = "12.5px system-ui, -apple-system, Segoe UI, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("Play audio to visualize where energy shifted (cyan = left, amber = landed)", padL + plotW / 2, midY);
      }
      drawMini(wetBins, enabled, activeColor, dprCap);
      return { peak, dryPeak, shiftCents, size: lastSize };
    }

    // Default: Overlay view.
    if (showGhost && dryBins && dryBins.length > 4) {
      if (traceCurve(dryBins, padL, padT, plotW, plotH, sampleRate, fftSize, scale, false, bounds)) {
        ctx.strokeStyle = "rgba(76,201,240,0.68)";
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }
      paintPeakDot(dryPeak, padL, padT, plotW, plotH, scale, bounds, inColor);
    }

    if (wetBins && wetBins.length > 4) {
      if (showPeakHold && peakHoldDb) {
        if (traceCurve(peakHoldDb, padL, padT, plotW, plotH, sampleRate, fftSize, scale, false, bounds)) {
          ctx.strokeStyle = enabled ? "rgba(240,179,84,0.28)" : "rgba(158,167,184,0.22)";
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }

      const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
      grad.addColorStop(0, enabled ? "rgba(240,179,84,0.34)" : "rgba(158,167,184,0.26)");
      grad.addColorStop(1, "rgba(240,179,84,0.02)");
      if (traceCurve(wetBins, padL, padT, plotW, plotH, sampleRate, fftSize, scale, true, bounds)) {
        ctx.fillStyle = grad;
        ctx.fill();
      }
      if (traceCurve(wetBins, padL, padT, plotW, plotH, sampleRate, fftSize, scale, false, bounds)) {
        ctx.strokeStyle = activeColor;
        ctx.lineWidth = 1.8;
        ctx.stroke();
      }
      paintPeakDot(peak, padL, padT, plotW, plotH, scale, bounds, activeColor);
      drawMini(wetBins, enabled, activeColor, dprCap);
    } else {
      ctx.fillStyle = "#6b7488";
      ctx.font = "13px system-ui, -apple-system, Segoe UI, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(
        "Play a test tone, drop an audio file, or select an input device to inspect IN vs OUT frequencies",
        padL + plotW / 2,
        padT + plotH / 2
      );
      drawMini(null, enabled, activeColor, dprCap);
    }

    return { peak, dryPeak, shiftCents, size: lastSize };
  }

  return { render, resetPeakHold };
}
