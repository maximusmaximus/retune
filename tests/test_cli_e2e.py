"""End-to-end CLI smoke tests exercising real subprocess invocations."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

from retune.wav_io import write_wav

REPO_ROOT = Path(__file__).resolve().parents[1]
SRC_DIR = REPO_ROOT / "src"


def _run_cli(*args: str) -> subprocess.CompletedProcess:
    env = os.environ.copy()
    existing = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = str(SRC_DIR) if not existing else f"{SRC_DIR}{os.pathsep}{existing}"
    return subprocess.run(
        [sys.executable, "-m", "retune.cli", *args],
        cwd=str(REPO_ROOT),
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )


class TestCliE2E(unittest.TestCase):
    def test_info_presets_and_doctor_json(self) -> None:
        info = json.loads(_run_cli("info", "--a4", "432", "--json").stdout)
        self.assertAlmostEqual(info["target_a4_hz"], 432.0, places=4)
        self.assertAlmostEqual(info["cents"], -31.7667, places=3)

        presets = json.loads(_run_cli("presets", "--json").stdout)
        self.assertTrue(any(p["id"] == "verdi-432" for p in presets))

        doc = json.loads(_run_cli("doctor", "--json").stdout)
        self.assertIn(doc["os"], ("windows", "macos", "linux"))

    def test_wav_retune_measure_and_batch_pipeline(self) -> None:
        sr = 48000
        t = np.arange(int(sr * 1.2), dtype=np.float64) / sr
        tone = 0.65 * np.sin(2.0 * np.pi * 440.0 * t)
        stereo = np.stack([tone, tone], axis=1)

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            src = tmp_path / "in.wav"
            dst = tmp_path / "out_432.wav"
            write_wav(src, stereo, sr, bit_depth=24)

            retuned = json.loads(
                _run_cli("retune-wav", str(src), str(dst), "--preset", "verdi-432", "--json").stdout
            )
            self.assertEqual(retuned["input_frames"], retuned["output_frames"])
            self.assertTrue(dst.is_file())

            measured = json.loads(
                _run_cli("measure", str(dst), "--expected-hz", "432", "--json").stdout
            )
            self.assertLess(abs(measured["error_cents"]), 0.2)

            # Batch directory smoke test.
            in_dir = tmp_path / "batch_in"
            out_dir = tmp_path / "batch_out"
            in_dir.mkdir()
            write_wav(in_dir / "track1.wav", stereo, sr, bit_depth=16)
            batch_res = json.loads(
                _run_cli("batch", str(in_dir), str(out_dir), "--c4", "256", "--json").stdout
            )
            self.assertEqual(len(batch_res["files"]), 1)
            self.assertTrue(Path(batch_res["files"][0]["output"]).is_file())

    def test_setup_dry_run_and_lifecycle(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            state = Path(tmp) / "state"
            setup_res = json.loads(
                _run_cli(
                    "setup",
                    "--os",
                    "linux",
                    "--a4",
                    "432",
                    "--home-dir",
                    str(home),
                    "--state-dir",
                    str(state),
                    "--json",
                ).stdout
            )
            self.assertEqual(setup_res["os"], "linux")
            self.assertTrue(Path(setup_res["files"][0]["path"]).is_file())

            un_res = json.loads(_run_cli("uninstall", "--state-dir", str(state), "--json").stdout)
            self.assertGreaterEqual(len(un_res["removed"]), 3)


if __name__ == "__main__":
    unittest.main()
