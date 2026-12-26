"""Curated historical/modern tuning presets and statistical ABX test helper."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple

from .tuning import c4_to_a4


@dataclass(frozen=True)
class TuningPreset:
    """Named concert pitch preset."""

    id: str
    label: str
    short_label: str
    a4_hz: float
    description: str

    def to_dict(self) -> Dict[str, str | float]:
        return {
            "id": self.id,
            "label": self.label,
            "short_label": self.short_label,
            "a4_hz": self.a4_hz,
            "description": self.description,
        }


PRESETS: Tuple[TuningPreset, ...] = (
    TuningPreset(
        id="verdi-432",
        label="Verdi 432 Hz",
        short_label="432 Hz",
        a4_hz=432.0,
        description="Popular alternative tuning (-31.77 cents vs A4=440).",
    ),
    TuningPreset(
        id="iso-440",
        label="ISO 440 Hz",
        short_label="440 Hz",
        a4_hz=440.0,
        description="Modern international concert pitch standard (ISO 16).",
    ),
    TuningPreset(
        id="baroque-415",
        label="Baroque 415 Hz",
        short_label="415 Hz",
        a4_hz=415.0,
        description="Common historical pitch, ~1 semitone below A4=440.",
    ),
    TuningPreset(
        id="classical-430",
        label="Classical 430 Hz",
        short_label="430 Hz",
        a4_hz=430.0,
        description="Late 18th-century Classical era reference.",
    ),
    TuningPreset(
        id="french-435",
        label="Diapason Normal 435 Hz",
        short_label="435 Hz",
        a4_hz=435.0,
        description="1859 French standard concert pitch.",
    ),
    TuningPreset(
        id="orchestra-442",
        label="Orchestra 442 Hz",
        short_label="442 Hz",
        a4_hz=442.0,
        description="Modern European symphony orchestra standard.",
    ),
    TuningPreset(
        id="scientific-c4-256",
        label="Scientific C4=256 Hz",
        short_label="C4=256",
        a4_hz=c4_to_a4(256.0),
        description="Sauveur scientific pitch where C4 is an exact power of two (A4 ≈ 430.54 Hz).",
    ),
    TuningPreset(
        id="c4-528",
        label="C5=528 Hz (A4 ≈ 444)",
        short_label="528 Hz",
        a4_hz=c4_to_a4(264.0),
        description="Places C5 at 528 Hz and C4 at 264 Hz (A4 ≈ 444.00 Hz).",
    ),
    TuningPreset(
        id="chorton-466",
        label="Chorton 466 Hz",
        short_label="466 Hz",
        a4_hz=466.0,
        description="Historical German choir/organ pitch (~1 semitone above A4=440).",
    ),
)

_PRESET_BY_ID: Dict[str, TuningPreset] = {p.id: p for p in PRESETS}


def get_preset(identifier: str) -> Optional[TuningPreset]:
    """Lookup preset by id (case-insensitive) or exact short label."""
    key = identifier.strip().lower()
    if key in _PRESET_BY_ID:
        return _PRESET_BY_ID[key]
    for p in PRESETS:
        if p.short_label.lower() == key or p.label.lower() == key:
            return p
    return None


def list_presets() -> List[TuningPreset]:
    """Return presets in curated display order."""
    return list(PRESETS)


def abx_binomial_pvalue(correct: int, trials: int) -> float:
    """Exact one-tailed binomial p-value for H0: p = 0.5 in a blind ABX test.

    Computes P(X >= correct) for X ~ Binomial(trials, 0.5).
    """
    if trials < 0:
        raise ValueError(f"trials must be >= 0, got {trials}")
    if correct < 0 or correct > trials:
        raise ValueError(f"correct ({correct}) must be in [0, {trials}]")
    if trials == 0:
        return 1.0
    total = 0.0
    # Compute in log space for numerical stability on large trial counts.
    log_denom = trials * math.log(2.0)
    for k in range(correct, trials + 1):
        log_prob = (
            math.lgamma(trials + 1)
            - math.lgamma(k + 1)
            - math.lgamma(trials - k + 1)
            - log_denom
        )
        total += math.exp(log_prob)
    return min(1.0, max(0.0, total))
