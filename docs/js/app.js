// Main interactive controller for the retune Web Studio (zero build step, zero telemetry).

import { createAbxSession } from "./abx.js";
import { createSpectrumRenderer } from "./analyzer.js";
import { encodeWavBytes, retunePhaseVocoderChannel, retuneVarispeedChannel } from "./dsp.js";
import {
  PRESETS,
  a4ToC4,
  compensateRatioForClock,
  formatCents,
  formatHz,
  makeTuningSpec,
} from "./tuning.js";

const $ = (id) => document.getElementById(id);

const STORAGE_KEY = "retune.studio.prefs.v1";

function loadPrefs() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function savePrefs(state) {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        a4Hz: state.a4Hz,
        anchor: state.anchor,
        mode: state.mode,
        scale: state.scale,
        markerNote: state.markerNote,
        showPeakHold: state.showPeakHold,
        showGhost: state.showGhost,
        keepWarm: state.keepWarm,
        crossfadeMs: state.crossfadeMs,
        clockPpm: state.clockPpm,
      })
    );
  } catch {
    // Ignore storage quota/private-mode errors.
  }
}

const saved = loadPrefs();
const state = {
  a4Hz: Number.isFinite(saved.a4Hz) ? saved.a4Hz : 432,
  anchor: saved.anchor === "C4" ? "C4" : "A4",
  enabled: true,
  mode: ["vocoder", "grain", "tape"].includes(saved.mode) ? saved.mode : "vocoder",
  scale: saved.scale === "linear" ? "linear" : "log",
  markerNote: saved.markerNote === "C" ? "C" : "A",
  showPeakHold: saved.showPeakHold !== false,
  showGhost: saved.showGhost !== false,
  keepWarm: saved.keepWarm !== false,
  crossfadeMs: Number.isFinite(saved.crossfadeMs) ? saved.crossfadeMs : 20,
  clockPpm: Number.isFinite(saved.clockPpm) ? saved.clockPpm : 0,
  sourceKind: "none", // "none" | "tone" | "file" | "capture"
  toneType: "chord", // "sine" | "chord" | "sweep" | "pink"
  fileBuffer: null,
  fileName: "",
  filePaused: true,
  fileOffset: 0,
  fileStartTime: 0,
  exportBitDepth: 24,
  activeOsTab: detectUserOsTab(),
  abxActiveChoice: null,
};

function detectUserOsTab() {
  const ua = (navigator.userAgent || "").toLowerCase();
  if (ua.includes("win")) return "windows";
  if (ua.includes("mac")) return "macos";
  return "linux";
}

// Web Audio graph handles.
let audioCtx = null;
let workletNode = null;
let workletReady = false;
let dryAnalyser = null;
let wetAnalyser = null;
let masterGain = null;
let activeSourceNodes = [];
let captureStream = null;
let fileSourceNode = null;
let fileAbxTimer = null;

const wetFreqData = new Float32Array(4096);
const dryFreqData = new Float32Array(4096);
let rafId = null;

const abx = createAbxSession();
const spectrum = createSpectrumRenderer($("spectrumCanvas"), $("miniSpectrumCanvas"));

function getEffectiveSpec() {
  return makeTuningSpec(state.a4Hz, "A4", 440);
}

function getCompensatedRatio(targetA4 = state.a4Hz) {
  const spec = makeTuningSpec(targetA4, "A4", 440);
  return compensateRatioForClock(spec.ratio, state.clockPpm);
}

function setStatus(message, kind = "info") {
  const el = $("statusLine");
  el.textContent = message;
  el.dataset.kind = kind;
}

