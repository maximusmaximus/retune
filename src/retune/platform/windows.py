"""Windows zero-admin dynamic audio launcher helper (never modifies audiosrv or registry)."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Dict

from ..live import list_audio_devices
from ..tuning import make_tuning_spec


def detect_virtual_cable() -> Dict[str, Any]:
    """Check whether VB-Cable or another virtual loopback device is visible to sounddevice."""
    devices = list_audio_devices()
    if not devices:
        return {
            "found": False,
            "detail": "install 'retune-audio[live]' to probe WASAPI endpoints, or install VB-Cable for system-wide routing",
        }
    keywords = ("cable", "vb-audio", "blackhole", "voicemeeter", "virtual", "loopback")
    matches = [d["name"] for d in devices if any(k in d["name"].lower() for k in keywords)]
    if matches:
        return {"found": True, "detail": f"detected: {', '.join(sorted(set(matches))[:3])}"}
    return {
        "found": False,
        "detail": "no virtual loopback cable found (optional: winget install VB-Audio.Cable)",
    }


def render_windows_launcher(a4_hz: float) -> str:
    spec = make_tuning_spec(a4_hz)
    return (
        "@echo off\r\n"
        f"title retune live (A4 = {spec.target_a4_hz:.2f} Hz)\r\n"
        f"echo Starting retune at A4 = {spec.target_a4_hz:.2f} Hz ({spec.cents:+.2f} cents)...\r\n"
        f"py -3 -m retune.cli live --a4 {spec.target_a4_hz:.4f}\r\n"
        "pause\r\n"
    )


def build_setup_plan(*, home: Path, a4_hz: float = 432.0) -> Dict[str, Any]:
    spec = make_tuning_spec(a4_hz)
    appdata = os.environ.get("APPDATA")
    if appdata and home == Path.home():
        startup_dir = Path(appdata) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup"
    else:
        startup_dir = home / "AppData" / "Roaming" / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup"
    launcher = startup_dir / "retune-launcher.cmd"
    return {
        "files": [
            {
                "path": str(launcher),
                "purpose": "Zero-admin Windows Startup launcher (no audiosrv restart, no UAC prompt)",
                "content": render_windows_launcher(spec.target_a4_hz),
            }
        ],
        "instructions": [
            "Optional for system-wide Windows routing: install VB-Cable (zero restarts, zero per-device reinstalls).",
            "Set 'CABLE Input' as Windows default output, then run: retune live --input-device 'CABLE Output' --a4 "
            f"{spec.target_a4_hz:.2f}",
            "Unlike kernel APO installers, adding new USB or Bluetooth headphones later requires NO reinstall.",
            "Note: ASIO and WASAPI Exclusive Mode apps intentionally bypass Windows shared audio.",
            "Remove the startup launcher cleanly anytime with: retune uninstall",
        ],
    }
