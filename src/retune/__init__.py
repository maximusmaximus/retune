"""retune: Open-source cross-platform audio retuning toolkit."""

from .clock import ClockDriftEstimator, ClockDriftSnapshot
from .dsp import (
    PitchMeasure,
    RealtimeRetuner,
    measure_peak_frequency,
    retune_array,
    retune_phase_vocoder,
    retune_varispeed,
)
from .presets import PRESETS, TuningPreset, abx_binomial_pvalue, get_preset
from .tuning import (
    C4_FROM_A4_SEMITONES,
    DEFAULT_REFERENCE_A4,
    DEFAULT_TARGET_A4,
    MAX_A4_HZ,
    MIN_A4_HZ,
    TuningSpec,
    a4_to_c4,
    c4_to_a4,
    cents_between,
    clamp_a4,
    make_tuning_spec,
    octave_markers,
    ratio_between,
    semitones_between,
)
from .wav_io import WavData, read_wav, write_wav

__version__ = "1.0.0"

__all__ = [
    "__version__",
    "C4_FROM_A4_SEMITONES",
    "ClockDriftEstimator",
    "ClockDriftSnapshot",
    "DEFAULT_REFERENCE_A4",
    "DEFAULT_TARGET_A4",
    "MAX_A4_HZ",
    "MIN_A4_HZ",
    "PRESETS",
    "PitchMeasure",
    "RealtimeRetuner",
    "TuningPreset",
    "TuningSpec",
    "WavData",
    "a4_to_c4",
    "abx_binomial_pvalue",
    "c4_to_a4",
    "cents_between",
    "clamp_a4",
    "get_preset",
    "make_tuning_spec",
    "measure_peak_frequency",
    "octave_markers",
    "ratio_between",
    "read_wav",
    "retune_array",
    "retune_phase_vocoder",
    "retune_varispeed",
    "semitones_between",
    "write_wav",
]
