// Main interactive controller for the retune Web Studio & local Desktop App bridge.
// Zero build step, zero telemetry, 100% client-side DSP + optional Python /api/* routing bridge.

import { createAbxSession } from "./abx.js";
import { createSpectrumRenderer, probeWebGpuInfo } from "./analyzer.js";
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
const STORAGE_KEY = "retune.studio.prefs.v2";
const REPO_SLUG = "maximusmaximus/retune";

const RESOURCE_PROFILES = {
  eco:      { fftSize: 1024,  bufferSize: 1024, workers: 1, memoryMb: 64,   fps: 30,  dprCap: 1.0, gpuMode: "cpu" },
  balanced: { fftSize: 4096,  bufferSize: 1024, workers: Math.max(1, Math.floor((navigator.hardwareConcurrency || 4) * 0.5)), memoryMb: 128, fps: 60, dprCap: 1.5, gpuMode: "auto" },
  studio:   { fftSize: 8192,  bufferSize: 512,  workers: Math.max(1, Math.floor((navigator.hardwareConcurrency || 4) * 0.75)), memoryMb: 512, fps: 60, dprCap: 2.0, gpuMode: "webgl" },
  max:      { fftSize: 16384, bufferSize: 256,  workers: Math.max(1, navigator.hardwareConcurrency || 4), memoryMb: 1024, fps: 120, dprCap: 2.0, gpuMode: "webgl" },
};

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
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      a4Hz: state.a4Hz,
      anchor: state.anchor,
      mode: state.mode,
      scale: state.scale,
      viewMode: state.viewMode,
      markerNote: state.markerNote,
      showPeakHold: state.showPeakHold,
      showGhost: state.showGhost,
      keepWarm: state.keepWarm,
      crossfadeMs: state.crossfadeMs,
      clockPpm: state.clockPpm,
      profile: state.profile,
      fftSize: state.fftSize,
      bufferSize: state.bufferSize,
      workers: state.workers,
      memoryMb: state.memoryMb,
      fpsCap: state.fpsCap,
      dprCap: state.dprCap,
      gpuMode: state.gpuMode,
    }));
  } catch {
    // Ignore private-mode storage errors.
  }
}

const saved = loadPrefs();
const gpuProbe = probeWebGpuInfo();
const hostCores = Math.max(1, navigator.hardwareConcurrency || 4);

const state = {
  a4Hz: Number.isFinite(saved.a4Hz) ? saved.a4Hz : 432,
  anchor: saved.anchor === "C4" ? "C4" : "A4",
  enabled: true,
  mode: ["vocoder", "grain", "tape"].includes(saved.mode) ? saved.mode : "vocoder",
  scale: saved.scale === "linear" ? "linear" : "log",
  viewMode: ["overlay", "split", "delta"].includes(saved.viewMode) ? saved.viewMode : "overlay",
  markerNote: saved.markerNote === "C" ? "C" : "A",
  showPeakHold: saved.showPeakHold !== false,
  showGhost: saved.showGhost !== false,
  keepWarm: saved.keepWarm !== false,
  crossfadeMs: Number.isFinite(saved.crossfadeMs) ? saved.crossfadeMs : 20,
  clockPpm: Number.isFinite(saved.clockPpm) ? saved.clockPpm : 0,
  profile: RESOURCE_PROFILES[saved.profile] ? saved.profile : "balanced",
  fftSize: Number.isFinite(saved.fftSize) ? saved.fftSize : 4096,
  bufferSize: Number.isFinite(saved.bufferSize) ? saved.bufferSize : 1024,
  workers: Number.isFinite(saved.workers) ? saved.workers : Math.max(1, Math.floor(hostCores * 0.5)),
  memoryMb: Number.isFinite(saved.memoryMb) ? saved.memoryMb : 128,
  fpsCap: Number.isFinite(saved.fpsCap) ? saved.fpsCap : 60,
  dprCap: Number.isFinite(saved.dprCap) ? saved.dprCap : 1.5,
  gpuMode: ["auto", "webgl", "cpu"].includes(saved.gpuMode) ? saved.gpuMode : "auto",
  sourceKind: "none", // "none" | "tone" | "file" | "capture" | "mic"
  toneType: "chord",
  selectedInputId: "",
  selectedOutputId: "",
  fileBuffer: null,
  fileName: "",
  filePaused: true,
  fileOffset: 0,
  fileStartTime: 0,
  exportBitDepth: 24,
  activeOsTab: detectUserOsTab(),
  localBackend: null,
};

