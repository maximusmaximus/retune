"""Local desktop app bridge serving docs/ plus live JSON APIs for routing & system resources."""

from __future__ import annotations

import http.server
import json
import threading
import urllib.parse
from pathlib import Path
from typing import Any, Dict, Optional

from . import __version__
from .live import has_sounddevice, list_audio_devices
from .platform import detect_os
from .resources import detect_hardware, list_profiles, resolve_resource_config


def build_local_api_state(
    *,
    profile: str = "balanced",
    input_device: Optional[str] = None,
    output_device: Optional[str] = None,
) -> Dict[str, Any]:
    hw = detect_hardware(probe_gpu=True)
    res = resolve_resource_config(profile, cpu_cores=hw.cpu_cores)
    devices = list_audio_devices()
    inputs = [d for d in devices if d["max_input_channels"] > 0]
    outputs = [d for d in devices if d["max_output_channels"] > 0]
    return {
        "backend": "retune-local",
        "version": __version__,
        "os": detect_os(),
        "sounddevice_available": has_sounddevice(),
        "hardware": hw.to_dict(),
        "resources": res.to_dict(),
        "profiles": list_profiles(),
        "routing": {
            "selected_input": input_device,
            "selected_output": output_device,
            "inputs": inputs,
            "outputs": outputs,
        },
    }


def make_app_handler(docs_dir: Path, shared_state: Dict[str, Any]):
    docs_str = str(docs_dir)

    class RetuneAppHandler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            super().__init__(*args, directory=docs_str, **kwargs)

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def _send_json(self, payload: Dict[str, Any], status: int = 200) -> None:
            body = json.dumps(payload, indent=2).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path == "/api/status":
                self._send_json(shared_state["payload"])
                return
            if parsed.path == "/api/devices":
                devs = list_audio_devices()
                self._send_json(
                    {
                        "inputs": [d for d in devs if d["max_input_channels"] > 0],
                        "outputs": [d for d in devs if d["max_output_channels"] > 0],
                        "sounddevice_available": has_sounddevice(),
                    }
                )
                return
            if parsed.path == "/api/resources":
                hw = detect_hardware(probe_gpu=False)
                self._send_json(
                    {
                        "hardware": hw.to_dict(),
                        "resources": shared_state["payload"]["resources"],
                        "profiles": list_profiles(),
                    }
                )
                return
            super().do_GET()

        def do_POST(self) -> None:  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            length = int(self.headers.get("Content-Length", "0") or 0)
            raw = self.rfile.read(min(length, 65536)) if length > 0 else b"{}"
            try:
                body = json.loads(raw.decode("utf-8"))
            except Exception:
                self._send_json({"error": "Invalid JSON body"}, status=400)
                return

            if parsed.path == "/api/route":
                routing = shared_state["payload"]["routing"]
                if "input_device" in body:
                    routing["selected_input"] = body["input_device"]
                if "output_device" in body:
                    routing["selected_output"] = body["output_device"]
                self._send_json({"ok": True, "routing": routing})
                return

            if parsed.path == "/api/resources":
                try:
                    res = resolve_resource_config(
                        str(body.get("profile", shared_state["payload"]["resources"]["profile"])),
                        cpu_cores=shared_state["payload"]["hardware"]["cpu_cores"],
                        fft_size=body.get("fft_size"),
                        block_size=body.get("block_size"),
                        worker_threads=body.get("worker_threads"),
                        memory_budget_mb=body.get("memory_budget_mb"),
                        spectrum_fps=body.get("spectrum_fps"),
                        gpu_mode=body.get("gpu_mode"),
                    )
                except ValueError as exc:
                    self._send_json({"error": str(exc)}, status=400)
                    return
                shared_state["payload"]["resources"] = res.to_dict()
                self._send_json({"ok": True, "resources": res.to_dict()})
                return

            self._send_json({"error": "Unknown API endpoint"}, status=404)

    return RetuneAppHandler


def start_app_server(
    docs_dir: Path,
    *,
    host: str = "127.0.0.1",
    port: int = 4320,
    profile: str = "balanced",
) -> tuple[http.server.ThreadingHTTPServer, str, Dict[str, Any]]:
    """Create and bind the local retune desktop app HTTP server."""
    shared_state: Dict[str, Any] = {"payload": build_local_api_state(profile=profile)}
    handler_cls = make_app_handler(docs_dir, shared_state)
    server = http.server.ThreadingHTTPServer((host, port), handler_cls)
    actual_port = server.server_address[1]
    url = f"http://{host}:{actual_port}/"
    return server, url, shared_state


def serve_in_background(
    docs_dir: Path,
    *,
    host: str = "127.0.0.1",
    port: int = 0,
    profile: str = "balanced",
) -> tuple[http.server.ThreadingHTTPServer, threading.Thread, str]:
    server, url, _ = start_app_server(docs_dir, host=host, port=port, profile=profile)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread, url
