// HiDPI Dual IN/OUT Spectrum Analyzer with:
//   1. Real WebGL2 GPU fragment-shader curve/fill renderer (zero-CPU fullscreen quad)
//   2. Crisp Canvas 2D axes, octave markers, peak dots, and CPU fallback
//   3. Overlay, Split IN/OUT, and Delta views + FPS cap / DPR scaling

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
    const gl = c.getContext("webgl2");
    if (!gl) return { webgl: false, webgl2: false, renderer: "Canvas 2D (CPU)" };
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const name = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : "WebGL2 GPU";
    return { webgl: true, webgl2: true, renderer: name };
  } catch {
    return { webgl: false, webgl2: false, renderer: "Canvas 2D (CPU)" };
  }
}

const VERT_SRC = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;

uniform sampler2D uSpec; // row 0 = wet (OUT), row 1 = dry (IN), values normalized [0..1]
uniform vec2 uSize;
uniform vec4 uPlot;      // x, y, w, h in UV (origin bottom-left)
uniform float uMinHz;
uniform float uMaxHz;
uniform float uSampleRate;
uniform int uLinear;     // 0 = log, 1 = linear
uniform int uViewMode;   // 0 = overlay, 1 = split, 2 = delta
uniform float uEnabled;
uniform float uPlotGapUv;

float uvToFreq(float fx) {
  if (uLinear == 1) {
    return mix(uMinHz, uMaxHz, fx);
  }
  float lMin = log(uMinHz);
  float lMax = log(uMaxHz);
  return exp(mix(lMin, lMax, fx));
}

float sampleNormDb(float row, float freq) {
  float nyq = uSampleRate * 0.5;
  float u = clamp(freq / nyq, 0.0, 1.0);
  return texture(uSpec, vec2(u, row)).r;
}

