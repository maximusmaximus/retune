"""Unit tests for the cross-platform system-tray controller and badge renderer."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from retune.tray import TrayController, TrayState, render_tray_icon


class TestTray(unittest.TestCase):
    def test_controller_state_persistence_and_callbacks(self) -> None:
        events: list[TrayState] = []
        opened: list[str] = []

        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "tray.json"
            ctrl = TrayController(
                a4_hz=432.0,
                enabled=True,
                state_path=state_path,
                on_change=events.append,
                open_browser=opened.append,
            )
            self.assertIn("ON", ctrl.status_text())
            self.assertIn("432", ctrl.status_text())

            ctrl.toggle()
            self.assertFalse(ctrl.snapshot().enabled)
            self.assertIn("OFF", ctrl.tooltip_text())

            ctrl.step(1.0)
            self.assertAlmostEqual(ctrl.snapshot().a4_hz, 433.0, places=6)

            ctrl.set_a4(99999.0)
            self.assertEqual(ctrl.snapshot().a4_hz, 20000.0)

            ctrl.set_a4(415.0)
            ctrl.set_enabled(True)
            ctrl.set_profile("studio")
            self.assertEqual(ctrl.snapshot().profile, "studio")
            ctrl.open_studio()
            self.assertEqual(len(opened), 1)
            self.assertGreaterEqual(len(events), 6)

            persisted = json.loads(state_path.read_text(encoding="utf-8"))
            self.assertEqual(persisted["a4_hz"], 415.0)
            self.assertTrue(persisted["enabled"])
            self.assertEqual(persisted["profile"], "studio")

            # Reloading into a new controller restores saved tuning and resource profile.
            ctrl2 = TrayController(state_path=state_path)
            self.assertEqual(ctrl2.snapshot().a4_hz, 415.0)
            self.assertTrue(ctrl2.snapshot().enabled)
            self.assertEqual(ctrl2.snapshot().profile, "studio")

    def test_hotkey_map_executes_actions(self) -> None:
        ctrl = TrayController(a4_hz=432.0, enabled=True)
        hmap = ctrl.build_hotkey_map()
        self.assertIn("<ctrl>+<alt>+r", hmap)
        self.assertIn("<ctrl>+<alt>+<up>", hmap)
        self.assertIn("<ctrl>+<alt>+<down>", hmap)
        hmap["<ctrl>+<alt>+r"]()
        self.assertFalse(ctrl.snapshot().enabled)
        hmap["<ctrl>+<alt>+<up>"]()
        self.assertEqual(ctrl.snapshot().a4_hz, 433.0)
        hmap["<ctrl>+<alt>+<down>"]()
        self.assertEqual(ctrl.snapshot().a4_hz, 432.0)

    def test_render_tray_icon_when_pillow_available(self) -> None:
        try:
            import PIL  # noqa: F401
        except ImportError:
            self.skipTest("Pillow not installed")
        img_on = render_tray_icon(432.0, True, size=64)
        img_off = render_tray_icon(432.0, False, size=64)
        self.assertEqual(img_on.size, (64, 64))
        self.assertEqual(img_on.mode, "RGBA")
        # ON (amber ring) and OFF (slate ring) icons must visually differ.
        self.assertNotEqual(img_on.tobytes(), img_off.tobytes())


if __name__ == "__main__":
    unittest.main()