async function ensureAudioGraph() {
  if (!audioCtx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      throw new Error("Web Audio API is not supported in this browser.");
    }
    audioCtx = new AudioCtx({ latencyHint: "interactive" });
    dryAnalyser = audioCtx.createAnalyser();
    dryAnalyser.fftSize = 8192;
    dryAnalyser.smoothingTimeConstant = 0.65;
    wetAnalyser = audioCtx.createAnalyser();
    wetAnalyser.fftSize = 8192;
    wetAnalyser.smoothingTimeConstant = 0.65;
    masterGain = audioCtx.createGain();
    masterGain.gain.value = 0.85;
    wetAnalyser.connect(masterGain);
    masterGain.connect(audioCtx.destination);
    $("telemetryRate").textContent = `${audioCtx.sampleRate.toLocaleString()} Hz`;
  }
  if (audioCtx.state === "suspended") {
    await audioCtx.resume();
  }
  if (!workletReady && audioCtx.audioWorklet) {
    try {
      await audioCtx.audioWorklet.addModule("./js/worklet-processor.js");
      workletNode = new AudioWorkletNode(audioCtx, "retune-processor", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      workletNode.connect(wetAnalyser);
      workletReady = true;
      pushWorkletParams();
    } catch (err) {
      console.warn("AudioWorklet unavailable, falling back to direct/playbackRate mode:", err);
      dryAnalyser.connect(wetAnalyser);
      setStatus("AudioWorklet unavailable on this origin; serve via http(s) for live phase-vocoder.", "warn");
    }
  }
  return audioCtx;
}

function pushWorkletParams(overrideA4 = null, overrideEnabled = null) {
  const ratio = getCompensatedRatio(overrideA4 === null ? state.a4Hz : overrideA4);
  const en = overrideEnabled === null ? state.enabled : overrideEnabled;
  if (workletNode) {
    workletNode.port.postMessage({
      ratio,
      enabled: en,
      keepWarm: state.keepWarm,
      mode: state.mode === "tape" ? "grain" : state.mode,
      crossfadeMs: state.crossfadeMs,
    });
  }
  // True varispeed on decoded file playback uses native playbackRate for zero phase artifacts.
  if (fileSourceNode && state.mode === "tape") {
    fileSourceNode.playbackRate.setTargetAtTime(en ? ratio : 1.0, audioCtx.currentTime, 0.015);
  } else if (fileSourceNode) {
    fileSourceNode.playbackRate.setTargetAtTime(1.0, audioCtx.currentTime, 0.015);
  }
}

function stopCurrentSource() {
  for (const node of activeSourceNodes) {
    try {
      if (typeof node.stop === "function") node.stop();
    } catch {
      // Already stopped.
    }
    try {
      node.disconnect();
    } catch {
      // Already disconnected.
    }
  }
  activeSourceNodes = [];
  fileSourceNode = null;
  if (captureStream) {
    for (const track of captureStream.getTracks()) track.stop();
    captureStream = null;
  }
  if (fileAbxTimer) {
    clearTimeout(fileAbxTimer);
    fileAbxTimer = null;
  }
  state.sourceKind = "none";
  state.filePaused = true;
  updateSourceButtons();
}

function connectSourceNode(node) {
  node.connect(dryAnalyser);
  if (workletNode) {
    node.connect(workletNode);
  } else if (state.mode !== "tape") {
    node.connect(wetAnalyser);
  } else {
    node.connect(wetAnalyser);
  }
  activeSourceNodes.push(node);
}

