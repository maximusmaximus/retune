"""Optional live audio stream engine powered by sounddevice (PortAudio)."""

from __future__ import annotations

import sys
import time
from typing import Any, Dict, List, Optional

from .clock import ClockDriftEstimator
from .dsp import RealtimeRetuner
from .tuning import make_tuning_spec


def has_sounddevice() -> bool:
    try:
        import sounddevice  # noqa: F401

        return True
    except Exception:
        return False


def list_audio_devices() -> List[Dict[str, Any]]:
    """Return available audio devices via sounddevice, or empty list if unavailable."""
    try:
        import sounddevice as sd
    except Exception:
        return []
    devices = sd.query_devices()
    result: List[Dict[str, Any]] = []
    for idx, dev in enumerate(devices):
        result.append(
            {
                "index": idx,
                "name": str(dev["name"]),
                "max_input_channels": int(dev["max_input_channels"]),
                "max_output_channels": int(dev["max_output_channels"]),
                "default_samplerate": float(dev["default_samplerate"]),
            }
        )
    return result


def run_live_stream(
    *,
    a4_hz: float = 432.0,
    input_device: Optional[int | str] = None,
    output_device: Optional[int | str] = None,
    sample_rate: float = 48000.0,
    block_size: int = 1024,
    channels: int = 2,
    fft_size: int = 2048,
    clock_ppm: Optional[float] = None,
) -> int:
    """Run a live duplex audio retuning loop until Ctrl+C."""
    try:
        import sounddevice as sd
    except ImportError:
        print(
            "Live audio streaming requires optional dependency 'sounddevice'.\n"
            "Install it with:  pip install 'retune-audio[live]'\n"
            "Or use the zero-install browser studio at https://maximusmaximus.github.io/retune/",
            file=sys.stderr,
        )
        return 2

    spec = make_tuning_spec(a4_hz)
    estimator = ClockDriftEstimator(sample_rate) if clock_ppm is None else None
    manual_ratio = (
        spec.ratio / (1.0 + clock_ppm * 1e-6) if clock_ppm is not None else spec.ratio
    )
    retuner = RealtimeRetuner(
        sample_rate=sample_rate,
        channels=channels,
        ratio=manual_ratio,
        fft_size=fft_size,
        clock_estimator=estimator,
    )

    def callback(indata, outdata, frames, _time_info, status):
        if status:
            print(f"[audio] {status}", file=sys.stderr)
        processed = retuner.process(indata, monotonic_seconds=time.monotonic())
        outdata[:] = processed.astype(outdata.dtype, copy=False)

    print(
        f"retune live | A4 = {spec.target_a4_hz:.2f} Hz ({spec.cents:+.2f} cents) | "
        f"{int(sample_rate)} Hz, block={block_size}, latency≈{retuner.latency_ms:.1f} ms"
    )
    print("Press Ctrl+C to stop.")
    try:
        with sd.Stream(
            samplerate=sample_rate,
            blocksize=block_size,
            device=(input_device, output_device),
            channels=channels,
            dtype="float32",
            callback=callback,
        ):
            while True:
                time.sleep(2.0)
                if estimator is not None:
                    snap = estimator.snapshot()
                    if snap.updates > 0:
                        state = "locked" if snap.locked else "warming"
                        print(
                            f"\rclock drift: {snap.drift_ppm:+.1f} ppm ({state})   ",
                            end="",
                            flush=True,
                        )
    except KeyboardInterrupt:
        print("\nStopped.")
        return 0
