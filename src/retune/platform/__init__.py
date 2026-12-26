"""Cross-platform OS audio setup, diagnostics, and reversible uninstallation."""

from __future__ import annotations

import json
import os
import platform as std_platform
import shutil
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

from ..live import has_sounddevice
from . import linux, macos, windows


def detect_os() -> str:
    """Return canonical OS identifier: 'windows', 'macos', or 'linux'."""
    if sys.platform.startswith("win"):
        return "windows"
    if sys.platform == "darwin":
        return "macos"
    return "linux"


def default_state_dir(home_dir: Optional[Path] = None) -> Path:
    base = home_dir or Path.home()
    if detect_os() == "windows" and home_dir is None:
        appdata = os.environ.get("APPDATA")
        if appdata:
            return Path(appdata) / "retune"
    return base / ".config" / "retune"


def _write_atomic(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(content, encoding="utf-8", newline="\n")
    tmp.replace(path)


def run_doctor() -> Dict[str, Any]:
    """Inspect current OS audio environment without making any changes."""
    os_name = detect_os()
    checks: List[Dict[str, Any]] = [
        {
            "name": "python",
            "ok": sys.version_info >= (3, 9),
            "detail": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}",
        },
        {
            "name": "sounddevice",
            "ok": has_sounddevice(),
            "detail": "installed" if has_sounddevice() else "optional — install with: pip install 'retune-audio[live]'",
        },
    ]
    recommendations: List[str] = []

    if os_name == "linux":
        audio_stack = "PipeWire" if shutil.which("pw-cli") else ("PulseAudio" if shutil.which("pactl") else "ALSA / unknown")
        has_pw = bool(shutil.which("pw-cli"))
        has_pactl = bool(shutil.which("pactl"))
        has_rubberband = any(
            Path(p).exists()
            for p in (
                "/usr/lib/ladspa/ladspa-rubberband.so",
                "/usr/lib/x86_64-linux-gnu/ladspa/ladspa-rubberband.so",
                "/usr/lib64/ladspa/ladspa-rubberband.so",
            )
        )
        checks.extend(
            [
                {"name": "pipewire", "ok": has_pw, "detail": "pw-cli found" if has_pw else "not detected"},
                {"name": "pactl", "ok": has_pactl, "detail": "pactl found" if has_pactl else "not detected"},
                {
                    "name": "rubberband-ladspa",
                    "ok": has_rubberband,
                    "detail": "found (zero-Python filter-chain available)"
                    if has_rubberband
                    else "optional (sudo apt install rubberband-ladspa / pacman -S rubberband)",
                },
            ]
        )
        recommendations.append("Run 'retune setup --a4 432' to create a reversible user-space PipeWire virtual sink (no root needed).")
    elif os_name == "macos":
        audio_stack = "CoreAudio"
        mac_ver = std_platform.mac_ver()[0] or "unknown"
        has_swift = bool(shutil.which("swift"))
        has_tap = False
        if mac_ver != "unknown":
            parts = mac_ver.split(".")
            try:
                major = int(parts[0])
                minor = int(parts[1]) if len(parts) > 1 else 0
                has_tap = (major, minor) >= (14, 2)
            except ValueError:
                has_tap = False
        checks.extend(
            [
                {
                    "name": "macos-version",
                    "ok": has_tap,
                    "detail": f"{mac_ver} ({'supports CoreAudio Process Tap' if has_tap else 'use BlackHole 2ch on < 14.2'})",
                },
                {
                    "name": "swift",
                    "ok": has_swift,
                    "detail": "available to build native/macos CoreAudio Tap" if has_swift else "optional Xcode Command Line Tools",
                },
            ]
        )
        recommendations.append("Run 'retune setup --a4 432' to generate a LaunchAgent and CoreAudio Tap build command.")
    else:
        audio_stack = "WASAPI"
        vbcable = windows.detect_virtual_cable()
        checks.append(
            {
                "name": "virtual-cable",
                "ok": vbcable["found"],
                "detail": vbcable["detail"],
            }
        )
        recommendations.append(
            "Zero-admin dynamic mode: route Windows default output to VB-Cable and run 'retune live' "
            "(automatically follows new USB/Bluetooth speakers with no reinstall)."
        )
        recommendations.append("Or open https://maximusmaximus.github.io/retune/ in Chrome/Edge to retune tab/system audio instantly.")

    return {
        "os": os_name,
        "platform": std_platform.platform(),
        "audio_stack": audio_stack,
        "checks": checks,
        "recommendations": recommendations,
    }


def run_setup(
    *,
    target_os: Optional[str] = None,
    a4_hz: float = 432.0,
    dry_run: bool = False,
    state_dir: Optional[Path] = None,
    home_dir: Optional[Path] = None,
) -> Dict[str, Any]:
    """Generate reversible user-space OS audio integration files and record a manifest."""
    os_name = target_os or detect_os()
    home = home_dir or Path.home()
    sdir = state_dir or default_state_dir(home_dir)

    if os_name == "linux":
        plan = linux.build_setup_plan(home=home, a4_hz=a4_hz)
    elif os_name == "macos":
        plan = macos.build_setup_plan(home=home, a4_hz=a4_hz)
    elif os_name == "windows":
        plan = windows.build_setup_plan(home=home, a4_hz=a4_hz)
    else:
        raise ValueError(f"Unsupported OS: {os_name!r}")

    written_paths: List[str] = []
    if not dry_run:
        for item in plan["files"]:
            p = Path(item["path"])
            _write_atomic(p, item["content"])
            written_paths.append(str(p))
        manifest = {
            "os": os_name,
            "a4_hz": a4_hz,
            "files": written_paths,
        }
        manifest_path = sdir / "state.json"
        _write_atomic(manifest_path, json.dumps(manifest, indent=2) + "\n")

    return {
        "os": os_name,
        "a4_hz": a4_hz,
        "dry_run": dry_run,
        "state_dir": str(sdir),
        "files": [{"path": f["path"], "purpose": f["purpose"]} for f in plan["files"]],
        "instructions": plan["instructions"],
    }


def run_uninstall(
    *,
    dry_run: bool = False,
    state_dir: Optional[Path] = None,
) -> Dict[str, Any]:
    """Remove only files recorded in state.json by `retune setup`."""
    sdir = state_dir or default_state_dir()
    manifest_path = sdir / "state.json"
    if not manifest_path.is_file():
        return {"removed": [], "dry_run": dry_run, "notes": ["No retune setup manifest found."]}

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    removed: List[str] = []
    notes: List[str] = []
    for raw_path in manifest.get("files", []):
        p = Path(raw_path)
        if p.exists():
            if not dry_run:
                p.unlink()
            removed.append(str(p))
    if not dry_run and manifest_path.exists():
        manifest_path.unlink()
        removed.append(str(manifest_path))

    if manifest.get("os") == "linux":
        notes.append("Reload PipeWire to drop the virtual sink: systemctl --user restart pipewire wireplumber")
    elif manifest.get("os") == "macos":
        notes.append("Unload LaunchAgent if loaded: launchctl bootout gui/$(id -u)/io.openretune.agent")
    else:
        notes.append("Windows audio settings were never modified; your speakers are untouched.")

    return {"removed": removed, "dry_run": dry_run, "notes": notes}