async function startTestTone(toneType = state.toneType) {
  state.toneType = toneType;
  await ensureAudioGraph();
  stopCurrentSource();
  const now = audioCtx.currentTime;
  const gain = audioCtx.createGain();
  gain.gain.setValueAtTime(0.001, now);
  gain.gain.exponentialRampToValueAtTime(0.28, now + 0.04);
  connectSourceNode(gain);

  if (toneType === "sine") {
    const osc = audioCtx.createOscillator();
    osc.type = "sine";
    osc.frequency.value = 440;
    osc.connect(gain);
    osc.start(now);
    activeSourceNodes.push(osc);
  } else if (toneType === "chord") {
    // Rich A-major triad with gentle harmonic overtones so tuning warmth/shift is unmistakable.
    const freqs = [220, 277.1826, 329.6276, 440, 554.3653];
    freqs.forEach((f, idx) => {
      const osc = audioCtx.createOscillator();
      osc.type = idx < 2 ? "triangle" : "sine";
      osc.frequency.value = f;
      const g = audioCtx.createGain();
      g.gain.value = idx === 3 ? 0.36 : 0.22;
      osc.connect(g);
      g.connect(gain);
      osc.start(now);
      activeSourceNodes.push(osc, g);
    });
  } else if (toneType === "sweep") {
    const osc = audioCtx.createOscillator();
    osc.type = "sawtooth";
    const filter = audioCtx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = 2800;
    osc.frequency.setValueAtTime(110, now);
    // Gentle looping LFO feel via repeated exponential sweeps.
    const lfo = audioCtx.createOscillator();
    const lfoGain = audioCtx.createGain();
    lfo.frequency.value = 0.14;
    lfoGain.gain.value = 330;
    osc.frequency.value = 440;
    lfo.connect(lfoGain);
    lfoGain.connect(osc.frequency);
    osc.connect(filter);
    filter.connect(gain);
    osc.start(now);
    lfo.start(now);
    activeSourceNodes.push(osc, filter, lfo, lfoGain);
  } else {
    // Pink noise buffer (Paul Kellet filter).
    const len = audioCtx.sampleRate * 3;
    const buf = audioCtx.createBuffer(2, len, audioCtx.sampleRate);
    for (let ch = 0; ch < 2; ch += 1) {
      const data = buf.getChannelData(ch);
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
      for (let i = 0; i < len; i += 1) {
        const white = Math.random() * 2 - 1;
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.96900 * b2 + white * 0.1538520;
        b3 = 0.86650 * b3 + white * 0.3104856;
        b4 = 0.55000 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.0168980;
        data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.06;
        b6 = white * 0.115926;
      }
    }
    const src = audioCtx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    src.connect(gain);
    src.start(now);
    activeSourceNodes.push(src);
  }

  state.sourceKind = "tone";
  pushWorkletParams();
  updateSourceButtons();
  setStatus(`Playing reference ${toneType} (source A4 = 440 Hz → ${state.enabled ? formatHz(state.a4Hz) : "440"} Hz)`, "ok");
}

async function loadAudioFile(file) {
  if (!file) return;
  try {
    await ensureAudioGraph();
    setStatus(`Decoding ${file.name} locally (no upload)…`);
    const ab = await file.arrayBuffer();
    const decoded = await audioCtx.decodeAudioData(ab.slice(0));
    state.fileBuffer = decoded;
    state.fileName = file.name;
    state.fileOffset = 0;
    $("fileNameLabel").textContent = `${file.name} · ${decoded.duration.toFixed(1)}s · ${decoded.sampleRate} Hz`;
    $("exportWavBtn").disabled = false;
    $("fileControls").hidden = false;
    playLoadedFile(0);
  } catch (err) {
    setStatus(`Could not decode audio file: ${err.message || err}`, "error");
  }
}

async function playLoadedFile(offsetSec = state.fileOffset) {
  if (!state.fileBuffer) return;
  await ensureAudioGraph();
  stopCurrentSource();
  const src = audioCtx.createBufferSource();
  src.buffer = state.fileBuffer;
  src.loop = true;
  if (state.mode === "tape") {
    src.playbackRate.value = state.enabled ? getCompensatedRatio() : 1.0;
  }
  fileSourceNode = src;
  connectSourceNode(src);
  const clampedOffset = Math.max(0, Math.min(offsetSec, Math.max(0, state.fileBuffer.duration - 0.05)));
  src.start(0, clampedOffset);
  state.fileOffset = clampedOffset;
  state.fileStartTime = audioCtx.currentTime - clampedOffset;
  state.filePaused = false;
  state.sourceKind = "file";
  pushWorkletParams();
  updateSourceButtons();
  setStatus(`Playing ${state.fileName} locally (100% client-side)`, "ok");
}