function detectUserOsTab() {
  const ua = (navigator.userAgent || "").toLowerCase();
  if (ua.includes("android")) return "android";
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
let activeMediaStream = null;
let fileSourceNode = null;

let wetFreqData = new Float32Array(2048);
let dryFreqData = new Float32Array(2048);
let wetTimeData = new Float32Array(1024);
let dryTimeData = new Float32Array(1024);
let rafId = null;
let lastFrameMs = 0;

const abx = createAbxSession();
const spectrum = createSpectrumRenderer($("spectrumCanvas"), $("miniSpectrumCanvas"));

function getEffectiveSpec() {
  return makeTuningSpec(state.a4Hz, "A4", 440);
}

function getCompensatedRatio(targetA4 = state.a4Hz) {
  return compensateRatioForClock(makeTuningSpec(targetA4, "A4", 440).ratio, state.clockPpm);
}

function setStatus(message, kind = "info") {
  const el = $("statusLine");
  el.textContent = message;
  el.dataset.kind = kind;
}

function syncAnalyserFftSize() {
  if (!dryAnalyser || !wetAnalyser) return;
  const clamped = Math.max(1024, Math.min(16384, state.fftSize));
  if (dryAnalyser.fftSize !== clamped) dryAnalyser.fftSize = clamped;
  if (wetAnalyser.fftSize !== clamped) wetAnalyser.fftSize = clamped;
  if (wetFreqData.length !== wetAnalyser.frequencyBinCount) {
    wetFreqData = new Float32Array(wetAnalyser.frequencyBinCount);
    dryFreqData = new Float32Array(dryAnalyser.frequencyBinCount);
  }
  spectrum.resetPeakHold();
}

async function ensureAudioGraph() {
  if (!audioCtx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) throw new Error("Web Audio API is not supported in this browser.");
    audioCtx = new AudioCtx({ latencyHint: state.bufferSize <= 512 ? "interactive" : "balanced" });
    dryAnalyser = audioCtx.createAnalyser();
    dryAnalyser.smoothingTimeConstant = 0.65;
    wetAnalyser = audioCtx.createAnalyser();
    wetAnalyser.smoothingTimeConstant = 0.65;
    syncAnalyserFftSize();
    masterGain = audioCtx.createGain();
    masterGain.gain.value = 0.85;
    wetAnalyser.connect(masterGain);
    masterGain.connect(audioCtx.destination);
    $("telemetryRate").textContent = `${audioCtx.sampleRate.toLocaleString()} Hz`;
    if (state.selectedOutputId && typeof audioCtx.setSinkId === "function") {
      try {
        await audioCtx.setSinkId(state.selectedOutputId);
      } catch (err) {
        console.warn("setSinkId rejected:", err);
      }
    }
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
      console.warn("AudioWorklet unavailable, using direct fallback:", err);
      dryAnalyser.connect(wetAnalyser);
      setStatus("AudioWorklet unavailable on this origin; serve via http(s) for live pitch-shifting.", "warn");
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
  if (fileSourceNode && state.mode === "tape") {
    fileSourceNode.playbackRate.setTargetAtTime(en ? ratio : 1.0, audioCtx.currentTime, 0.015);
  } else if (fileSourceNode) {
    fileSourceNode.playbackRate.setTargetAtTime(1.0, audioCtx.currentTime, 0.015);
  }
}

function stopCurrentSource() {
  for (const node of activeSourceNodes) {
    try { if (typeof node.stop === "function") node.stop(); } catch {}
    try { node.disconnect(); } catch {}
  }
  activeSourceNodes = [];
  fileSourceNode = null;
  if (activeMediaStream) {
    for (const track of activeMediaStream.getTracks()) track.stop();
    activeMediaStream = null;
  }
  state.sourceKind = "none";
  state.filePaused = true;
  updateSourceButtons();
  updateRoutingSummary();
}

function connectSourceNode(node) {
  node.connect(dryAnalyser);
  if (workletNode) node.connect(workletNode);
  else node.connect(wetAnalyser);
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
    const freqs = [220, 277.1826, 329.6276, 440, 554.3653];
    freqs.forEach((f, idx) => {
      const osc = audioCtx.createOscillator();
      osc.type = idx < 2 ? "triangle" : "sine";
      osc.frequency.value = f;
      const g = audioCtx.createGain();
      g.gain.value = idx === 3 ? 0.36 : 0.22;
      osc.connect(g); g.connect(gain); osc.start(now);
      activeSourceNodes.push(osc, g);
    });
  } else if (toneType === "sweep") {
    const osc = audioCtx.createOscillator();
    osc.type = "sawtooth";
    const filter = audioCtx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = 2800;
    const lfo = audioCtx.createOscillator();
    const lfoGain = audioCtx.createGain();
    lfo.frequency.value = 0.14;
    lfoGain.gain.value = 330;
    osc.frequency.value = 440;
    lfo.connect(lfoGain); lfoGain.connect(osc.frequency);
    osc.connect(filter); filter.connect(gain);
    osc.start(now); lfo.start(now);
    activeSourceNodes.push(osc, filter, lfo, lfoGain);
  } else {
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
    src.buffer = buf; src.loop = true; src.connect(gain); src.start(now);
    activeSourceNodes.push(src);
  }

  state.sourceKind = "tone";
  pushWorkletParams();
  updateSourceButtons();
  updateRoutingSummary();
  setStatus(`Routing Test Tone (${toneType}) → A4=${formatHz(state.enabled ? state.a4Hz : 440)} Hz → Output`, "ok");
}

