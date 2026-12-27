"""Optional live audio stream engine powered by sounddevice (PortAudio)."""

from __future__ import annotations

import sys
import time
from typing import Any, Dict, List, Optional

from .clock import ClockDriftEstimator
from .dsp import RealtimeRetuner, measure_peak_frequency
from .resources import resolve_resource_config
from .tuning import cents_between, make_tuning_spec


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
    block_size: Optional[int] = None,
    channels: int = 2,
    fft_size: Optional[int] = None,
    clock_ppm: Optional[float] = None,
    profile: str = "balanced",
) -> int:
    """Run a live duplex audio retuning loop with IN/OUT peak telemetry until Ctrl+C."""
    try:
        import numpy as np
        import sounddevice as sd
    except ImportError:
        print(
            "Live audio streaming requires optional dependency 'sounddevice'.\n"
            "Install it with:  pip install 'retune-audio[live]'\n"
            "Or use the zero-install browser studio at https://maximusmaximus.github.io/retune/",
            file=sys.stderr,
        )
        return 2

    res = resolve_resource_config(profile, fft_size=fft_size, block_size=block_size)
    eff_block = res.block_size
    eff_fft = res.fft_size

    spec = make_tuning_spec(a4_hz)
    estimator = ClockDriftEstimator(sample_rate) if clock_ppm is None else None
    manual_ratio = (
        spec.ratio / (1.0 + clock_ppm * 1e-6) if clock_ppm is not None else spec.ratio
    )
    retuner = RealtimeRetuner(
        sample_rate=sample_rate,
        channels=channels,
        ratio=manual_ratio,
        fft_size=eff_fft,
        clock_estimator=estimator,
    )
    meter = {"in_db": -120.0, "out_db": -120.0, "in_hz": 0.0, "out_hz": 0.0}
    meter_buf_in = np.zeros((max(8192, eff_fft * 2), channels), dtype=np.float64)
    meter_buf_out = np.zeros_like(meter_buf_in)

    def callback(indata, outdata, frames, _time_info, status):
        if status:
            print(f"[audio] {status}", file=sys.stderr)
        in_f = np.asarray(indata, dtype=np.float64)
        processed = retuner.process(in_f, monotonic_seconds=time.monotonic())
        outdata[:] = processed.astype(outdata.dtype, copy=False)
        in_rms = float(np.sqrt(np.mean(in_f * in_f) + 1e-18))
        out_rms = float(np.sqrt(np.mean(processed * processed) + 1e-18))
        meter["in_db"] = 20.0 * np.log10(max(in_rms, 1e-9))
        meter["out_db"] = 20.0 * np.log10(max(out_rms, 1e-9))
        n = min(frames, meter_buf_in.shape[0])
        meter_buf_in[:-n] = meter_buf_in[n:]
        meter_buf_in[-n:] = in_f[:n]
        meter_buf_out[:-n] = meter_buf_out[n:]
        meter_buf_out[-n:] = processed[:n]

    in_label = input_device if input_device is not None else "default input"
    out_label = output_device if output_device is not None else "default output"
    print(
        f"retune live [{res.profile}] | {in_label} -> A4={spec.target_a4_hz:.2f} Hz ({spec.cents:+.2f}¢) -> {out_label}\n"
        f"{int(sample_rate)} Hz · block={eff_block} · FFT={eff_fft} · latency≈{retuner.latency_ms:.1f} ms"
    )
    print("Press Ctrl+C to stop.")
    try:
        with sd.Stream(
            samplerate=sample_rate,
            blocksize=eff_block,
            device=(input_device, output_device),
            channels=channels,
            dtype="float32",
            callback=callback,
        ):
            while True:
                time.sleep(1.0)
                in_m = measure_peak_frequency(meter_buf_in, sample_rate, trim_fraction=0.0)
                out_m = measure_peak_frequency(meter_buf_out, sample_rate, trim_fraction=0.0)
                delta = (
                    f"{cents_between(out_m.frequency_hz, in_m.frequency_hz):+.1f}¢"
                    if in_m.frequency_hz > 25 and out_m.frequency_hz > 25
                    else "—"
                )
                drift_txt = ""
                if estimator is not None:
                    snap = estimator.snapshot()
                    if snap.updates > 0:
                        drift_txt = f" | drift {snap.drift_ppm:+.1f} ppm"
                print(
                    f"\rIN {in_m.frequency_hz:6.1f} Hz ({meter['in_db']:5.1f} dB)  ->  "
                    f"OUT {out_m.frequency_hz:6.1f} Hz ({meter['out_db']:5.1f} dB)  [Δ {delta}]{drift_txt}   ",
                    end="",
                    flush=True,
                )
    except KeyboardInterrupt:
        print("\nStopped.")
        return 0