async function startTabCapture() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    setStatus("Tab/System audio capture needs Chrome or Edge on desktop.", "warn");
    return;
  }
  try {
    await ensureAudioGraph();
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: true, // Required by spec in most browsers; we ignore the video track immediately.
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
    const audioTracks = stream.getAudioTracks();
    if (!audioTracks.length) {
      stream.getTracks().forEach((t) => t.stop());
      setStatus("No audio track shared — be sure to check 'Share tab audio'.", "warn");
      return;
    }
    stopCurrentSource();
    captureStream = stream;
    const src = audioCtx.createMediaStreamSource(stream);
    connectSourceNode(src);
    audioTracks[0].addEventListener("ended", () => {
      if (captureStream === stream) {
        stopCurrentSource();
        setStatus("Audio capture stopped.");
      }
    });
    state.sourceKind = "capture";
    pushWorkletParams();
    updateSourceButtons();
    setStatus("Live capturing tab/system audio — toggle dial anytime!", "ok");
  } catch (err) {
    if (err && err.name === "NotAllowedError") {
      setStatus("Capture canceled.");
    } else {
      setStatus(`Capture error: ${err.message || err}`, "error");
    }
  }
}

async function exportRetunedWav() {
  if (!state.fileBuffer) return;
  const btn = $("exportWavBtn");
  btn.disabled = true;
  const oldLabel = btn.textContent;
  btn.textContent = "Rendering…";
  setStatus(`Rendering ${state.mode === "tape" ? "varispeed" : "phase-vocoder"} WAV locally…`);

  // Yield to paint status text before synchronous DSP pass.
  await new Promise((r) => setTimeout(r, 25));
  try {
    const ratio = getCompensatedRatio();
    const buf = state.fileBuffer;
    const outChannels = [];
    for (let ch = 0; ch < buf.numberOfChannels; ch += 1) {
      const input = buf.getChannelData(ch);
      outChannels.push(
        state.mode === "tape"
          ? retuneVarispeedChannel(input, ratio)
          : retunePhaseVocoderChannel(input, ratio, { fftSize: 4096 })
      );
    }
    const bytes = encodeWavBytes(outChannels, buf.sampleRate, state.exportBitDepth);
    const blob = new Blob([bytes], { type: "audio/wav" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const stem = state.fileName.replace(/\.[^.]+$/, "") || "audio";
    a.href = url;
    a.download = `${stem}_${formatHz(state.a4Hz)}hz_${state.exportBitDepth}bit.wav`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    setStatus(`Exported ${a.download} (${(bytes.byteLength / 1048576).toFixed(2)} MB)`, "ok");
  } catch (err) {
    setStatus(`Export failed: ${err.message || err}`, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = oldLabel;
  }
}

function updateSourceButtons() {
  $("toneBtn").classList.toggle("is-active", state.sourceKind === "tone");
  $("captureBtn").classList.toggle("is-active", state.sourceKind === "capture");
  $("stopBtn").disabled = state.sourceKind === "none";
  $("filePlayPauseBtn").textContent = state.sourceKind === "file" && !state.filePaused ? "Pause" : "Play";
}

function renderTuningUI() {
  const spec = getEffectiveSpec();
  const displayHz = state.anchor === "A4" ? spec.targetA4Hz : spec.targetC4Hz;
  $("dialFreq").textContent = formatHz(displayHz);
  $("dialState").textContent = state.enabled ? "ON" : "OFF";
  $("dialBtn").classList.toggle("is-on", state.enabled);
  $("dialBtn").setAttribute("aria-pressed", String(state.enabled));
  $("readoutLine").textContent = `${state.anchor} = ${formatHz(displayHz)} Hz`;
  const altNote = state.anchor === "A4" ? `C4 = ${formatHz(spec.targetC4Hz)} Hz` : `A4 = ${formatHz(spec.targetA4Hz)} Hz`;
  const tempoNote = state.mode === "tape" ? "varispeed (tempo shifts)" : "tempo unchanged";
  $("centsLine").textContent = `${formatCents(spec.cents)} · ${tempoNote} · ${altNote}`;
  $("specBadge").textContent = `A4 = ${formatHz(spec.targetA4Hz)} Hz`;
  $("anchorA4Btn").classList.toggle("is-active", state.anchor === "A4");
  $("anchorC4Btn").classList.toggle("is-active", state.anchor === "C4");
  $("modeSelect").value = state.mode;
  $("scaleLogBtn").classList.toggle("is-active", state.scale === "log");
  $("scaleLinBtn").classList.toggle("is-active", state.scale === "linear");
  $("markerABtn").classList.toggle("is-active", state.markerNote === "A");
  $("markerCBtn").classList.toggle("is-active", state.markerNote === "C");
  $("peakHoldToggle").checked = state.showPeakHold;
  $("ghostToggle").checked = state.showGhost;
  $("keepWarmToggle").checked = state.keepWarm;
  $("crossfadeRange").value = String(state.crossfadeMs);
  $("crossfadeLabel").textContent = `${state.crossfadeMs} ms`;
  $("clockPpmInput").value = String(state.clockPpm);
  $("telemetryLatency").textContent =
    state.mode === "vocoder" ? "~43 ms" : state.mode === "grain" ? "~18 ms" : "~1 ms (file)";
  $("telemetryClock").textContent =
    state.clockPpm === 0 ? "0.0 ppm (manual)" : `${state.clockPpm > 0 ? "+" : ""}${state.clockPpm.toFixed(1)} ppm`;

  document.querySelectorAll(".preset-chip").forEach((chip) => {
    const pHz = Number(chip.dataset.a4);
    chip.classList.toggle("is-active", Math.abs(pHz - spec.targetA4Hz) < 0.05);
  });

  $("abxTargetLabel").textContent = `A4 = ${formatHz(spec.targetA4Hz)} Hz`;
  savePrefs(state);
  pushWorkletParams();
}

function setTuningHz(newHz, anchor = state.anchor) {
  if (!Number.isFinite(newHz) || newHz <= 0) return;
  const spec = makeTuningSpec(newHz, anchor, 440);
  state.a4Hz = spec.targetA4Hz;
  renderTuningUI();
}

function stepHz(delta) {
  const cur = state.anchor === "A4" ? state.a4Hz : a4ToC4(state.a4Hz);
  const next = Math.max(1, cur + delta);
  setTuningHz(next, state.anchor);
}

function toggleEnabled() {
  state.enabled = !state.enabled;
  renderTuningUI();
}

function bindHoldButton(btn, deltaFn) {
  let holdTimer = null;
  let repeatTimer = null;
  const stop = () => {
    clearTimeout(holdTimer);
    clearInterval(repeatTimer);
    holdTimer = null;
    repeatTimer = null;
  };
  btn.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    deltaFn(e.shiftKey ? 0.1 : 1);
    holdTimer = setTimeout(() => {
      repeatTimer = setInterval(() => deltaFn(e.shiftKey ? 0.1 : 1), 65);
    }, 320);
  });
  ["pointerup", "pointerleave", "pointercancel"].forEach((ev) => btn.addEventListener(ev, stop));
  btn.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      deltaFn(e.shiftKey ? 0.1 : 1);
    }
  });
}