async function startMicInput(deviceId = state.selectedInputId) {
  if (!navigator.mediaDevices?.getUserMedia) {
    setStatus("Microphone / line-in capture is not supported in this browser.", "warn");
    return;
  }
  try {
    await ensureAudioGraph();
    const constraints = {
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    };
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    stopCurrentSource();
    activeMediaStream = stream;
    const src = audioCtx.createMediaStreamSource(stream);
    connectSourceNode(src);
    state.sourceKind = "mic";
    pushWorkletParams();
    updateSourceButtons();
    await refreshAudioDevices();
    setStatus("Live routing Microphone / Line-In → retune → Output (use headphones to avoid feedback!)", "ok");
  } catch (err) {
    setStatus(`Input device error: ${err.message || err}`, "error");
  }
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
  const clamped = Math.max(0, Math.min(offsetSec, Math.max(0, state.fileBuffer.duration - 0.05)));
  src.start(0, clamped);
  state.fileOffset = clamped;
  state.fileStartTime = audioCtx.currentTime - clamped;
  state.filePaused = false;
  state.sourceKind = "file";
  pushWorkletParams();
  updateSourceButtons();
  updateRoutingSummary();
  setStatus(`Playing ${state.fileName} locally (100% client-side)`, "ok");
}

async function startTabCapture() {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    setStatus("Tab/System audio capture requires Chrome or Edge on desktop.", "warn");
    return;
  }
  try {
    await ensureAudioGraph();
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    const audioTracks = stream.getAudioTracks();
    if (!audioTracks.length) {
      stream.getTracks().forEach((t) => t.stop());
      setStatus("No audio track shared — check 'Share tab audio' in the browser prompt.", "warn");
      return;
    }
    stopCurrentSource();
    activeMediaStream = stream;
    const src = audioCtx.createMediaStreamSource(stream);
    connectSourceNode(src);
    audioTracks[0].addEventListener("ended", () => {
      if (activeMediaStream === stream) {
        stopCurrentSource();
        setStatus("Audio capture stopped.");
      }
    });
    state.sourceKind = "capture";
    pushWorkletParams();
    updateSourceButtons();
    updateRoutingSummary();
    setStatus("Live capturing tab/system audio → retune → Output!", "ok");
  } catch (err) {
    if (err && err.name === "NotAllowedError") setStatus("Capture canceled.");
    else setStatus(`Capture error: ${err.message || err}`, "error");
  }
}

