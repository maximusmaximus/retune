// Shared pure tuning math, presets, and formatters for retune Web Studio & Node tests.

export const DEFAULT_REFERENCE_A4 = 440;
export const DEFAULT_TARGET_A4 = 432;
export const MIN_A4_HZ = 1;
export const MAX_A4_HZ = 20000;
export const C4_FROM_A4_SEMITONES = -9;
const C4_FACTOR = Math.pow(2, C4_FROM_A4_SEMITONES / 12);

export const PRESETS = Object.freeze([
  { id: "verdi-432", label: "Verdi 432 Hz", shortLabel: "432", a4Hz: 432, description: "Popular alternative tuning (-31.77 cents vs 440)." },
  { id: "iso-440", label: "ISO 440 Hz", shortLabel: "440", a4Hz: 440, description: "Modern international standard (ISO 16)." },
  { id: "baroque-415", label: "Baroque 415 Hz", shortLabel: "415", a4Hz: 415, description: "Historical pitch (~1 semitone below 440)." },
  { id: "classical-430", label: "Classical 430 Hz", shortLabel: "430", a4Hz: 430, description: "Late 18th-century reference pitch." },
  { id: "french-435", label: "Diapason 435 Hz", shortLabel: "435", a4Hz: 435, description: "1859 French standard concert pitch." },
  { id: "orchestra-442", label: "Orchestra 442 Hz", shortLabel: "442", a4Hz: 442, description: "Modern symphony orchestra pitch." },
  { id: "scientific-c4-256", label: "Scientific C4=256", shortLabel: "C4=256", a4Hz: 256 / C4_FACTOR, description: "Power-of-two scientific pitch (A4 ≈ 430.54 Hz)." },
  { id: "c4-528", label: "C5=528 Hz", shortLabel: "528", a4Hz: 264 / C4_FACTOR, description: "Places C5 at 528 Hz (A4 ≈ 444.00 Hz)." },
  { id: "chorton-466", label: "Chorton 466 Hz", shortLabel: "466", a4Hz: 466, description: "Historical choir pitch (~1 semitone above 440)." },
]);

function requirePositiveFinite(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new RangeError(`${name} must be a positive finite number`);
  }
  return n;
}

export function clampA4(hz, minHz = MIN_A4_HZ, maxHz = MAX_A4_HZ) {
  return Math.min(Math.max(requirePositiveFinite(hz, "a4Hz"), minHz), maxHz);
}

export function a4ToC4(a4Hz) {
  return requirePositiveFinite(a4Hz, "a4Hz") * C4_FACTOR;
}

export function c4ToA4(c4Hz) {
  return requirePositiveFinite(c4Hz, "c4Hz") / C4_FACTOR;
}

export function ratioBetween(targetHz, referenceHz = DEFAULT_REFERENCE_A4) {
  return requirePositiveFinite(targetHz, "targetHz") / requirePositiveFinite(referenceHz, "referenceHz");
}

export function centsBetween(targetHz, referenceHz = DEFAULT_REFERENCE_A4) {
  return 1200 * Math.log2(ratioBetween(targetHz, referenceHz));
}

export function makeTuningSpec(hz = DEFAULT_TARGET_A4, anchor = "A4", referenceA4Hz = DEFAULT_REFERENCE_A4) {
  if (anchor !== "A4" && anchor !== "C4") {
    throw new RangeError(`anchor must be "A4" or "C4", got ${anchor}`);
  }
  const ref = requirePositiveFinite(referenceA4Hz, "referenceA4Hz");
  const rawA4 = anchor === "A4" ? requirePositiveFinite(hz, "hz") : c4ToA4(hz);
  const targetA4Hz = clampA4(rawA4);
  const targetC4Hz = a4ToC4(targetA4Hz);
  const ratio = targetA4Hz / ref;
  const cents = 1200 * Math.log2(ratio);
  return {
    targetA4Hz,
    targetC4Hz,
    referenceA4Hz: ref,
    ratio,
    cents,
    semitones: cents / 100,
    anchor,
  };
}

export function octaveMarkers(targetA4Hz, note = "A", minHz = 20, maxHz = 20000) {
  if (note !== "A" && note !== "C") {
    throw new RangeError(`note must be "A" or "C", got ${note}`);
  }
  const base4 = note === "C" ? a4ToC4(targetA4Hz) : requirePositiveFinite(targetA4Hz, "targetA4Hz");
  const markers = [];
  for (let octave = 0; octave <= 10; octave += 1) {
    const hz = base4 * Math.pow(2, octave - 4);
    if (hz >= minHz && hz <= maxHz) {
      markers.push({ label: `${note}${octave}`, hz, octave });
    }
  }
  return markers;
}

export function formatHz(hz) {
  if (!Number.isFinite(hz)) return "—";
  if (hz >= 1000) {
    return Math.abs(hz - Math.round(hz)) < 0.05 ? `${Math.round(hz)}` : hz.toFixed(1);
  }
  if (Math.abs(hz - Math.round(hz)) < 1e-4) return `${Math.round(hz)}`;
  if (Math.abs(hz * 10 - Math.round(hz * 10)) < 1e-3) return hz.toFixed(1);
  return hz.toFixed(2);
}

export function formatCents(cents) {
  if (!Number.isFinite(cents)) return "—";
  if (Math.abs(cents) < 0.005) return "0.00 cents";
  return `${cents > 0 ? "+" : ""}${cents.toFixed(2)} cents`;
}

export function getPreset(id) {
  const key = String(id || "").toLowerCase();
  return PRESETS.find((p) => p.id === key || p.shortLabel.toLowerCase() === key) || null;
}

export function compensateRatioForClock(targetRatio, driftPpm) {
  const factor = 1 + Number(driftPpm || 0) * 1e-6;
  if (!Number.isFinite(factor) || factor <= 0.5 || factor >= 1.5) return targetRatio;
  return targetRatio / factor;
}
