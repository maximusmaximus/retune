"""macOS 14.2+ CoreAudio Process Tap LaunchAgent generator (zero virtual driver)."""

from __future__ import annotations

from pathlib import Path
from typing import Any, Dict
from xml.sax.saxutils import escape

from ..tuning import make_tuning_spec


def render_launch_agent(a4_hz: float, executable: str = "/usr/local/bin/retune-tap") -> str:
    spec = make_tuning_spec(a4_hz)
    exe = escape(executable)
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>io.openretune.agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>{exe}</string>
    <string>--a4</string>
    <string>{spec.target_a4_hz:.4f}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
</dict>
</plist>
"""


def build_setup_plan(*, home: Path, a4_hz: float = 432.0) -> Dict[str, Any]:
    spec = make_tuning_spec(a4_hz)
    plist = home / "Library" / "LaunchAgents" / "io.openretune.agent.plist"
    return {
        "files": [
            {
                "path": str(plist),
                "purpose": "LaunchAgent for open-at-login retune on macOS",
                "content": render_launch_agent(spec.target_a4_hz),
            }
        ],
        "instructions": [
            "macOS 14.2+ (Sonoma or newer): build the included zero-driver CoreAudio Process Tap helper with: cd native/macos && swift build -c release",
            "Grant 'System Audio Recording' permission when macOS prompts.",
            "Older macOS (12–14.1): install BlackHole 2ch (brew install blackhole-2ch) and run 'retune live --a4 "
            f"{spec.target_a4_hz:.2f}'.",
            "Or load the LaunchAgent with: launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/io.openretune.agent.plist",
            "Uninstall cleanly with: retune uninstall (leaves CoreAudio untouched).",
        ],
    }