async function exportRetunedWav() {
  if (!state.fileBuffer) return;
  const btn = $("exportWavBtn");
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = "Rendering…";
  const exportFft = Math.min(8192, Math.max(2048, state.fftSize));
  setStatus(`Rendering ${state.mode === "tape" ? "varispeed" : `phase-vocoder (FFT ${exportFft})`} WAV locally…`);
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
          : retunePhaseVocoderChannel(input, ratio, { fftSize: exportFft })
      );
    }
    const bytes = encodeWavBytes(outChannels, buf.sampleRate, state.exportBitDepth);
    const blob = new Blob([bytes], { type: "audio/wav" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const stem = state.fileName.replace(/\.[^.]+$/, "") || "audio";
    a.href = url;
    a.download = `${stem}_${formatHz(state.a4Hz)}hz_${state.exportBitDepth}bit.wav`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    setStatus(`Exported ${a.download} (${(bytes.byteLength / 1048576).toFixed(2)} MB)`, "ok");
  } catch (err) {
    setStatus(`Export failed: ${err.message || err}`, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

async function refreshAudioDevices() {
  const inSel = $("routeInputSelect");
  const outSel = $("routeOutputSelect");
  if (!inSel || !outSel) return;

  const prevIn = inSel.value;
  const prevOut = outSel.value;

  const inOpts = [
    { value: "builtin:tone", label: "Built-in Test Tone / Chord" },
    { value: "builtin:capture", label: "Tab / System Audio Capture" },
    { value: "builtin:file", label: state.fileName ? `Local File (${state.fileName})` : "Local Audio File (drop or pick)" },
  ];
  const outOpts = [{ value: "", label: "System Default Output" }];

  // Render built-in routing options immediately so dropdowns are never empty while devices enumerate.
  if (inSel.options.length === 0) {
    inSel.innerHTML = inOpts.map((o) => `<option value="${escapeAttr(o.value)}">${escapeHtml(o.label)}</option>`).join("");
    outSel.innerHTML = outOpts.map((o) => `<option value="${escapeAttr(o.value)}">${escapeHtml(o.label)}</option>`).join("");
  }

  if (navigator.mediaDevices?.enumerateDevices) {
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      devs.filter((d) => d.kind === "audioinput").forEach((d, idx) => {
        inOpts.push({ value: `mic:${d.deviceId}`, label: d.label || `Audio Input ${idx + 1}` });
      });
      devs.filter((d) => d.kind === "audiooutput").forEach((d, idx) => {
        outOpts.push({ value: d.deviceId, label: d.label || `Audio Output ${idx + 1}` });
      });
    } catch {
      // Ignore permission restrictions.
    }
  }

  // Merge native OS devices from Python `retune app` backend when available.
  if (state.localBackend?.routing) {
    for (const d of state.localBackend.routing.inputs || []) {
      inOpts.push({ value: `os-in:${d.name}`, label: `[OS] ${d.name} (${d.max_input_channels}ch)` });
    }
    for (const d of state.localBackend.routing.outputs || []) {
      outOpts.push({ value: `os-out:${d.name}`, label: `[OS] ${d.name} (${d.max_output_channels}ch)` });
    }
  }

  inSel.innerHTML = inOpts.map((o) => `<option value="${escapeAttr(o.value)}">${escapeHtml(o.label)}</option>`).join("");
  outSel.innerHTML = outOpts.map((o) => `<option value="${escapeAttr(o.value)}">${escapeHtml(o.label)}</option>`).join("");
  if ([...inSel.options].some((o) => o.value === prevIn)) inSel.value = prevIn;
  if ([...outSel.options].some((o) => o.value === prevOut)) outSel.value = prevOut;
  updateRoutingSummary();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function escapeAttr(s) {
  return escapeHtml(s);
}

function updateRoutingSummary() {
  const sourceNames = {
    none: "Idle — pick a source",
    tone: `Test Tone (${state.toneType})`,
    file: state.fileName || "Local audio file",
    capture: "Tab / System Audio",
    mic: "Microphone / Line-In",
  };
  $("routeInState").textContent = sourceNames[state.sourceKind] || "Idle";
  const outSel = $("routeOutputSelect");
  $("routeOutState").textContent = outSel?.selectedOptions?.[0]?.textContent || "System Default Output";
  const spec = getEffectiveSpec();
  $("routeEnginePill").textContent = state.enabled ? `A4=${formatHz(spec.targetA4Hz)} Hz` : "BYPASS (440 Hz)";
  $("routeEngineMeta").textContent = `${state.mode} · FFT ${state.fftSize} · ${state.profile}`;
}

function updateSourceButtons() {
  $("toneBtn").classList.toggle("is-active", state.sourceKind === "tone");
  $("captureBtn").classList.toggle("is-active", state.sourceKind === "capture");
  $("stopBtn").disabled = state.sourceKind === "none";
  $("filePlayPauseBtn").textContent = state.sourceKind === "file" && !state.filePaused ? "Pause" : "Play";
}

function applyResourceProfile(profileKey) {
  const preset = RESOURCE_PROFILES[profileKey];
  if (!preset) return;
  state.profile = profileKey;
  state.fftSize = preset.fftSize;
  state.bufferSize = preset.bufferSize;
  state.workers = Math.min(hostCores, preset.workers);
  state.memoryMb = preset.memoryMb;
  state.fpsCap = preset.fps;
  state.dprCap = preset.dprCap;
  state.gpuMode = preset.gpuMode;
  syncAnalyserFftSize();
  renderResourceUI();
  pushResourceConfigToBackend();
  savePrefs(state);
}

async function pushResourceConfigToBackend() {
  if (!state.localBackend) return;
  try {
    await fetch("/api/resources", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        profile: state.profile,
        fft_size: state.fftSize,
        block_size: state.bufferSize,
        worker_threads: state.workers,
        memory_budget_mb: state.memoryMb,
        spectrum_fps: state.fpsCap,
        gpu_mode: state.gpuMode,
      }),
    });
  } catch {
    // Ignore transient backend failures.
  }
}

