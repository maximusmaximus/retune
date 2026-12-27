"""Hardware resource probing and scalable CPU/GPU/memory tuning profiles."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
from dataclasses import asdict, dataclass
from typing import Any, Dict, List, Literal, Optional

ProfileName = Literal["eco", "balanced", "studio", "max"]
GpuMode = Literal["auto", "webgl", "cpu"]

VALID_FFT_SIZES = (1024, 2048, 4096, 8192, 16384)
VALID_BLOCK_SIZES = (256, 512, 1024, 2048, 4096)


@dataclass(frozen=True)
class HardwareInfo:
    """Detected host hardware capabilities (best-effort, zero hard dependencies)."""

    cpu_cores: int
    ram_mb: Optional[int]
    gpu_name: str
    gpu_vram_mb: Optional[int]
    recommended_profile: ProfileName

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class ResourceConfig:
    """Concrete DSP, threading, buffer, and renderer resource budget."""

    profile: str
    fft_size: int
    block_size: int
    worker_threads: int
    memory_budget_mb: int
    spectrum_fps: int
    gpu_mode: GpuMode

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


PROFILES: Dict[str, Dict[str, Any]] = {
    "eco": {
        "label": "Eco (Battery / Low CPU)",
        "fft_size": 1024,
        "block_size": 1024,
        "worker_frac": 0.25,
        "memory_budget_mb": 64,
        "spectrum_fps": 30,
        "gpu_mode": "cpu",
    },
    "balanced": {
        "label": "Balanced (Default)",
        "fft_size": 2048,
        "block_size": 1024,
        "worker_frac": 0.5,
        "memory_budget_mb": 128,
        "spectrum_fps": 60,
        "gpu_mode": "auto",
    },
    "studio": {
        "label": "Studio (High Precision)",
        "fft_size": 8192,
        "block_size": 512,
        "worker_frac": 0.75,
        "memory_budget_mb": 512,
        "spectrum_fps": 60,
        "gpu_mode": "webgl",
    },
    "max": {
        "label": "Max (Workstation / GPU)",
        "fft_size": 16384,
        "block_size": 256,
        "worker_frac": 1.0,
        "memory_budget_mb": 1024,
        "spectrum_fps": 120,
        "gpu_mode": "webgl",
    },
}


def _detect_ram_mb() -> Optional[int]:
    try:
        if sys.platform.startswith("linux"):
            with open("/proc/meminfo", "r", encoding="utf-8") as f:
                for line in f:
                    if line.startswith("MemTotal:"):
                        kb = int(line.split()[1])
                        return kb // 1024
        elif sys.platform == "darwin":
            out = subprocess.check_output(["sysctl", "-n", "hw.memsize"], text=True, timeout=2.0).strip()
            return int(out) // (1024 * 1024)
        elif sys.platform.startswith("win"):
            import ctypes

            class MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("sullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            stat = MEMORYSTATUSEX()
            stat.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
                return int(stat.ullTotalPhys // (1024 * 1024))
    except Exception:
        return None
    return None


def _detect_gpu() -> tuple[str, Optional[int]]:
    # Try NVIDIA nvidia-smi first (works across Windows & Linux with exact VRAM).
    if shutil.which("nvidia-smi"):
        try:
            out = subprocess.check_output(
                ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
                text=True,
                timeout=2.5,
                stderr=subprocess.DEVNULL,
            ).strip()
            if out:
                first = out.splitlines()[0].split(",")
                name = first[0].strip()
                vram = int(float(first[1].strip())) if len(first) > 1 else None
                return name, vram
        except Exception:
            pass

    if sys.platform == "darwin":
        try:
            out = subprocess.check_output(
                ["system_profiler", "SPDisplaysDataType"],
                text=True,
                timeout=3.0,
                stderr=subprocess.DEVNULL,
            )
            m = re.search(r"Chipset Model:\s*(.+)", out)
            if m:
                return m.group(1).strip(), None
        except Exception:
            pass
    elif sys.platform.startswith("linux") and shutil.which("lspci"):
        try:
            out = subprocess.check_output(["lspci"], text=True, timeout=2.5, stderr=subprocess.DEVNULL)
            for line in out.splitlines():
                if any(k in line for k in ("VGA compatible controller", "3D controller", "Display controller")):
                    return line.split(":", 2)[-1].strip(), None
        except Exception:
            pass
    elif sys.platform.startswith("win"):
        try:
            out = subprocess.check_output(
                [
                    "powershell",
                    "-NoProfile",
                    "-Command",
                    "(Get-CimInstance Win32_VideoController | Select-Object -First 1 Name).Name",
                ],
                text=True,
                timeout=3.0,
                stderr=subprocess.DEVNULL,
            ).strip()
            if out:
                return out, None
        except Exception:
            pass

    return "CPU / Unknown GPU", None


def recommend_profile(cpu_cores: int, ram_mb: Optional[int], gpu_vram_mb: Optional[int]) -> ProfileName:
    if (gpu_vram_mb is not None and gpu_vram_mb >= 6000) or (
        cpu_cores >= 12 and (ram_mb or 0) >= 16384
    ):
        return "studio"
    if cpu_cores >= 4 and (ram_mb is None or ram_mb >= 6144):
        return "balanced"
    return "eco"


def detect_hardware(*, probe_gpu: bool = True) -> HardwareInfo:
    """Detect host CPU core count, system RAM, and GPU info."""
    cores = max(1, os.cpu_count() or 1)
    ram_mb = _detect_ram_mb()
    gpu_name, gpu_vram = _detect_gpu() if probe_gpu else ("not probed", None)
    return HardwareInfo(
        cpu_cores=cores,
        ram_mb=ram_mb,
        gpu_name=gpu_name,
        gpu_vram_mb=gpu_vram,
        recommended_profile=recommend_profile(cores, ram_mb, gpu_vram),
    )


def _nearest_allowed(value: int, allowed: tuple[int, ...]) -> int:
    return min(allowed, key=lambda x: abs(x - value))


def resolve_resource_config(
    profile: str = "balanced",
    *,
    cpu_cores: Optional[int] = None,
    fft_size: Optional[int] = None,
    block_size: Optional[int] = None,
    worker_threads: Optional[int] = None,
    memory_budget_mb: Optional[int] = None,
    spectrum_fps: Optional[int] = None,
    gpu_mode: Optional[str] = None,
) -> ResourceConfig:
    """Resolve a validated ResourceConfig from a profile name plus optional overrides."""
    key = profile.strip().lower()
    if key not in PROFILES:
        raise ValueError(f"Unknown resource profile {profile!r}; choose from {', '.join(PROFILES)}")
    preset = PROFILES[key]
    cores = max(1, cpu_cores if cpu_cores is not None else (os.cpu_count() or 1))
    default_workers = max(1, min(cores, int(round(cores * preset["worker_frac"]))))

    eff_fft = _nearest_allowed(int(fft_size), VALID_FFT_SIZES) if fft_size is not None else int(preset["fft_size"])
    eff_block = (
        _nearest_allowed(int(block_size), VALID_BLOCK_SIZES) if block_size is not None else int(preset["block_size"])
    )
    eff_workers = max(1, min(64, int(worker_threads) if worker_threads is not None else default_workers))
    eff_mem = max(32, min(16384, int(memory_budget_mb) if memory_budget_mb is not None else int(preset["memory_budget_mb"])))
    eff_fps = max(15, min(240, int(spectrum_fps) if spectrum_fps is not None else int(preset["spectrum_fps"])))
    eff_gpu = (gpu_mode or preset["gpu_mode"]).strip().lower()
    if eff_gpu not in ("auto", "webgl", "cpu"):
        raise ValueError(f"gpu_mode must be 'auto', 'webgl', or 'cpu', got {eff_gpu!r}")

    return ResourceConfig(
        profile=key,
        fft_size=eff_fft,
        block_size=eff_block,
        worker_threads=eff_workers,
        memory_budget_mb=eff_mem,
        spectrum_fps=eff_fps,
        gpu_mode=eff_gpu,  # type: ignore[arg-type]
    )


def list_profiles() -> List[Dict[str, Any]]:
    return [{"id": k, **v} for k, v in PROFILES.items()]