function buildPresetChips() {
  const container = $("presetRow");
  container.innerHTML = "";
  for (const p of PRESETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "preset-chip";
    btn.dataset.a4 = String(p.a4Hz);
    btn.textContent = p.shortLabel;
    btn.title = `${p.label} — ${p.description}`;
    btn.addEventListener("click", () => {
      setTuningHz(p.a4Hz, "A4");
    });
    container.appendChild(btn);
  }
}

function renderAbxState() {
  const s = abx.getState();
  $("abxScore").textContent = `${s.correct} / ${s.trials}`;
  $("abxStreak").textContent = `${s.streak}`;
  $("abxAccuracy").textContent = s.trials === 0 ? "—" : `${(s.accuracy * 100).toFixed(0)}%`;
  $("abxPValue").textContent = s.trials === 0 ? "—" : s.pValue.toFixed(4);
  const verdict = $("abxVerdict");
  if (s.trials === 0) {
    verdict.textContent = "Audition A (440 Hz), B (your tuning), and X (hidden), then pick whether X matches A or B.";
  } else if (s.trials >= 8 && s.pValue < 0.05) {
    verdict.textContent = `Statistically significant (p = ${s.pValue.toFixed(4)} < 0.05) — your ears reliably heard the difference!`;
  } else if (s.lastGuess) {
    verdict.textContent = s.lastGuess.hit
      ? `Correct — X was ${s.lastGuess.actual}. Keep testing (8–12 trials recommended for p < 0.05).`
      : `Missed — X was ${s.lastGuess.actual}. Try switching quickly with the same sustained chord.`;
  }
}

