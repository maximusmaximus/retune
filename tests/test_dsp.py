"""Acoustic accuracy & safety unit tests for DSP phase vocoder, varispeed, and realtime retuner."""

from __future__ import annotations

import unittest

import numpy as np

from retune.dsp import (
    RealtimeRetuner,
    measure_peak_frequency,
    retune_array,
    retune_phase_vocoder,
    retune_varispeed,
)
from retune.tuning import cents_between


class TestDSP(unittest.TestCase):
    def test_432hz_accuracy_across_41hz_to_4khz(self) -> None:
        """Verify tempo-unchanged retuning lands well within 0.2 cents from 41 Hz to 4 kHz."""
        sr = 48000
        duration = 1.6
        t = np.arange(int(sr * duration), dtype=np.float64) / sr
        ratio = 432.0 / 440.0

        for freq_hz in (41.2, 82.4, 110.0, 220.0, 440.0, 1000.0, 2000.0, 4000.0):
            tone = 0.7 * np.sin(2.0 * np.pi * freq_hz * t)
            out = retune_phase_vocoder(tone, ratio, fft_size=8192, phase_lock=True)
            # Exact duration preserved to the single sample (0% tempo drift).
            self.assertEqual(out.shape, tone.shape)
            self.assertTrue(np.all(np.isfinite(out)))

            expected = freq_hz * ratio
            measured = measure_peak_frequency(
                out,
                sr,
                min_hz=max(20.0, expected * 0.8),
                max_hz=expected * 1.2,
            )
            err_cents = abs(cents_between(measured.frequency_hz, expected))
            self.assertLess(
                err_cents,
                0.2,
                msg=f"freq={freq_hz} Hz -> expected={expected:.4f}, got={measured.frequency_hz:.4f} ({err_cents:.4f} cents)",
            )

    def test_upward_and_wider_shifts(self) -> None:
        sr = 48000
        t = np.arange(int(sr * 1.2), dtype=np.float64) / sr
        tone = 0.7 * np.sin(2.0 * np.pi * 440.0 * t)
        for target_a4 in (415.0, 430.0, 442.0, 466.0, 493.88):
            ratio = target_a4 / 440.0
            out = retune_phase_vocoder(tone, ratio, fft_size=8192)
            self.assertEqual(out.shape, tone.shape)
            m = measure_peak_frequency(out, sr, min_hz=300.0, max_hz=600.0)
            self.assertLess(abs(cents_between(m.frequency_hz, target_a4)), 0.25)

    def test_stereo_independence_preserved(self) -> None:
        sr = 48000
        t = np.arange(sr, dtype=np.float64) / sr
        left = 0.7 * np.sin(2.0 * np.pi * 440.0 * t)
        right = np.zeros_like(left)
        stereo = np.stack([left, right], axis=1)
        out = retune_phase_vocoder(stereo, 432.0 / 440.0, fft_size=4096)
        self.assertEqual(out.shape, stereo.shape)
        self.assertGreater(float(np.max(np.abs(out[:, 0]))), 0.3)
        self.assertLess(float(np.max(np.abs(out[:, 1]))), 1e-8)

    def test_varispeed_changes_pitch_and_duration(self) -> None:
        sr = 48000
        t = np.arange(sr, dtype=np.float64) / sr
        tone = 0.7 * np.sin(2.0 * np.pi * 440.0 * t)
        ratio = 432.0 / 440.0
        out = retune_varispeed(tone, ratio)
        self.assertEqual(out.shape[0], int(round(sr / ratio)))
        m = measure_peak_frequency(out, sr, min_hz=350.0, max_hz=500.0)
        self.assertLess(abs(cents_between(m.frequency_hz, 432.0)), 0.1)

    def test_silence_identity_and_nan_safety(self) -> None:
        sr = 48000
        silence = np.zeros((sr // 4, 2), dtype=np.float64)
        out = retune_array(silence, 432.0 / 440.0)
        self.assertEqual(out.shape, silence.shape)
        self.assertEqual(float(np.max(np.abs(out))), 0.0)

        dirty = np.array([0.0, float("nan"), 0.2, -0.2] * 2048)
        out_dirty = retune_phase_vocoder(dirty, 432.0 / 440.0, fft_size=2048)
        self.assertTrue(np.all(np.isfinite(out_dirty)))

        tone = np.sin(2.0 * np.pi * 440.0 * np.arange(4096) / sr)
        same = retune_phase_vocoder(tone, 1.0)
        np.testing.assert_allclose(same, tone)

    def test_realtime_retuner_streaming_and_click_free_toggle(self) -> None:
        sr = 48000
        block = 512
        total_blocks = 120
        t = np.arange(block * total_blocks, dtype=np.float64) / sr
        sig = np.stack([0.5 * np.sin(2.0 * np.pi * 440.0 * t)] * 2, axis=1)

        rt = RealtimeRetuner(sr, channels=2, ratio=432.0 / 440.0, enabled=True, fft_size=2048, crossfade_ms=20.0)
        chunks = []
        for idx in range(total_blocks):
            if idx == 50:
                rt.enabled = False
            elif idx == 80:
                rt.enabled = True
            chunk = rt.process(sig[idx * block : (idx + 1) * block])
            self.assertEqual(chunk.shape, (block, 2))
            self.assertTrue(np.all(np.isfinite(chunk)))
            chunks.append(chunk)

        joined = np.concatenate(chunks, axis=0)
        # Check steady wet pitch in block range 20..45 (well after latency prime, before toggle).
        wet_seg = joined[20 * block : 48 * block]
        m_wet = measure_peak_frequency(wet_seg, sr, min_hz=350.0, max_hz=500.0, trim_fraction=0.05)
        self.assertLess(abs(cents_between(m_wet.frequency_hz, 432.0)), 1.5)

        # Check steady bypassed dry pitch in block range 60..78.
        dry_seg = joined[60 * block : 78 * block]
        m_dry = measure_peak_frequency(dry_seg, sr, min_hz=350.0, max_hz=500.0, trim_fraction=0.05)
        self.assertLess(abs(cents_between(m_dry.frequency_hz, 440.0)), 0.5)

        # Check max sample-to-sample jump across toggles (no harsh step/click > 0.25).
        diffs = np.max(np.abs(np.diff(joined[48 * block : 56 * block], axis=0)))
        self.assertLess(float(diffs), 0.25)


if __name__ == "__main__":
    unittest.main()
