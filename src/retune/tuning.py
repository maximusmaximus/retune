"""Pure tuning reference math for A4/C4 conversions, ratios, cents, and octave markers."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Dict, List, Literal, Tuple

DEFAULT_REFERENCE_A4 = 440.0
DEFAULT_TARGET_A4 = 432.0
MIN_A4_HZ = 1.0
MAX_A4_HZ = 20000.0
# In 12-tone equal temperament (12-TET), C4 is 9 semitones below A4.
C4_FROM_A4_SEMITONES = -9.0
_C4_FACTOR = 2.0 ** (C4_FROM_A4_SEMITONES / 12.0)

AnchorNote = Literal["A4", "C4"]


@dataclass(frozen=True)
class TuningSpec:
    """Resolved tuning specification anchored to a reference A4 frequency."""

    target_a4_hz: float
    target_c4_hz: float
    reference_a4_hz: float
    ratio: float
    cents: float
    semitones: float
    anchor: AnchorNote = "A4"

    def to_dict(self) -> Dict[str, float | str]:
        return {
            "target_a4_hz": round(self.target_a4_hz, 6),
            "target_c4_hz": round(self.target_c4_hz, 6),
            "reference_a4_hz": round(self.reference_a4_hz, 6),
            "ratio": self.ratio,
            "cents": round(self.cents, 4),
            "semitones": round(self.semitones, 6),
            "anchor": self.anchor,
        }


def _require_positive_finite(value: float, name: str) -> float:
    f = float(value)
    if not math.isfinite(f) or f <= 0.0:
        raise ValueError(f"{name} must be a positive finite number, got {value!r}")
    return f


def clamp_a4(a4_hz: float, min_hz: float = MIN_A4_HZ, max_hz: float = MAX_A4_HZ) -> float:
    """Clamp an A4 reference frequency to safe audible/sub-audible bounds."""
    f = _require_positive_finite(a4_hz, "a4_hz")
    return min(max(f, min_hz), max_hz)


def a4_to_c4(a4_hz: float) -> float:
    """Convert A4 frequency (Hz) to 12-TET C4 frequency (Hz)."""
    return _require_positive_finite(a4_hz, "a4_hz") * _C4_FACTOR


def c4_to_a4(c4_hz: float) -> float:
    """Convert 12-TET C4 frequency (Hz) to A4 frequency (Hz)."""
    return _require_positive_finite(c4_hz, "c4_hz") / _C4_FACTOR


def ratio_between(target_hz: float, reference_hz: float = DEFAULT_REFERENCE_A4) -> float:
    """Return pitch multiplier target_hz / reference_hz."""
    return _require_positive_finite(target_hz, "target_hz") / _require_positive_finite(
        reference_hz, "reference_hz"
    )


def cents_between(target_hz: float, reference_hz: float = DEFAULT_REFERENCE_A4) -> float:
    """Return musical interval in cents (1200 * log2(target / reference))."""
    return 1200.0 * math.log2(ratio_between(target_hz, reference_hz))


def semitones_between(target_hz: float, reference_hz: float = DEFAULT_REFERENCE_A4) -> float:
    """Return musical interval in semitones (12 * log2(target / reference))."""
    return 12.0 * math.log2(ratio_between(target_hz, reference_hz))


def make_tuning_spec(
    hz: float = DEFAULT_TARGET_A4,
    *,
    anchor: AnchorNote = "A4",
    reference_a4_hz: float = DEFAULT_REFERENCE_A4,
    clamp: bool = True,
) -> TuningSpec:
    """Build a normalized TuningSpec from either A4 or C4 frequency."""
    if anchor not in ("A4", "C4"):
        raise ValueError(f"anchor must be 'A4' or 'C4', got {anchor!r}")
    ref = _require_positive_finite(reference_a4_hz, "reference_a4_hz")
    raw_a4 = _require_positive_finite(hz, "hz") if anchor == "A4" else c4_to_a4(hz)
    target_a4 = clamp_a4(raw_a4) if clamp else raw_a4
    if not clamp and (target_a4 < MIN_A4_HZ or target_a4 > MAX_A4_HZ):
        raise ValueError(
            f"target A4 ({target_a4:.4f} Hz) outside [{MIN_A4_HZ}, {MAX_A4_HZ}] Hz"
        )
    target_c4 = a4_to_c4(target_a4)
    ratio = target_a4 / ref
    cents = 1200.0 * math.log2(ratio)
    return TuningSpec(
        target_a4_hz=target_a4,
        target_c4_hz=target_c4,
        reference_a4_hz=ref,
        ratio=ratio,
        cents=cents,
        semitones=cents / 100.0,
        anchor=anchor,
    )


def octave_markers(
    target_a4_hz: float,
    note: Literal["A", "C"] = "A",
    *,
    min_hz: float = 20.0,
    max_hz: float = 20000.0,
) -> List[Tuple[str, float]]:
    """Return (label, hz) octave reference markers for A0..A9 or C0..C9 inside [min_hz, max_hz]."""
    if note not in ("A", "C"):
        raise ValueError(f"note must be 'A' or 'C', got {note!r}")
    base4 = _require_positive_finite(target_a4_hz, "target_a4_hz")
    if note == "C":
        base4 = a4_to_c4(base4)
    markers: List[Tuple[str, float]] = []
    for octave in range(-2, 12):
        freq = base4 * (2.0 ** (octave - 4))
        if min_hz <= freq <= max_hz and octave >= 0:
            markers.append((f"{note}{octave}", freq))
    return markers


def format_hz(hz: float) -> str:
    """Format frequency compactly without trailing zeros."""
    if hz >= 1000.0:
        return f"{hz:.1f}" if abs(hz - round(hz)) >= 0.05 else f"{round(hz):.0f}"
    if abs(hz - round(hz)) < 1e-6:
        return f"{round(hz):.0f}"
    if abs(hz * 10.0 - round(hz * 10.0)) < 1e-4:
        return f"{hz:.1f}"
    return f"{hz:.2f}"


def format_cents(cents: float) -> str:
    """Format signed cents string (e.g. '-31.77 cents', '+0.00 cents')."""
    if abs(cents) < 0.0005:
        return "0.00 cents"
    return f"{cents:+.2f} cents"