function renderResourceUI() {
  const hw = state.localBackend?.hardware;
  const cores = hw?.cpu_cores || hostCores;
  const ramGb = hw?.ram_mb ? `${(hw.ram_mb / 1024).toFixed(1)} GB` : (navigator.deviceMemory ? `~${navigator.deviceMemory} GB` : "Browser-managed");
  const gpuName = hw?.gpu_name && !hw.gpu_name.includes("Unknown") ? hw.gpu_name : gpuProbe.renderer;
  const vram = hw?.gpu_vram_mb ? ` · ${(hw.gpu_vram_mb / 1024).toFixed(1)} GB VRAM` : "";

  $("hwSummaryLine").textContent = `${cores} CPU threads · ${ramGb} RAM · ${gpuName}${vram}`;
  document.querySelectorAll(".profile-btn").forEach((b) => {
    b.classList.toggle("is-active", b.dataset.profile === state.profile);
  });
  $("resFftSelect").value = String(state.fftSize);
  $("resBufferSelect").value = String(state.bufferSize);
  $("resWorkersRange").max = String(Math.max(2, cores));
  $("resWorkersRange").value = String(Math.min(state.workers, Math.max(2, cores)));
  $("resWorkersLabel").textContent = `${state.workers} / ${cores} threads`;
  $("resFpsSelect").value = String(state.fpsCap);
  $("resDprSelect").value = String(state.dprCap);
  $("resGpuSelect").value = state.gpuMode;
  $("resMemoryLabel").textContent = `${state.memoryMb} MB budget`;
  updateRoutingSummary();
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
  document.querySelectorAll(".view-btn").forEach((b) => {
    b.classList.toggle("is-active", b.dataset.view === state.viewMode);
  });
  $("peakHoldToggle").checked = state.showPeakHold;
  $("ghostToggle").checked = state.showGhost;
  $("keepWarmToggle").checked = state.keepWarm;
  $("crossfadeRange").value = String(state.crossfadeMs);
  $("crossfadeLabel").textContent = `${state.crossfadeMs} ms`;
  $("clockPpmInput").value = String(state.clockPpm);
  $("telemetryLatency").textContent =
    state.mode === "vocoder" ? `~${Math.round((2048 / 48000) * 1000)} ms` : state.mode === "grain" ? "~18 ms" : "~1 ms (file)";
  $("telemetryClock").textContent =
    state.clockPpm === 0 ? "0.0 ppm (manual)" : `${state.clockPpm > 0 ? "+" : ""}${state.clockPpm.toFixed(1)} ppm`;

  document.querySelectorAll(".preset-chip").forEach((chip) => {
    chip.classList.toggle("is-active", Math.abs(Number(chip.dataset.a4) - spec.targetA4Hz) < 0.05);
  });
  $("abxTargetLabel").textContent = `A4 = ${formatHz(spec.targetA4Hz)} Hz`;
  updateRoutingSummary();
  savePrefs(state);
  pushWorkletParams();
}

function setTuningHz(newHz, anchor = state.anchor) {
  if (!Number.isFinite(newHz) || newHz <= 0) return;
  state.a4Hz = makeTuningSpec(newHz, anchor, 440).targetA4Hz;
  renderTuningUI();
}
function stepHz(delta) {
  const cur = state.anchor === "A4" ? state.a4Hz : a4ToC4(state.a4Hz);
  setTuningHz(Math.max(1, cur + delta), state.anchor);
}
function toggleEnabled() {
  state.enabled = !state.enabled;
  renderTuningUI();
}

function bindHoldButton(btn, deltaFn) {
  let holdTimer = null, repeatTimer = null;
  const stop = () => { clearTimeout(holdTimer); clearInterval(repeatTimer); holdTimer = null; repeatTimer = null; };
  btn.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    deltaFn(e.shiftKey ? 0.1 : 1);
    holdTimer = setTimeout(() => { repeatTimer = setInterval(() => deltaFn(e.shiftKey ? 0.1 : 1), 65); }, 320);
  });
  ["pointerup", "pointerleave", "pointercancel"].forEach((ev) => btn.addEventListener(ev, stop));
  btn.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); deltaFn(e.shiftKey ? 0.1 : 1); }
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
    btn.addEventListener("click", () => setTuningHz(p.a4Hz, "A4"));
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
  if (s.trials === 0) verdict.textContent = "Audition A (440 Hz), B (your tuning), and X (hidden), then pick whether X matches A or B.";
  else if (s.trials >= 8 && s.pValue < 0.05) verdict.textContent = `Statistically significant (p = ${s.pValue.toFixed(4)} < 0.05) — you reliably heard the difference!`;
  else if (s.lastGuess) verdict.textContent = s.lastGuess.hit
    ? `Correct — X was ${s.lastGuess.actual}. Keep testing (8–12 trials recommended for p < 0.05).`
    : `Missed — X was ${s.lastGuess.actual}. Switch quickly on a sustained chord.`;
}

async function auditionAbx(slot) {
  await ensureAudioGraph();
  if (state.sourceKind === "none") await startTestTone("chord");
  const actual = slot === "X" ? abx.getCurrentX() : slot;
  pushWorkletParams(actual === "A" ? 440 : state.a4Hz, actual === "B");
  document.querySelectorAll(".abx-play-btn").forEach((b) => b.classList.toggle("is-active", b.dataset.slot === slot));
}