async function auditionAbx(slot) {
  await ensureAudioGraph();
  if (state.sourceKind === "none") {
    await startTestTone("chord");
  }
  const actual = slot === "X" ? abx.getCurrentX() : slot;
  const playA4 = actual === "A" ? 440 : state.a4Hz;
  pushWorkletParams(playA4, actual === "B");
  state.abxActiveChoice = slot;
  document.querySelectorAll(".abx-play-btn").forEach((b) => {
    b.classList.toggle("is-active", b.dataset.slot === slot);
  });
}

function setupOsTabs() {
  const apply = (os) => {
    state.activeOsTab = os;
    document.querySelectorAll(".os-tab").forEach((t) => {
      const active = t.dataset.os === os;
      t.classList.toggle("is-active", active);
      t.setAttribute("aria-selected", String(active));
    });
    document.querySelectorAll(".os-panel").forEach((p) => {
      p.hidden = p.dataset.os !== os;
    });
  };
  document.querySelectorAll(".os-tab").forEach((tab) => {
    tab.addEventListener("click", () => apply(tab.dataset.os));
  });
  apply(state.activeOsTab);
}

function setupCopyButtons() {
  document.querySelectorAll(".copy-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const code = btn.closest(".code-block")?.querySelector("code")?.textContent || "";
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code.trim());
        const old = btn.textContent;
        btn.textContent = "Copied";
        setTimeout(() => { btn.textContent = old; }, 1200);
      } catch {
        setStatus("Clipboard copy blocked by browser.", "warn");
      }
    });
  });
}

function loop() {
  let wetBins = null;
  let dryBins = null;
  if (audioCtx && wetAnalyser && state.sourceKind !== "none") {
    wetAnalyser.getFloatFrequencyData(wetFreqData);
    dryAnalyser.getFloatFrequencyData(dryFreqData);
    wetBins = wetFreqData;
    dryBins = dryFreqData;
  }
  const info = spectrum.render({
    wetBins,
    dryBins,
    sampleRate: audioCtx ? audioCtx.sampleRate : 48000,
    fftSize: 8192,
    targetA4Hz: state.a4Hz,
    markerNote: state.markerNote,
    scale: state.scale,
    enabled: state.enabled,
    showPeakHold: state.showPeakHold,
    showGhost: state.showGhost,
  });

  if (info.peak) {
    $("peakReadout").textContent = `Peak ${formatHz(info.peak.hz)} Hz (${info.peak.db.toFixed(1)} dB)`;
    if (Number.isFinite(info.shiftCents) && Math.abs(info.shiftCents) < 1200) {
      $("deltaReadout").textContent = `Δ ${info.shiftCents >= 0 ? "+" : ""}${info.shiftCents.toFixed(1)} ¢`;
    } else {
      $("deltaReadout").textContent = "Δ —";
    }
  } else {
    $("peakReadout").textContent = "Peak — Hz";
    $("deltaReadout").textContent = "Δ —";
  }

  // Update file playback scrubber if active.
  if (state.sourceKind === "file" && state.fileBuffer && !state.filePaused && audioCtx) {
    const dur = state.fileBuffer.duration;
    const elapsed = (audioCtx.currentTime - state.fileStartTime) % dur;
    state.fileOffset = elapsed;
    $("fileScrubber").value = String((elapsed / dur) * 1000);
    $("fileTime").textContent = `${elapsed.toFixed(1)} / ${dur.toFixed(1)}s`;
  }

  rafId = requestAnimationFrame(loop);
}

