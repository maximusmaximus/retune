"""Unit tests for hardware resource probing, profiles, and local desktop app routing API."""

from __future__ import annotations

import json
import unittest
import urllib.request
from pathlib import Path

from retune.resources import detect_hardware, list_profiles, recommend_profile, resolve_resource_config
from retune.server import serve_in_background

REPO_ROOT = Path(__file__).resolve().parents[1]
DOCS_DIR = REPO_ROOT / "docs"


class TestResourcesAndServer(unittest.TestCase):
    def test_detect_hardware_and_profiles(self) -> None:
        hw = detect_hardware(probe_gpu=False)
        self.assertGreaterEqual(hw.cpu_cores, 1)
        self.assertIn(hw.recommended_profile, ("eco", "balanced", "studio", "max"))
        self.assertEqual(len(list_profiles()), 4)

        self.assertEqual(recommend_profile(2, 2048, None), "eco")
        self.assertEqual(recommend_profile(8, 16384, None), "balanced")
        self.assertEqual(recommend_profile(16, 32768, 12000), "studio")

        cfg = resolve_resource_config("max", cpu_cores=8, fft_size=12000, worker_threads=6)
        self.assertEqual(cfg.fft_size, 8192)  # snapped to nearest power-of-2 preset
        self.assertEqual(cfg.worker_threads, 6)
        self.assertEqual(cfg.gpu_mode, "webgl")
        self.assertEqual(cfg.spectrum_fps, 120)

        with self.assertRaises(ValueError):
            resolve_resource_config("turbo-ultra")

    def test_local_app_server_api_endpoints(self) -> None:
        server, _thread, url = serve_in_background(DOCS_DIR, port=0, profile="balanced")
        try:
            with urllib.request.urlopen(f"{url}api/status", timeout=5) as resp:
                status = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(status["backend"], "retune-local")
            self.assertIn("hardware", status)
            self.assertIn("routing", status)

            with urllib.request.urlopen(f"{url}api/devices", timeout=5) as resp:
                devs = json.loads(resp.read().decode("utf-8"))
            self.assertIn("inputs", devs)
            self.assertIn("outputs", devs)

            # POST /api/route
            req = urllib.request.Request(
                f"{url}api/route",
                data=json.dumps({"input_device": "Line In", "output_device": "Studio DAC"}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=5) as resp:
                routed = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(routed["routing"]["selected_input"], "Line In")
            self.assertEqual(routed["routing"]["selected_output"], "Studio DAC")

            # POST /api/resources
            req2 = urllib.request.Request(
                f"{url}api/resources",
                data=json.dumps({"profile": "studio", "fft_size": 8192, "gpu_mode": "webgl"}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req2, timeout=5) as resp:
                updated = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(updated["resources"]["profile"], "studio")
            self.assertEqual(updated["resources"]["fft_size"], 8192)
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