function setupOsTabs() {
  const apply = (os) => {
    state.activeOsTab = os;
    document.querySelectorAll(".os-tab").forEach((t) => {
      const active = t.dataset.os === os;
      t.classList.toggle("is-active", active);
      t.setAttribute("aria-selected", String(active));
    });
    document.querySelectorAll(".os-panel").forEach((p) => { p.hidden = p.dataset.os !== os; });
  };
  document.querySelectorAll(".os-tab").forEach((tab) => tab.addEventListener("click", () => apply(tab.dataset.os)));
  apply(state.activeOsTab);
}

function setupCopyButtons() {
  document.querySelectorAll(".copy-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const code = btn.closest(".code-block")?.querySelector("code")?.textContent || "";
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code.trim());
        const old = btn.textContent; btn.textContent = "Copied";
        setTimeout(() => { btn.textContent = old; }, 1200);
      } catch {
        setStatus("Clipboard copy blocked by browser.", "warn");
      }
    });
  });
}

async function probeLocalBackend() {
  // Only attempt on localhost/127.0.0.1 so GitHub Pages never makes noisy failed requests.
  if (!["127.0.0.1", "localhost"].includes(location.hostname)) return;
  try {
    const r = await fetch("/api/status", { cache: "no-store" });
    if (!r.ok) return;
    const data = await r.json();
    if (data && data.backend === "retune-local") {
      state.localBackend = data;
      $("backendBadge").textContent = "Desktop API Connected";
      $("backendBadge").hidden = false;
      renderResourceUI();
      await refreshAudioDevices();
    }
  } catch {
    // Running pure static preview.
  }
}

