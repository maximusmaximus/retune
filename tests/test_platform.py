"""Unit tests for cross-platform OS setup, doctor, and clean uninstall."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from retune.platform import detect_os, run_doctor, run_setup, run_uninstall


class TestPlatformSetup(unittest.TestCase):
    def test_detect_os_returns_supported_name(self) -> None:
        self.assertIn(detect_os(), ("windows", "macos", "linux"))

    def test_doctor_shape(self) -> None:
        report = run_doctor()
        self.assertIn(report["os"], ("windows", "macos", "linux"))
        self.assertIsInstance(report["checks"], list)
        self.assertGreaterEqual(len(report["checks"]), 2)
        self.assertIsInstance(report["recommendations"], list)

    def test_linux_setup_and_uninstall_roundtrip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            state = Path(tmp) / "state"
            # Dry-run writes nothing.
            dry = run_setup(target_os="linux", a4_hz=432.0, dry_run=True, state_dir=state, home_dir=home)
            self.assertTrue(dry["dry_run"])
            self.assertFalse((state / "state.json").exists())

            applied = run_setup(target_os="linux", a4_hz=432.0, dry_run=False, state_dir=state, home_dir=home)
            self.assertEqual(len(applied["files"]), 2)
            pw_path = Path(applied["files"][0]["path"])
            conf = pw_path.read_text(encoding="utf-8")
            self.assertIn("libpipewire-module-filter-chain", conf)
            self.assertIn("-31.7667", conf)
            self.assertIn('inputs  = [ "retune_pitch_l:Input" "retune_pitch_r:Input" ]', conf)
            self.assertIn('outputs = [ "retune_pitch_l:Output" "retune_pitch_r:Output" ]', conf)

            manifest = json.loads((state / "state.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["os"], "linux")

            removed = run_uninstall(dry_run=False, state_dir=state)
            self.assertGreaterEqual(len(removed["removed"]), 3)
            self.assertFalse(pw_path.exists())
            self.assertFalse((state / "state.json").exists())

    def test_macos_setup_and_uninstall_roundtrip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            state = Path(tmp) / "state"
            res = run_setup(target_os="macos", a4_hz=415.0, state_dir=state, home_dir=home)
            plist_path = Path(res["files"][0]["path"])
            xml = plist_path.read_text(encoding="utf-8")
            self.assertIn("io.openretune.agent", xml)
            self.assertIn("415.0000", xml)
            run_uninstall(state_dir=state)
            self.assertFalse(plist_path.exists())

    def test_windows_setup_and_uninstall_roundtrip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            state = Path(tmp) / "state"
            res = run_setup(target_os="windows", a4_hz=432.0, state_dir=state, home_dir=home)
            cmd_path = Path(res["files"][0]["path"])
            body = cmd_path.read_text(encoding="utf-8")
            self.assertIn("retune.cli live --a4 432.0000", body)
            run_uninstall(state_dir=state)
            self.assertFalse(cmd_path.exists())


if __name__ == "__main__":
    unittest.main()