void main() {
  vec2 p = vUv;
  if (p.x < uPlot.x || p.x > uPlot.x + uPlot.z || p.y < uPlot.y || p.y > uPlot.y + uPlot.w) {
    outColor = vec4(0.0);
    return;
  }

  float fx = (p.x - uPlot.x) / max(1e-5, uPlot.z);
  float fy = (p.y - uPlot.y) / max(1e-5, uPlot.w);
  float freq = uvToFreq(fx);

  float wet = sampleNormDb(0.25, freq);
  float dry = sampleNormDb(0.75, freq);

  vec3 colOut = mix(vec3(0.62, 0.65, 0.72), vec3(0.941, 0.702, 0.329), uEnabled);
  vec3 colIn = vec3(0.298, 0.788, 0.941);
  vec3 col = vec3(0.0);
  float alpha = 0.0;

  if (uViewMode == 0) {
    // Overlay: amber filled OUT + crisp cyan IN line.
    if (fy <= wet) {
      float fillGrad = smoothstep(0.0, max(0.05, wet), fy);
      col = colOut;
      alpha = mix(0.04, 0.36, fillGrad);
    }
    float distOut = abs(fy - wet) * uPlot.w * uSize.y;
    float edgeOut = 1.0 - smoothstep(0.0, 2.2, distOut);
    col = mix(col, colOut, edgeOut);
    alpha = max(alpha, edgeOut * 0.95);

    float distIn = abs(fy - dry) * uPlot.w * uSize.y;
    float edgeIn = 1.0 - smoothstep(0.0, 1.9, distIn);
    col = mix(col, colIn, edgeIn * 0.85);
    alpha = max(alpha, edgeIn * 0.80);
  } else if (uViewMode == 1) {
    // Split IN (top half) / OUT (bottom half).
    float gap = uPlotGapUv / max(1e-5, uPlot.w);
    float band = (1.0 - gap) * 0.5;
    if (fy >= band + gap) {
      float ly = (fy - (band + gap)) / max(1e-5, band);
      if (ly <= dry) {
        col = colIn;
        alpha = mix(0.04, 0.34, smoothstep(0.0, max(0.05, dry), ly));
      }
      float d = abs(ly - dry) * band * uPlot.w * uSize.y;
      float e = 1.0 - smoothstep(0.0, 2.0, d);
      col = mix(col, colIn, e);
      alpha = max(alpha, e * 0.95);
    } else if (fy <= band) {
      float ly = fy / max(1e-5, band);
      if (ly <= wet) {
        col = colOut;
        alpha = mix(0.04, 0.36, smoothstep(0.0, max(0.05, wet), ly));
      }
      float d = abs(ly - wet) * band * uPlot.w * uSize.y;
      float e = 1.0 - smoothstep(0.0, 2.2, d);
      col = mix(col, colOut, e);
      alpha = max(alpha, e * 0.95);
    }
  } else {
    // Delta view: OUT - IN around center line 0.5.
    float diff = clamp((wet - dry) * 2.2, -0.48, 0.48);
    float target = 0.5 + diff;
    if (diff >= 0.0 && fy >= 0.5 && fy <= target) {
      col = colOut;
      alpha = 0.72;
    } else if (diff < 0.0 && fy <= 0.5 && fy >= target) {
      col = colIn;
      alpha = 0.68;
    }
  }

  outColor = vec4(col, alpha);
}`;

function createWebGlSpectrumLayer(hostCanvas) {
  const parent = hostCanvas.parentElement;
  if (!parent) return null;
  const glCanvas = document.createElement("canvas");
  glCanvas.className = "spectrum-gl-layer";
  glCanvas.setAttribute("aria-hidden", "true");
  parent.insertBefore(glCanvas, hostCanvas);

  let gl = null;
  try {
    gl = glCanvas.getContext("webgl2", { alpha: true, antialias: false, premultipliedAlpha: false });
  } catch {
    glCanvas.remove();
    return null;
  }
  if (!gl) {
    glCanvas.remove();
    return null;
  }

  const compile = (type, src) => {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  };
  const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
  const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
  if (!vs || !fs) {
    glCanvas.remove();
    return null;
  }
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    glCanvas.remove();
    return null;
  }

  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const vbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, "aPos");
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  let texWidth = 0;
  let texBytes = null;
  let contextLost = false;
  glCanvas.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    contextLost = true;
  });
  glCanvas.addEventListener("webglcontextrestored", () => {
    contextLost = false;
  });

  const uniforms = {
    spec: gl.getUniformLocation(prog, "uSpec"),
    size: gl.getUniformLocation(prog, "uSize"),
    plot: gl.getUniformLocation(prog, "uPlot"),
    minHz: gl.getUniformLocation(prog, "uMinHz"),
    maxHz: gl.getUniformLocation(prog, "uMaxHz"),
    sr: gl.getUniformLocation(prog, "uSampleRate"),
    linear: gl.getUniformLocation(prog, "uLinear"),
    viewMode: gl.getUniformLocation(prog, "uViewMode"),
    enabled: gl.getUniformLocation(prog, "uEnabled"),
    gapUv: gl.getUniformLocation(prog, "uPlotGapUv"),
  };

  function hide() {
    glCanvas.style.display = "none";
  }

  function draw({ w, h, dpr, plotX, plotY, plotW, plotH, wetBins, dryBins, sampleRate, minHz, maxHz, scale, viewMode, enabled, gapPx }) {
    if (contextLost || !wetBins || wetBins.length < 4) {
      hide();
      return false;
    }
    glCanvas.style.display = "block";
    const pw = Math.max(1, Math.round(w * dpr));
    const ph = Math.max(1, Math.round(h * dpr));
    if (glCanvas.width !== pw || glCanvas.height !== ph) {
      glCanvas.width = pw;
      glCanvas.height = ph;
    }

    const bins = wetBins.length;
    if (bins !== texWidth) {
      texWidth = bins;
      texBytes = new Uint8Array(bins * 2);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, bins, 2, 0, gl.RED, gl.UNSIGNED_BYTE, texBytes);
    }
    for (let i = 0; i < bins; i += 1) {
      const wn = Math.max(0, Math.min(1, (wetBins[i] + 92) / 92));
      const dn = dryBins ? Math.max(0, Math.min(1, (dryBins[i] + 92) / 92)) : 0;
      texBytes[i] = Math.round(wn * 255);
      texBytes[bins + i] = Math.round(dn * 255);
    }

    gl.viewport(0, 0, pw, ph);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(prog);
    gl.bindVertexArray(vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, bins, 2, gl.RED, gl.UNSIGNED_BYTE, texBytes);

    gl.uniform1i(uniforms.spec, 0);
    gl.uniform2f(uniforms.size, w, h);
    // Flip Y from top-left canvas coords to bottom-left WebGL UV coords.
    const uvY = 1 - (plotY + plotH) / h;
    gl.uniform4f(uniforms.plot, plotX / w, uvY, plotW / w, plotH / h);
    gl.uniform1f(uniforms.minHz, minHz);
    gl.uniform1f(uniforms.maxHz, maxHz);
    gl.uniform1f(uniforms.sr, sampleRate);
    gl.uniform1i(uniforms.linear, scale === "linear" ? 1 : 0);
    gl.uniform1i(uniforms.viewMode, viewMode === "split" ? 1 : (viewMode === "delta" ? 2 : 0));
    gl.uniform1f(uniforms.enabled, enabled ? 1.0 : 0.0);
    gl.uniform1f(uniforms.gapUv, gapPx / h);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    return true;
  }

  return { draw, hide };
}

export function createSpectrumRenderer(canvas, miniCanvas) {
  const ctx = canvas.getContext("2d");
  const miniCtx = miniCanvas ? miniCanvas.getContext("2d") : null;
  const glLayer = createWebGlSpectrumLayer(canvas);
  let peakHoldDb = null;
  let lastSize = { w: 0, h: 0, dpr: 1 };
  let activeBackend = "CPU 2D";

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
    viewMode = "overlay",
    gpuMode = "auto", // "auto" | "webgl" | "cpu"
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

    const padL = 40;
    const padR = 14;
    const plotW = Math.max(40, w - padL - padR);
    const activeColor = enabled ? "#f0b354" : "#9ea7b8";
    const inColor = "#4cc9f0";
    const minHz = 20;
    const maxHz = Math.min(20000, sampleRate * 0.49);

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

    const wantGl = Boolean(glLayer && gpuMode !== "cpu" && wetBins && wetBins.length > 4);
    const gapPx = 22;
    const glPlotY = viewMode === "split" ? 34 : 36;
    const glPlotH = viewMode === "split"
      ? Math.max(80, h - glPlotY - 28)
      : Math.max(60, h - glPlotY - 26);

    let usedGl = false;
    if (wantGl) {
      usedGl = glLayer.draw({
        w, h, dpr,
        plotX: padL, plotY: glPlotY, plotW, plotH: glPlotH,
        wetBins, dryBins: showGhost || viewMode !== "overlay" ? dryBins : null,
        sampleRate, minHz, maxHz, scale, viewMode, enabled, gapPx,
      });
    } else if (glLayer) {
      glLayer.hide();
    }
    activeBackend = usedGl ? "GPU WebGL2" : "CPU 2D";

    // When WebGL2 rendered the shader traces underneath, keep the 2D overlay canvas transparent.
    if (usedGl) {
      ctx.clearRect(0, 0, w, h);
    } else {
      ctx.fillStyle = "#0e1016";
      ctx.fillRect(0, 0, w, h);
    }

    if (viewMode === "split") {
      const topY = 34;
      const bandH = Math.max(60, Math.floor((h - topY - 28 - gapPx) / 2));
      const botY = topY + bandH + gapPx;
      const bIn = drawGridAndMarkers(padL, topY, plotW, bandH, {
        sampleRate, targetA4Hz: 440, markerNote, scale, enabled: true, showLabels: false,
        title: dryPeak ? `IN · ${formatHz(dryPeak.hz)} Hz (${dryPeak.db.toFixed(1)} dB)` : "IN (ORIGINAL)",
        titleColor: inColor,
      });
      const bOut = drawGridAndMarkers(padL, botY, plotW, bandH, {
        sampleRate, targetA4Hz, markerNote, scale, enabled, showLabels: true,
        title: peak ? `OUT · ${formatHz(peak.hz)} Hz (${peak.db.toFixed(1)} dB)` : `OUT (A4 = ${formatHz(targetA4Hz)} Hz)`,
        titleColor: activeColor,
      });
      ctx.strokeStyle = "rgba(255,255,255,0.12)";
      ctx.beginPath();
      ctx.moveTo(padL, topY + bandH + gapPx / 2);
      ctx.lineTo(padL + plotW, topY + bandH + gapPx / 2);
      ctx.stroke();

      if (!usedGl && dryBins && dryBins.length > 4) {
        const gIn = ctx.createLinearGradient(0, topY, 0, topY + bandH);
        gIn.addColorStop(0, "rgba(76,201,240,0.32)"); gIn.addColorStop(1, "rgba(76,201,240,0.03)");
        if (traceCurve(dryBins, padL, topY, plotW, bandH, sampleRate, fftSize, scale, true, bIn)) { ctx.fillStyle = gIn; ctx.fill(); }
        if (traceCurve(dryBins, padL, topY, plotW, bandH, sampleRate, fftSize, scale, false, bIn)) { ctx.strokeStyle = inColor; ctx.lineWidth = 1.6; ctx.stroke(); }
      }
      if (!usedGl && wetBins && wetBins.length > 4) {
        const gOut = ctx.createLinearGradient(0, botY, 0, botY + bandH);
        gOut.addColorStop(0, enabled ? "rgba(240,179,84,0.34)" : "rgba(158,167,184,0.25)"); gOut.addColorStop(1, "rgba(240,179,84,0.03)");
        if (traceCurve(wetBins, padL, botY, plotW, bandH, sampleRate, fftSize, scale, true, bOut)) { ctx.fillStyle = gOut; ctx.fill(); }
        if (traceCurve(wetBins, padL, botY, plotW, bandH, sampleRate, fftSize, scale, false, bOut)) { ctx.strokeStyle = activeColor; ctx.lineWidth = 1.7; ctx.stroke(); }
      }
      if (dryPeak) paintPeakDot(dryPeak, padL, topY, plotW, bandH, scale, bIn, inColor);
      if (peak) paintPeakDot(peak, padL, botY, plotW, bandH, scale, bOut, activeColor);
      if (!wetBins) {
        ctx.fillStyle = "#6b7488";
        ctx.font = "12.5px system-ui, -apple-system, Segoe UI, sans-serif";
        ctx.textAlign = "center"; ctx.textBaseline = "middle";
        ctx.fillText("Start a test tone, audio file, or capture to compare IN vs OUT frequencies", padL + plotW / 2, topY + bandH + gapPx / 2);
      }
      drawMini(wetBins, enabled, activeColor, dprCap);
      return { peak, dryPeak, shiftCents, size: lastSize, backend: activeBackend };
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
      const midY = padT + plotH / 2;
      ctx.strokeStyle = "rgba(255,255,255,0.22)";
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(padL, midY); ctx.lineTo(padL + plotW, midY); ctx.stroke();
      if (!usedGl && wetBins && dryBins && wetBins.length === dryBins.length) {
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
          ctx.beginPath(); ctx.moveTo(x, midY); ctx.lineTo(x, y); ctx.stroke();
        }
      } else if (!wetBins) {
        ctx.fillStyle = "#6b7488";
        ctx.font = "12.5px system-ui, -apple-system, Segoe UI, sans-serif";
        ctx.textAlign = "center"; ctx.textBaseline = "middle";
        ctx.fillText("Play audio to visualize where energy shifted (cyan = left, amber = landed)", padL + plotW / 2, midY);
      }
      drawMini(wetBins, enabled, activeColor, dprCap);
      return { peak, dryPeak, shiftCents, size: lastSize, backend: activeBackend };
    }

    // Overlay view.
    if (!usedGl && showGhost && dryBins && dryBins.length > 4) {
      if (traceCurve(dryBins, padL, padT, plotW, plotH, sampleRate, fftSize, scale, false, bounds)) {
        ctx.strokeStyle = "rgba(76,201,240,0.68)"; ctx.lineWidth = 1.4; ctx.stroke();
      }
    }
    if (wetBins && wetBins.length > 4) {
      if (showPeakHold && peakHoldDb) {
        if (traceCurve(peakHoldDb, padL, padT, plotW, plotH, sampleRate, fftSize, scale, false, bounds)) {
          ctx.strokeStyle = enabled ? "rgba(240,179,84,0.34)" : "rgba(158,167,184,0.22)";
          ctx.lineWidth = 1; ctx.stroke();
        }
      }
      if (!usedGl) {
        const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
        grad.addColorStop(0, enabled ? "rgba(240,179,84,0.34)" : "rgba(158,167,184,0.26)");
        grad.addColorStop(1, "rgba(240,179,84,0.02)");
        if (traceCurve(wetBins, padL, padT, plotW, plotH, sampleRate, fftSize, scale, true, bounds)) { ctx.fillStyle = grad; ctx.fill(); }
        if (traceCurve(wetBins, padL, padT, plotW, plotH, sampleRate, fftSize, scale, false, bounds)) { ctx.strokeStyle = activeColor; ctx.lineWidth = 1.8; ctx.stroke(); }
      }
      paintPeakDot(dryPeak, padL, padT, plotW, plotH, scale, bounds, inColor);
      paintPeakDot(peak, padL, padT, plotW, plotH, scale, bounds, activeColor);
      drawMini(wetBins, enabled, activeColor, dprCap);
    } else {
      ctx.fillStyle = "#6b7488";
      ctx.font = "13px system-ui, -apple-system, Segoe UI, sans-serif";
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText(
        "Play a test tone, drop an audio file, or select an input device to inspect IN vs OUT frequencies",
        padL + plotW / 2,
        padT + plotH / 2
      );
      drawMini(null, enabled, activeColor, dprCap);
    }

    return { peak, dryPeak, shiftCents, size: lastSize, backend: activeBackend };
  }

  return { render, resetPeakHold, getActiveBackend: () => activeBackend };
}