async function hydrateReleaseDownloads() {
  if (!["github.io", "maximusmaximus.github.io"].some((h) => location.hostname.endsWith(h))) return;
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO_SLUG}/releases/latest`);
    if (!r.ok) return;
    const rel = await r.json();
    if (rel.tag_name) $("releaseTagLabel").textContent = `Latest release: ${rel.tag_name}`;
    const byName = new Map((rel.assets || []).map((a) => [a.name, a]));
    document.querySelectorAll("[data-asset]").forEach((el) => {
      const asset = byName.get(el.dataset.asset);
      if (asset) {
        el.href = asset.browser_download_url;
        const sizeEl = el.closest(".dl-card")?.querySelector(".dl-size");
        if (sizeEl) sizeEl.textContent = `${(asset.size / 1024).toFixed(0)} KB`;
      }
    });
  } catch {
    // Keep static latest/download links as fallback.
  }
}

function computeRmsDb(analyser, buf) {
  if (!analyser) return -92;
  if (buf.length !== analyser.fftSize) return -92;
  analyser.getFloatTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i += 1) sum += buf[i] * buf[i];
  const rms = Math.sqrt(sum / buf.length);
  return 20 * Math.log10(Math.max(rms, 1e-5));
}

function loop(nowMs = 0) {
  const minInterval = 1000 / Math.max(15, state.fpsCap);
  if (nowMs - lastFrameMs >= minInterval || lastFrameMs === 0) {
    lastFrameMs = nowMs;
    let wetBins = null, dryBins = null;
    if (audioCtx && wetAnalyser && state.sourceKind !== "none") {
      wetAnalyser.getFloatFrequencyData(wetFreqData);
      dryAnalyser.getFloatFrequencyData(dryFreqData);
      wetBins = wetFreqData;
      dryBins = dryFreqData;

      if (dryTimeData.length !== dryAnalyser.fftSize) dryTimeData = new Float32Array(dryAnalyser.fftSize);
      if (wetTimeData.length !== wetAnalyser.fftSize) wetTimeData = new Float32Array(wetAnalyser.fftSize);
      const inDb = computeRmsDb(dryAnalyser, dryTimeData);
      const outDb = computeRmsDb(wetAnalyser, wetTimeData);
      $("meterInBar").style.width = `${Math.max(0, Math.min(100, ((inDb + 72) / 72) * 100))}%`;
      $("meterOutBar").style.width = `${Math.max(0, Math.min(100, ((outDb + 72) / 72) * 100))}%`;
      $("meterInDb").textContent = `${inDb.toFixed(0)} dB`;
      $("meterOutDb").textContent = `${outDb.toFixed(0)} dB`;
    } else {
      $("meterInBar").style.width = "0%";
      $("meterOutBar").style.width = "0%";
      $("meterInDb").textContent = "— dB";
      $("meterOutDb").textContent = "— dB";
    }

    const info = spectrum.render({
      wetBins,
      dryBins,
      sampleRate: audioCtx ? audioCtx.sampleRate : 48000,
      fftSize: wetAnalyser ? wetAnalyser.fftSize : state.fftSize,
      targetA4Hz: state.a4Hz,
      markerNote: state.markerNote,
      scale: state.scale,
      viewMode: state.viewMode,
      gpuMode: state.gpuMode,
      enabled: state.enabled,
      showPeakHold: state.showPeakHold,
      showGhost: state.showGhost,
      dprCap: state.dprCap,
      decayRate: state.memoryMb >= 512 ? 0.08 : 0.18,
    });

    const rbEl = $("renderBackendBadge");
    if (rbEl && info.backend) rbEl.textContent = info.backend;

    $("inPeakReadout").textContent = info.dryPeak ? `IN ${formatHz(info.dryPeak.hz)} Hz` : "IN — Hz";
    $("outPeakReadout").textContent = info.peak ? `OUT ${formatHz(info.peak.hz)} Hz` : "OUT — Hz";
    $("deltaReadout").textContent =
      info.peak && info.dryPeak && Number.isFinite(info.shiftCents) && Math.abs(info.shiftCents) < 1200
        ? `Δ ${info.shiftCents >= 0 ? "+" : ""}${info.shiftCents.toFixed(1)} ¢`
        : "Δ —";

    if (state.sourceKind === "file" && state.fileBuffer && !state.filePaused && audioCtx) {
      const dur = state.fileBuffer.duration;
      const elapsed = (audioCtx.currentTime - state.fileStartTime) % dur;
      state.fileOffset = elapsed;
      $("fileScrubber").value = String((elapsed / dur) * 1000);
      $("fileTime").textContent = `${elapsed.toFixed(1)} / ${dur.toFixed(1)}s`;
    }
  }
  rafId = requestAnimationFrame(loop);
}

function wireEvents() {
  buildPresetChips();
  setupOsTabs();
  setupCopyButtons();
  renderTuningUI();
  renderResourceUI();
  renderAbxState();
  refreshAudioDevices();
  probeLocalBackend();
  hydrateReleaseDownloads();

  $("dialBtn").addEventListener("click", toggleEnabled);
  bindHoldButton($("stepDownBtn"), (step) => stepHz(-step));
  bindHoldButton($("stepUpBtn"), (step) => stepHz(step));

  $("readoutLine").addEventListener("dblclick", () => {
    const cur = state.anchor === "A4" ? state.a4Hz : a4ToC4(state.a4Hz);
    const input = $("freqDirectInput");
    input.value = cur.toFixed(2).replace(/\.00$/, "");
    input.hidden = false; input.focus(); input.select();
  });
  const commitDirect = () => {
    const input = $("freqDirectInput");
    if (input.hidden) return;
    const val = parseFloat(input.value);
    if (Number.isFinite(val) && val > 0) setTuningHz(val, state.anchor);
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
  document.querySelectorAll(".view-btn").forEach((b) => {
    b.addEventListener("click", () => { state.viewMode = b.dataset.view; renderTuningUI(); });
  });

  $("peakHoldToggle").addEventListener("change", (e) => { state.showPeakHold = e.target.checked; if (!state.showPeakHold) spectrum.resetPeakHold(); renderTuningUI(); });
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
    $("fullscreenBtn").textContent = stage.classList.contains("is-fullscreen") ? "Exit Fullscreen" : "Fullscreen";
  });

  // Routing controls.
  $("routeRefreshBtn").addEventListener("click", refreshAudioDevices);
  $("routeInputSelect").addEventListener("change", (e) => {
    const val = e.target.value;
    if (val === "builtin:tone") startTestTone($("toneTypeSelect").value);
    else if (val === "builtin:capture") startTabCapture();
    else if (val === "builtin:file") $("fileInput").click();
    else if (val.startsWith("mic:")) { state.selectedInputId = val.slice(4); startMicInput(state.selectedInputId); }
    else if (val.startsWith("os-in:") && state.localBackend) {
      const name = val.slice(6);
      fetch("/api/route", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ input_device: name }) });
      setStatus(`OS input routed: ${name} (for live CLI: retune live --input-device "${name}")`, "ok");
    }
    updateRoutingSummary();
  });
  $("routeOutputSelect").addEventListener("change", async (e) => {
    const val = e.target.value;
    if (val.startsWith("os-out:") && state.localBackend) {
      const name = val.slice(7);
      fetch("/api/route", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ output_device: name }) });
      setStatus(`OS output routed: ${name} (for live CLI: retune live --output-device "${name}")`, "ok");
      updateRoutingSummary();
      return;
    }
    state.selectedOutputId = val;
    if (audioCtx && typeof audioCtx.setSinkId === "function") {
      try {
        await audioCtx.setSinkId(val);
        setStatus("Output device updated.", "ok");
      } catch (err) {
        setStatus(`Could not switch output device: ${err.message || err}`, "warn");
      }
    }
    updateRoutingSummary();
  });

  // Resource allocation controls.
  document.querySelectorAll(".profile-btn").forEach((b) => {
    b.addEventListener("click", () => applyResourceProfile(b.dataset.profile));
  });
  $("resFftSelect").addEventListener("change", (e) => { state.fftSize = Number(e.target.value); syncAnalyserFftSize(); renderResourceUI(); pushResourceConfigToBackend(); savePrefs(state); });
  $("resBufferSelect").addEventListener("change", (e) => { state.bufferSize = Number(e.target.value); renderResourceUI(); pushResourceConfigToBackend(); savePrefs(state); });
  $("resWorkersRange").addEventListener("input", (e) => { state.workers = Number(e.target.value); renderResourceUI(); pushResourceConfigToBackend(); savePrefs(state); });
  $("resFpsSelect").addEventListener("change", (e) => { state.fpsCap = Number(e.target.value); renderResourceUI(); pushResourceConfigToBackend(); savePrefs(state); });
  $("resDprSelect").addEventListener("change", (e) => { state.dprCap = Number(e.target.value); renderResourceUI(); savePrefs(state); });
  $("resGpuSelect").addEventListener("change", (e) => { state.gpuMode = e.target.value; renderResourceUI(); pushResourceConfigToBackend(); savePrefs(state); });

  $("toneBtn").addEventListener("click", () => startTestTone($("toneTypeSelect").value));
  $("toneTypeSelect").addEventListener("change", (e) => { state.toneType = e.target.value; if (state.sourceKind === "tone") startTestTone(state.toneType); });
  $("captureBtn").addEventListener("click", startTabCapture);
  $("stopBtn").addEventListener("click", () => { stopCurrentSource(); spectrum.resetPeakHold(); setStatus("Stopped audio source."); });

  $("fileInput").addEventListener("change", (e) => loadAudioFile(e.target.files?.[0]));
  $("filePlayPauseBtn").addEventListener("click", () => {
    if (!state.fileBuffer) return;
    if (state.sourceKind === "file" && !state.filePaused) {
      const savedOffset = state.fileOffset; stopCurrentSource(); state.fileOffset = savedOffset; updateSourceButtons();
    } else playLoadedFile(state.fileOffset);
  });
  $("fileScrubber").addEventListener("input", (e) => {
    if (!state.fileBuffer) return;
    const pos = (Number(e.target.value) / 1000) * state.fileBuffer.duration;
    state.fileOffset = pos; if (state.sourceKind === "file") playLoadedFile(pos);
  });
  $("exportWavBtn").addEventListener("click", exportRetunedWav);
  $("exportDepthSelect").addEventListener("change", (e) => { state.exportBitDepth = Number(e.target.value); });

  const studio = $("studioGrid");
  studio.addEventListener("dragover", (e) => { e.preventDefault(); studio.classList.add("is-dragover"); });
  studio.addEventListener("dragleave", () => studio.classList.remove("is-dragover"));
  studio.addEventListener("drop", (e) => {
    e.preventDefault(); studio.classList.remove("is-dragover");
    const file = e.dataTransfer?.files?.[0]; if (file) loadAudioFile(file);
  });

  document.querySelectorAll(".abx-play-btn").forEach((btn) => btn.addEventListener("click", () => auditionAbx(btn.dataset.slot)));
  $("abxGuessA").addEventListener("click", () => { abx.guess("A"); renderAbxState(); pushWorkletParams(); });
  $("abxGuessB").addEventListener("click", () => { abx.guess("B"); renderAbxState(); pushWorkletParams(); });
  $("abxResetBtn").addEventListener("click", () => { abx.reset(); renderAbxState(); pushWorkletParams(); });

  document.addEventListener("keydown", (e) => {
    if (e.target && ["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName)) {
      if (e.key === "Escape" && e.target.id === "freqDirectInput") e.target.hidden = true;
      return;
    }
    if (e.key === " ") { e.preventDefault(); toggleEnabled(); }
    else if (e.key === "ArrowRight" || e.key === "ArrowUp") { e.preventDefault(); stepHz(e.shiftKey ? 0.1 : 1); }
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") { e.preventDefault(); stepHz(e.shiftKey ? -0.1 : -1); }
    else if (e.key.toLowerCase() === "r") setTuningHz(432, "A4");
    else if (e.key.toLowerCase() === "l") { state.scale = state.scale === "log" ? "linear" : "log"; renderTuningUI(); }
    else if (e.key.toLowerCase() === "f") $("fullscreenBtn").click();
    else if (e.key === "Escape") { $("studioGrid").classList.remove("is-fullscreen"); $("fullscreenBtn").textContent = "Fullscreen"; }
  });

  window.addEventListener("beforeunload", () => { if (rafId) cancelAnimationFrame(rafId); stopCurrentSource(); });
  loop();
}

wireEvents();
