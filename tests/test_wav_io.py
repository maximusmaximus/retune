"""Unit tests for dependency-free WAV reader/writer."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

import numpy as np

from retune.wav_io import read_wav, write_wav


class TestWavIO(unittest.TestCase):
    def test_roundtrip_16_24_32_and_float(self) -> None:
        sr = 48000
        t = np.arange(sr // 4, dtype=np.float64) / sr
        left = 0.6 * np.sin(2.0 * np.pi * 440.0 * t)
        right = 0.4 * np.cos(2.0 * np.pi * 660.0 * t)
        stereo = np.stack([left, right], axis=1)

        with tempfile.TemporaryDirectory() as tmp:
            for depth, tol in ((16, 1e-4), (24, 1e-6), (32, 1e-7)):
                p = Path(tmp) / f"pcm_{depth}.wav"
                write_wav(p, stereo, sr, bit_depth=depth)
                wav = read_wav(p)
                self.assertEqual(wav.sample_rate, sr)
                self.assertEqual(wav.channels, 2)
                self.assertEqual(wav.frames, stereo.shape[0])
                self.assertLess(float(np.max(np.abs(wav.samples - stereo))), tol)

            pf = Path(tmp) / "float32.wav"
            write_wav(pf, stereo, sr, bit_depth=32, float_format=True)
            wf = read_wav(pf)
            self.assertEqual(wf.audio_format, 3)
            self.assertLess(float(np.max(np.abs(wf.samples - stereo))), 1e-6)

    def test_mono_and_nan_sanitization(self) -> None:
        sr = 44100
        mono = np.array([0.0, float("nan"), float("inf"), float("-inf"), 0.5, -0.5])
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "mono.wav"
            write_wav(p, mono, sr, bit_depth=16)
            wav = read_wav(p)
            self.assertEqual(wav.channels, 1)
            self.assertTrue(np.all(np.isfinite(wav.samples)))
            self.assertEqual(wav.samples[1, 0], 0.0)
            self.assertAlmostEqual(wav.samples[2, 0], 1.0, places=3)
            self.assertAlmostEqual(wav.samples[3, 0], -1.0, places=3)

    def test_invalid_file_raises(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bad = Path(tmp) / "bad.wav"
            bad.write_bytes(b"not a wave file")
            with self.assertRaises(ValueError):
                read_wav(bad)


if __name__ == "__main__":
    unittest.main()
