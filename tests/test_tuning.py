"""Unit tests for tuning reference math, presets, and ABX statistics."""

from __future__ import annotations

import math
import unittest

from retune.presets import PRESETS, abx_binomial_pvalue, get_preset
from retune.tuning import (
    DEFAULT_REFERENCE_A4,
    MAX_A4_HZ,
    MIN_A4_HZ,
    a4_to_c4,
    c4_to_a4,
    cents_between,
    clamp_a4,
    format_cents,
    format_hz,
    make_tuning_spec,
    octave_markers,
    ratio_between,
    semitones_between,
)


class TestTuning(unittest.TestCase):
    def test_432_spec_matches_expected_interval(self) -> None:
        spec = make_tuning_spec(432.0)
        self.assertAlmostEqual(spec.target_a4_hz, 432.0, places=9)
        self.assertAlmostEqual(spec.reference_a4_hz, DEFAULT_REFERENCE_A4, places=9)
        self.assertAlmostEqual(spec.ratio, 432.0 / 440.0, places=12)
        self.assertAlmostEqual(spec.cents, -31.76665363, places=5)
        self.assertAlmostEqual(spec.semitones, spec.cents / 100.0, places=9)
        self.assertAlmostEqual(spec.target_c4_hz, 256.86876, places=4)

    def test_440_is_identity(self) -> None:
        spec = make_tuning_spec(440.0)
        self.assertAlmostEqual(spec.ratio, 1.0, places=12)
        self.assertAlmostEqual(spec.cents, 0.0, places=12)
        self.assertEqual(format_cents(spec.cents), "0.00 cents")

    def test_a4_c4_roundtrip(self) -> None:
        for a4 in (27.5, 415.0, 432.0, 440.0, 444.0, 880.0):
            self.assertAlmostEqual(c4_to_a4(a4_to_c4(a4)), a4, places=9)

    def test_c4_anchor_spec(self) -> None:
        spec = make_tuning_spec(256.0, anchor="C4")
        self.assertAlmostEqual(spec.target_c4_hz, 256.0, places=9)
        self.assertAlmostEqual(spec.target_a4_hz, 430.5389646, places=5)
        self.assertEqual(spec.anchor, "C4")

    def test_clamping_and_validation(self) -> None:
        self.assertEqual(clamp_a4(0.1), MIN_A4_HZ)
        self.assertEqual(clamp_a4(99999.0), MAX_A4_HZ)
        with self.assertRaises(ValueError):
            make_tuning_spec(0.0)
        with self.assertRaises(ValueError):
            make_tuning_spec(-432.0)
        with self.assertRaises(ValueError):
            make_tuning_spec(float("nan"))
        with self.assertRaises(ValueError):
            make_tuning_spec(float("inf"))
        with self.assertRaises(ValueError):
            make_tuning_spec(432.0, anchor="B4")  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            make_tuning_spec(0.5, clamp=False)

    def test_intervals_and_octave_markers(self) -> None:
        self.assertAlmostEqual(ratio_between(880.0, 440.0), 2.0, places=12)
        self.assertAlmostEqual(cents_between(880.0, 440.0), 1200.0, places=9)
        self.assertAlmostEqual(semitones_between(880.0, 440.0), 12.0, places=9)

        a_marks = dict(octave_markers(432.0, "A"))
        self.assertAlmostEqual(a_marks["A4"], 432.0, places=9)
        self.assertAlmostEqual(a_marks["A2"], 108.0, places=9)
        self.assertAlmostEqual(a_marks["A0"], 27.0, places=9)
        self.assertAlmostEqual(a_marks["A6"], 1728.0, places=9)

        c_marks = dict(octave_markers(432.0, "C"))
        self.assertAlmostEqual(c_marks["C4"], a4_to_c4(432.0), places=9)
        self.assertAlmostEqual(c_marks["C5"], a4_to_c4(432.0) * 2.0, places=9)

    def test_formatters(self) -> None:
        self.assertEqual(format_hz(432.0), "432")
        self.assertEqual(format_hz(430.5), "430.5")
        self.assertEqual(format_hz(430.54), "430.54")
        self.assertEqual(format_hz(1728.0), "1728")
        self.assertEqual(format_cents(-31.7666), "-31.77 cents")
        self.assertEqual(format_cents(15.2), "+15.20 cents")

    def test_presets_and_lookup(self) -> None:
        self.assertGreaterEqual(len(PRESETS), 8)
        self.assertIsNotNone(get_preset("verdi-432"))
        self.assertIsNotNone(get_preset("432 Hz"))
        self.assertIsNone(get_preset("nonexistent"))
        for p in PRESETS:
            self.assertTrue(MIN_A4_HZ <= p.a4_hz <= MAX_A4_HZ)
            self.assertTrue(math.isfinite(p.a4_hz))

    def test_abx_binomial_pvalue(self) -> None:
        self.assertEqual(abx_binomial_pvalue(0, 0), 1.0)
        self.assertAlmostEqual(abx_binomial_pvalue(1, 1), 0.5, places=12)
        self.assertAlmostEqual(abx_binomial_pvalue(4, 4), 1.0 / 16.0, places=12)
        self.assertAlmostEqual(abx_binomial_pvalue(8, 10), 56.0 / 1024.0, places=12)
        self.assertLess(abx_binomial_pvalue(9, 10), 0.05)
        self.assertAlmostEqual(abx_binomial_pvalue(0, 10), 1.0, places=12)
        with self.assertRaises(ValueError):
            abx_binomial_pvalue(5, 4)


if __name__ == "__main__":
    unittest.main()
