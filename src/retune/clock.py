"""Real-time audio hardware clock-drift estimator with EWMA smoothing and outlier rejection."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Optional


@dataclass(frozen=True)
class ClockDriftSnapshot:
    """Current clock-drift telemetry snapshot."""

    drift_ppm: float
    samples_processed: int
    elapsed_seconds: float
    updates: int
    outliers_rejected: int
    locked: bool

    def compensated_ratio(self, target_ratio: float) -> float:
        """Adjust target pitch ratio to counteract measured hardware clock drift.

        If the DAC clock runs +100 ppm fast, played frequencies come out +100 ppm
        sharp, so we divide the target ratio by (1 + drift_ppm * 1e-6).
        """
        factor = 1.0 + self.drift_ppm * 1e-6
        if factor <= 0.5 or factor >= 1.5 or not math.isfinite(factor):
            return target_ratio
        return target_ratio / factor

    def to_dict(self) -> dict:
        return {
            "drift_ppm": round(self.drift_ppm, 3),
            "samples_processed": self.samples_processed,
            "elapsed_seconds": round(self.elapsed_seconds, 4),
            "updates": self.updates,
            "outliers_rejected": self.outliers_rejected,
            "locked": self.locked,
        }


class ClockDriftEstimator:
    """Estimates actual-vs-nominal sample clock rate in parts per million (ppm).

    Compares cumulative delivered audio frames against a monotonic wall clock,
    ignoring initial warm-up transients and rejecting OS scheduling spikes.
    """

    def __init__(
        self,
        nominal_sample_rate: float,
        *,
        warmup_seconds: float = 0.5,
        smoothing_seconds: float = 4.0,
        max_abs_ppm: float = 2000.0,
        min_update_seconds: float = 0.1,
    ) -> None:
        if nominal_sample_rate <= 0:
            raise ValueError("nominal_sample_rate must be > 0")
        if max_abs_ppm <= 0:
            raise ValueError("max_abs_ppm must be > 0")
        self.nominal_sample_rate = float(nominal_sample_rate)
        self.warmup_seconds = max(0.0, float(warmup_seconds))
        self.smoothing_seconds = max(0.05, float(smoothing_seconds))
        self.max_abs_ppm = float(max_abs_ppm)
        self.min_update_seconds = max(0.01, float(min_update_seconds))
        self.reset()

    def reset(self) -> None:
        """Clear accumulated timing state."""
        self._start_time: Optional[float] = None
        self._last_window_time: Optional[float] = None
        self._window_frames = 0
        self._total_frames = 0
        self._drift_ppm = 0.0
        self._updates = 0
        self._outliers = 0
        self._elapsed = 0.0
        self._warmed_up = False

    def observe(self, frames: int, monotonic_seconds: float) -> ClockDriftSnapshot:
        """Record a delivered audio block of `frames` at timestamp `monotonic_seconds`."""
        if frames < 0:
            raise ValueError(f"frames must be >= 0, got {frames}")
        now = float(monotonic_seconds)
        if not math.isfinite(now):
            return self.snapshot()

        if self._start_time is None:
            self._start_time = now
            self._last_window_time = now
            return self.snapshot()

        self._total_frames += frames
        self._elapsed = max(0.0, now - self._start_time)

        if not self._warmed_up:
            if self._elapsed >= self.warmup_seconds:
                self._warmed_up = True
                self._last_window_time = now
                self._window_frames = 0
            return self.snapshot()

        self._window_frames += frames
        assert self._last_window_time is not None
        dt = now - self._last_window_time
        if dt < self.min_update_seconds:
            return self.snapshot()

        actual_rate = self._window_frames / dt
        instant_ppm = ((actual_rate / self.nominal_sample_rate) - 1.0) * 1e6

        # Reset window regardless so a single stall doesn't corrupt later windows.
        self._last_window_time = now
        self._window_frames = 0

        if not math.isfinite(instant_ppm) or abs(instant_ppm) > self.max_abs_ppm:
            self._outliers += 1
            return self.snapshot()

        alpha = 1.0 - math.exp(-dt / self.smoothing_seconds)
        if self._updates == 0:
            self._drift_ppm = instant_ppm
        else:
            self._drift_ppm += alpha * (instant_ppm - self._drift_ppm)
        self._updates += 1
        return self.snapshot()

    def compensated_ratio(self, target_ratio: float) -> float:
        """Return target_ratio adjusted for the latest smoothed drift estimate."""
        return self.snapshot().compensated_ratio(target_ratio)

    def snapshot(self) -> ClockDriftSnapshot:
        return ClockDriftSnapshot(
            drift_ppm=self._drift_ppm,
            samples_processed=self._total_frames,
            elapsed_seconds=self._elapsed,
            updates=self._updates,
            outliers_rejected=self._outliers,
            locked=self._updates >= 3,
        )