function wireEvents() {
  buildPresetChips();
  setupOsTabs();
  setupCopyButtons();
  renderTuningUI();
  renderAbxState();

  $("dialBtn").addEventListener("click", toggleEnabled);
  bindHoldButton($("stepDownBtn"), (step) => stepHz(-step));
  bindHoldButton($("stepUpBtn"), (step) => stepHz(step));

  // Double-click readout to type any exact frequency from 1 to 20,000 Hz.
  $("readoutLine").addEventListener("dblclick", () => {
    const cur = state.anchor === "A4" ? state.a4Hz : a4ToC4(state.a4Hz);
    const input = $("freqDirectInput");
    input.value = cur.toFixed(2).replace(/\.00$/, "");
    input.hidden = false;
    input.focus();
    input.select();
  });
  const commitDirect = () => {
    const input = $("freqDirectInput");
    if (input.hidden) return;
    const val = parseFloat(input.value);
    if (Number.isFinite(val) && val > 0) {
      setTuningHz(val, state.anchor);
    }
    input.hidden = true;
  };
  $("freqDirectInput").addEventListener("blur", commitDirect);
  $("freqDirectInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") commitDirect();
    if (e.key === "Escape") $("freqDirectInput").hidden = true;
  });

  $("anchorA4Btn").addEventListener("click", () => { state.anchor = "A4"; renderTuningUI(); });
  $("anchorC4Btn").addEventListener("click", () => { state.anchor = "C4"; renderTuningUI(); });
  $("modeSelect").addEventListener("change", (e) => { state.mode = e.target.value; renderTuningUI(); });
  $("scaleLogBtn").addEventListener("click", () => { state.scale = "log"; renderTuningUI(); });
  $("scaleLinBtn").addEventListener("click", () => { state.scale = "linear"; renderTuningUI(); });
  $("markerABtn").addEventListener("click", () => { state.markerNote = "A"; renderTuningUI(); });
  $("markerCBtn").addEventListener("click", () => { state.markerNote = "C"; renderTuningUI(); });
  $("peakHoldToggle").addEventListener("change", (e) => {
    state.showPeakHold = e.target.checked;
    if (!state.showPeakHold) spectrum.resetPeakHold();
    renderTuningUI();
  });
  $("ghostToggle").addEventListener("change", (e) => { state.showGhost = e.target.checked; renderTuningUI(); });
  $("keepWarmToggle").addEventListener("change", (e) => { state.keepWarm = e.target.checked; renderTuningUI(); });
  $("crossfadeRange").addEventListener("input", (e) => { state.crossfadeMs = Number(e.target.value); renderTuningUI(); });
  $("clockPpmInput").addEventListener("change", (e) => { state.clockPpm = Number(e.target.value) || 0; renderTuningUI(); });

  $("settingsBtn").addEventListener("click", () => {
    const dlg = $("settingsPanel");
    dlg.hidden = !dlg.hidden;
    $("settingsBtn").setAttribute("aria-expanded", String(!dlg.hidden));
  });

  $("fullscreenBtn").addEventListener("click", () => {
    const stage = $("studioGrid");
    stage.classList.toggle("is-fullscreen");
    const isFs = stage.classList.contains("is-fullscreen");
    $("fullscreenBtn").textContent = isFs ? "Exit Fullscreen" : "Fullscreen";
  });

  $("toneBtn").addEventListener("click", () => startTestTone($("toneTypeSelect").value));
  $("toneTypeSelect").addEventListener("change", (e) => {
    state.toneType = e.target.value;
    if (state.sourceKind === "tone") startTestTone(state.toneType);
  });
  $("captureBtn").addEventListener("click", startTabCapture);
  $("stopBtn").addEventListener("click", () => {
    stopCurrentSource();
    spectrum.resetPeakHold();
    setStatus("Stopped audio source.");
  });

  $("fileInput").addEventListener("change", (e) => loadAudioFile(e.target.files?.[0]));
  $("filePlayPauseBtn").addEventListener("click", () => {
    if (!state.fileBuffer) return;
    if (state.sourceKind === "file" && !state.filePaused) {
      const savedOffset = state.fileOffset;
      stopCurrentSource();
      state.fileOffset = savedOffset;
      updateSourceButtons();
    } else {
      playLoadedFile(state.fileOffset);
    }
  });
  $("fileScrubber").addEventListener("input", (e) => {
    if (!state.fileBuffer) return;
    const pos = (Number(e.target.value) / 1000) * state.fileBuffer.duration;
    state.fileOffset = pos;
    if (state.sourceKind === "file") playLoadedFile(pos);
  });
  $("exportWavBtn").addEventListener("click", exportRetunedWav);
  $("exportDepthSelect").addEventListener("change", (e) => { state.exportBitDepth = Number(e.target.value); });

  // Drag-and-drop audio files anywhere over the studio.
  const studio = $("studioGrid");
  studio.addEventListener("dragover", (e) => { e.preventDefault(); studio.classList.add("is-dragover"); });
  studio.addEventListener("dragleave", () => studio.classList.remove("is-dragover"));
  studio.addEventListener("drop", (e) => {
    e.preventDefault();
    studio.classList.remove("is-dragover");
    const file = e.dataTransfer?.files?.[0];
    if (file) loadAudioFile(file);
  });

  // Blind A/B/X events.
  document.querySelectorAll(".abx-play-btn").forEach((btn) => {
    btn.addEventListener("click", () => auditionAbx(btn.dataset.slot));
  });
  $("abxGuessA").addEventListener("click", () => { abx.guess("A"); renderAbxState(); pushWorkletParams(); });
  $("abxGuessB").addEventListener("click", () => { abx.guess("B"); renderAbxState(); pushWorkletParams(); });
  $("abxResetBtn").addEventListener("click", () => { abx.reset(); renderAbxState(); pushWorkletParams(); });

  // Keyboard shortcuts.
  document.addEventListener("keydown", (e) => {
    if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "SELECT" || e.target.tagName === "TEXTAREA")) {
      if (e.key === "Escape" && e.target.id === "freqDirectInput") e.target.hidden = true;
      return;
    }
    if (e.key === " ") { e.preventDefault(); toggleEnabled(); }
    else if (e.key === "ArrowRight" || e.key === "ArrowUp") { e.preventDefault(); stepHz(e.shiftKey ? 0.1 : 1); }
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") { e.preventDefault(); stepHz(e.shiftKey ? -0.1 : -1); }
    else if (e.key.toLowerCase() === "r") { setTuningHz(432, "A4"); }
    else if (e.key.toLowerCase() === "l") { state.scale = state.scale === "log" ? "linear" : "log"; renderTuningUI(); }
    else if (e.key.toLowerCase() === "f") { $("fullscreenBtn").click(); }
    else if (e.key === "Escape") { $("studioGrid").classList.remove("is-fullscreen"); $("fullscreenBtn").textContent = "Fullscreen"; }
  });

  window.addEventListener("beforeunload", () => {
    if (rafId) cancelAnimationFrame(rafId);
    stopCurrentSource();
  });

  loop();
}

wireEvents();
