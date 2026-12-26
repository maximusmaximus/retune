"""Unit tests for real-time DAC clock-drift estimator."""

from __future__ import annotations

import unittest

from retune.clock import ClockDriftEstimator


class TestClockDrift(unittest.TestCase):
    def test_converges_on_positive_drift_and_compensates(self) -> None:
        sr = 48000.0
        true_ppm = 120.0
        est = ClockDriftEstimator(
            sr,
            warmup_seconds=0.5,
            smoothing_seconds=1.0,
            min_update_seconds=0.2,
        )
        t = 0.0
        block = 1024
        # Simulate DAC consuming samples +120 ppm faster than nominal wall time.
        dt = block / (sr * (1.0 + true_ppm * 1e-6))
        for _ in range(300):
            est.observe(block, t)
            t += dt

        snap = est.snapshot()
        self.assertTrue(snap.locked)
        self.assertAlmostEqual(snap.drift_ppm, true_ppm, delta=1.5)

        target = 432.0 / 440.0
        comp = snap.compensated_ratio(target)
        # Actual acoustic ratio = comp * (1 + true_ppm * 1e-6) ≈ target.
        actual = comp * (1.0 + true_ppm * 1e-6)
        self.assertAlmostEqual(actual, target, places=6)

    def test_rejects_scheduling_outliers(self) -> None:
        sr = 48000.0
        est = ClockDriftEstimator(sr, warmup_seconds=0.2, min_update_seconds=0.2, max_abs_ppm=500.0)
        t = 0.0
        dt = 4800 / (sr * (1.0 - 80.0 * 1e-6))
        for _ in range(15):
            est.observe(4800, t)
            t += dt
        before = est.snapshot().drift_ppm
        # Inject a 500 ms OS stall outlier.
        est.observe(4800, t + 0.5)
        snap = est.snapshot()
        self.assertGreaterEqual(snap.outliers_rejected, 1)
        self.assertAlmostEqual(snap.drift_ppm, before, places=6)

    def test_negative_frames_rejected_and_reset(self) -> None:
        est = ClockDriftEstimator(48000.0)
        with self.assertRaises(ValueError):
            est.observe(-1, 0.0)
        est.observe(1024, 0.0)
        est.observe(1024, 1.0)
        est.reset()
        self.assertEqual(est.snapshot().samples_processed, 0)
        self.assertFalse(est.snapshot().locked)


if __name__ == "__main__":
    unittest.main()
