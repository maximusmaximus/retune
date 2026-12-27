"""Cross-platform desktop system-tray app with live icon badge and global hotkeys.

Works on Windows, macOS, and Linux via optional extras:
    pip install "retune-audio[tray,live]"

Core controller (`TrayController`) and badge rendering (`render_tray_icon`) are
decoupled from GUI loops so they are fully unit-testable headlessly.
"""

from __future__ import annotations

import json
import sys
import threading
import webbrowser
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, Optional

from .platform import default_state_dir
from .presets import PRESETS
from .resources import PROFILES
from .tuning import clamp_a4, format_cents, format_hz, make_tuning_spec

DEFAULT_HOTKEY_TOGGLE = "<ctrl>+<alt>+r"
DEFAULT_HOTKEY_UP = "<ctrl>+<alt>+<up>"
DEFAULT_HOTKEY_DOWN = "<ctrl>+<alt>+<down>"


@dataclass
class TrayState:
    a4_hz: float = 432.0
    enabled: bool = True
    profile: str = "balanced"
    hotkey_toggle: str = DEFAULT_HOTKEY_TOGGLE
    hotkey_up: str = DEFAULT_HOTKEY_UP
    hotkey_down: str = DEFAULT_HOTKEY_DOWN


class TrayController:
    """Thread-safe state controller shared between tray menu, hotkeys, and live audio engine."""

    def __init__(
        self,
        *,
        a4_hz: float = 432.0,
        enabled: bool = True,
        state_path: Optional[Path] = None,
        on_change: Optional[Callable[[TrayState], None]] = None,
        studio_url: str = "https://maximusmaximus.github.io/retune/",
        open_browser: Optional[Callable[[str], Any]] = None,
    ) -> None:
        self._lock = threading.Lock()
        self.state_path = state_path
        self._on_change = on_change
        self.studio_url = studio_url
        self._open_browser = open_browser or webbrowser.open
        self.state = TrayState(a4_hz=clamp_a4(a4_hz), enabled=bool(enabled))
        if state_path and state_path.is_file():
            self._load()

    def _load(self) -> None:
        assert self.state_path is not None
        try:
            data = json.loads(self.state_path.read_text(encoding="utf-8"))
            if isinstance(data.get("a4_hz"), (int, float)):
                self.state.a4_hz = clamp_a4(float(data["a4_hz"]))
            if isinstance(data.get("enabled"), bool):
                self.state.enabled = data["enabled"]
            if data.get("profile") in PROFILES:
                self.state.profile = data["profile"]
        except Exception:
            pass

    def _save(self) -> None:
        if not self.state_path:
            return
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.state_path.with_suffix(".tmp")
        tmp.write_text(
            json.dumps(
                {"a4_hz": self.state.a4_hz, "enabled": self.state.enabled, "profile": self.state.profile},
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        tmp.replace(self.state_path)

    def _emit(self) -> TrayState:
        snap = TrayState(**self.state.__dict__)
        self._save()
        if self._on_change is not None:
            self._on_change(snap)
        return snap

    def snapshot(self) -> TrayState:
        with self._lock:
            return TrayState(**self.state.__dict__)

    def toggle(self) -> TrayState:
        with self._lock:
            self.state.enabled = not self.state.enabled
            return self._emit()

    def set_enabled(self, enabled: bool) -> TrayState:
        with self._lock:
            self.state.enabled = bool(enabled)
            return self._emit()

    def set_a4(self, hz: float) -> TrayState:
        with self._lock:
            self.state.a4_hz = clamp_a4(hz)
            return self._emit()

    def set_profile(self, profile: str) -> TrayState:
        key = profile.strip().lower()
        if key not in PROFILES:
            raise ValueError(f"Unknown profile {profile!r}")
        with self._lock:
            self.state.profile = key
            return self._emit()

    def step(self, delta_hz: float) -> TrayState:
        with self._lock:
            self.state.a4_hz = clamp_a4(self.state.a4_hz + delta_hz)
            return self._emit()

    def status_text(self) -> str:
        s = self.snapshot()
        spec = make_tuning_spec(s.a4_hz)
        flag = "ON" if s.enabled else "OFF"
        return f"retune {flag} — A4={format_hz(spec.target_a4_hz)} Hz ({format_cents(spec.cents)})"

    def tooltip_text(self) -> str:
        return self.status_text() + "  [Ctrl+Alt+R to toggle]"

    def open_studio(self) -> None:
        self._open_browser(self.studio_url)

    def build_hotkey_map(self) -> Dict[str, Callable[[], Any]]:
        s = self.snapshot()
        return {
            s.hotkey_toggle: self.toggle,
            s.hotkey_up: lambda: self.step(1.0),
            s.hotkey_down: lambda: self.step(-1.0),
        }


def render_tray_icon(a4_hz: float, enabled: bool, size: int = 64):
    """Render a crisp circular amber-gold (ON) or slate (OFF) badge icon with Pillow."""
    from PIL import Image, ImageDraw, ImageFont

    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    bg = (14, 16, 22, 255)
    ring = (240, 179, 84, 255) if enabled else (130, 140, 158, 255)
    text_color = (240, 179, 84, 255) if enabled else (170, 178, 192, 255)

    pad = max(2, size // 16)
    stroke = max(3, size // 12)
    draw.ellipse((pad, pad, size - pad, size - pad), fill=bg, outline=ring, width=stroke)

    label = format_hz(a4_hz)
    if len(label) > 4:
        label = label[:4]
    font_size = max(12, int(size * (0.30 if len(label) <= 3 else 0.24)))
    try:
        font = ImageFont.truetype("arial.ttf", font_size)
    except Exception:
        font = ImageFont.load_default()

    bbox = draw.textbbox((0, 0), label, font=font)
    tw = bbox[2] - bbox[0]
    th = bbox[3] - bbox[1]
    tx = (size - tw) / 2 - bbox[0]
    ty = (size - th) / 2 - bbox[1]
    draw.text((tx, ty), label, fill=text_color, font=font)
    return img


def run_tray_app(
    *,
    a4_hz: float = 432.0,
    enable_hotkeys: bool = True,
    with_audio: bool = False,
    studio_url: str = "https://maximusmaximus.github.io/retune/",
) -> int:
    """Launch the cross-platform system-tray icon and optional global hotkeys."""
    try:
        import pystray
        from PIL import Image  # noqa: F401
    except ImportError:
        print(
            "System tray mode requires optional extras 'pystray' and 'pillow'.\n"
            "Install with:  pip install 'retune-audio[tray]'\n"
            "(Add 'live' for real-time audio routing: pip install 'retune-audio[all]')",
            file=sys.stderr,
        )
        return 2

    retuner_handle: Dict[str, Any] = {"obj": None}
    icon_holder: Dict[str, Any] = {"icon": None}

    def on_change(state: TrayState) -> None:
        rt = retuner_handle["obj"]
        if rt is not None:
            rt.enabled = state.enabled
            rt.ratio = make_tuning_spec(state.a4_hz).ratio
        icon = icon_holder["icon"]
        if icon is not None:
            icon.icon = render_tray_icon(state.a4_hz, state.enabled)
            icon.title = controller.tooltip_text()
            try:
                icon.update_menu()
            except Exception:
                pass

    state_file = default_state_dir() / "tray.json"
    controller = TrayController(
        a4_hz=a4_hz,
        state_path=state_file,
        on_change=on_change,
        studio_url=studio_url,
    )

    stream = None
    if with_audio:
        try:
            import time

            import sounddevice as sd

            from .clock import ClockDriftEstimator
            from .dsp import RealtimeRetuner

            sr = 48000.0
            est = ClockDriftEstimator(sr)
            rt = RealtimeRetuner(
                sample_rate=sr,
                channels=2,
                ratio=make_tuning_spec(controller.snapshot().a4_hz).ratio,
                enabled=controller.snapshot().enabled,
                clock_estimator=est,
            )
            retuner_handle["obj"] = rt

            def audio_cb(indata, outdata, _frames, _ti, _status):
                outdata[:] = rt.process(indata, monotonic_seconds=time.monotonic()).astype(
                    outdata.dtype, copy=False
                )

            stream = sd.Stream(samplerate=sr, blocksize=1024, channels=2, dtype="float32", callback=audio_cb)
            stream.start()
        except Exception as exc:
            print(f"[tray] Audio stream unavailable ({exc}); running tray controller only.", file=sys.stderr)

    hotkey_listener = None
    if enable_hotkeys:
        try:
            from pynput import keyboard

            hotkey_listener = keyboard.GlobalHotKeys(controller.build_hotkey_map())
            hotkey_listener.start()
        except Exception as exc:
            print(f"[tray] Global hotkeys unavailable ({exc}); tray menu still active.", file=sys.stderr)

    def make_preset_action(hz: float):
        return lambda _icon, _item: controller.set_a4(hz)

    def make_preset_checked(hz: float):
        return lambda _item: abs(controller.snapshot().a4_hz - hz) < 0.05

    preset_items = tuple(
        pystray.MenuItem(
            f"{p.label} ({format_hz(p.a4_hz)} Hz)",
            make_preset_action(p.a4_hz),
            checked=make_preset_checked(p.a4_hz),
            radio=True,
        )
        for p in PRESETS
    )

    def make_profile_action(pid: str):
        return lambda _icon, _item: controller.set_profile(pid)

    def make_profile_checked(pid: str):
        return lambda _item: controller.snapshot().profile == pid

    profile_items = tuple(
        pystray.MenuItem(
            meta["label"],
            make_profile_action(pid),
            checked=make_profile_checked(pid),
            radio=True,
        )
        for pid, meta in PROFILES.items()
    )

    def do_quit(icon, _item) -> None:
        if hotkey_listener is not None:
            try:
                hotkey_listener.stop()
            except Exception:
                pass
        if stream is not None:
            try:
                stream.stop()
                stream.close()
            except Exception:
                pass
        icon.stop()

    menu = pystray.Menu(
        pystray.MenuItem(lambda _item: controller.status_text(), lambda _i, _it: controller.toggle(), default=True),
        pystray.MenuItem("Toggle ON / OFF (Ctrl+Alt+R)", lambda _i, _it: controller.toggle()),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("Step +1 Hz (Ctrl+Alt+Up)", lambda _i, _it: controller.step(1.0)),
        pystray.MenuItem("Step -1 Hz (Ctrl+Alt+Down)", lambda _i, _it: controller.step(-1.0)),
        pystray.MenuItem("Presets", pystray.Menu(*preset_items)),
        pystray.MenuItem("Performance / Resources", pystray.Menu(*profile_items)),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("Open Routing & Visualizer", lambda _i, _it: controller.open_studio()),
        pystray.MenuItem("Quit", do_quit),
    )

    snap = controller.snapshot()
    icon = pystray.Icon("retune", render_tray_icon(snap.a4_hz, snap.enabled), controller.tooltip_text(), menu)
    icon_holder["icon"] = icon
    print(f"retune tray running — {controller.status_text()}")
    icon.run()
    return 0
