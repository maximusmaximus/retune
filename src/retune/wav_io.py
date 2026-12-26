"""Dependency-free WAV reader/writer supporting 8/16/24/32-bit PCM and 32-bit IEEE float."""

from __future__ import annotations

import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Union

import numpy as np

PathLike = Union[str, Path]


@dataclass
class WavData:
    """Normalized float64 audio samples with shape (frames, channels) in [-1.0, 1.0]."""

    samples: np.ndarray
    sample_rate: int
    bit_depth: int = 24
    audio_format: int = 1  # 1 = PCM, 3 = IEEE float

    @property
    def frames(self) -> int:
        return int(self.samples.shape[0])

    @property
    def channels(self) -> int:
        return int(self.samples.shape[1])

    @property
    def duration_seconds(self) -> float:
        return self.frames / float(self.sample_rate)


def read_wav(path: PathLike) -> WavData:
    """Read a RIFF/WAVE file into float64 shape (frames, channels)."""
    raw = Path(path).read_bytes()
    if len(raw) < 12 or raw[:4] != b"RIFF" or raw[8:12] != b"WAVE":
        raise ValueError(f"Not a valid RIFF/WAVE file: {path}")

    pos = 12
    audio_format = None
    channels = None
    sample_rate = None
    bits_per_sample = None
    pcm_data = None

    while pos + 8 <= len(raw):
        chunk_id = raw[pos : pos + 4]
        chunk_size = struct.unpack_from("<I", raw, pos + 4)[0]
        data_start = pos + 8
        data_end = min(data_start + chunk_size, len(raw))
        chunk = raw[data_start:data_end]
        pos = data_start + chunk_size + (chunk_size & 1)

        if chunk_id == b"fmt ":
            if len(chunk) < 16:
                raise ValueError("Invalid WAV fmt chunk")
            audio_format, channels, sample_rate, _, _, bits_per_sample = struct.unpack_from(
                "<HHIIHH", chunk, 0
            )
            # WAVE_FORMAT_EXTENSIBLE (0xFFFE) stores real subformat GUID at offset 24.
            if audio_format == 0xFFFE and len(chunk) >= 26:
                audio_format = struct.unpack_from("<H", chunk, 24)[0]
        elif chunk_id == b"data":
            pcm_data = chunk

    if (
        audio_format is None
        or channels is None
        or sample_rate is None
        or bits_per_sample is None
        or pcm_data is None
    ):
        raise ValueError(f"Missing required fmt/data chunk in WAV file: {path}")
    if channels < 1 or sample_rate < 1:
        raise ValueError("Invalid WAV channel count or sample rate")

    if audio_format == 1:
        if bits_per_sample == 8:
            arr = (np.frombuffer(pcm_data, dtype=np.uint8).astype(np.float64) - 128.0) / 128.0
        elif bits_per_sample == 16:
            arr = np.frombuffer(pcm_data, dtype="<i2").astype(np.float64) / 32768.0
        elif bits_per_sample == 24:
            if len(pcm_data) % 3 != 0:
                pcm_data = pcm_data[: len(pcm_data) - (len(pcm_data) % 3)]
            b = np.frombuffer(pcm_data, dtype=np.uint8).reshape(-1, 3)
            vals = (
                b[:, 0].astype(np.int32)
                | (b[:, 1].astype(np.int32) << 8)
                | (b[:, 2].astype(np.int32) << 16)
            )
            vals = np.where(vals >= 0x800000, vals - 0x1000000, vals)
            arr = vals.astype(np.float64) / 8388608.0
        elif bits_per_sample == 32:
            arr = np.frombuffer(pcm_data, dtype="<i4").astype(np.float64) / 2147483648.0
        else:
            raise ValueError(f"Unsupported PCM bit depth: {bits_per_sample}")
    elif audio_format == 3:
        if bits_per_sample == 32:
            arr = np.frombuffer(pcm_data, dtype="<f4").astype(np.float64)
        elif bits_per_sample == 64:
            arr = np.frombuffer(pcm_data, dtype="<f8").astype(np.float64)
        else:
            raise ValueError(f"Unsupported IEEE float bit depth: {bits_per_sample}")
    else:
        raise ValueError(f"Unsupported WAV format tag: {audio_format}")

    frames = len(arr) // channels
    samples = arr[: frames * channels].reshape(frames, channels)
    return WavData(
        samples=samples,
        sample_rate=sample_rate,
        bit_depth=bits_per_sample,
        audio_format=audio_format,
    )


def write_wav(
    path: PathLike,
    samples: np.ndarray,
    sample_rate: int,
    *,
    bit_depth: int = 24,
    float_format: bool = False,
) -> Path:
    """Write float audio shaped (frames,) or (frames, channels) to a RIFF/WAVE file."""
    arr = np.asarray(samples, dtype=np.float64)
    if arr.ndim == 1:
        arr = arr[:, None]
    if arr.ndim != 2:
        raise ValueError(f"Expected 1D or 2D audio array, got shape {arr.shape}")
    if sample_rate <= 0:
        raise ValueError(f"sample_rate must be > 0, got {sample_rate}")
    # Sanitize NaN/Inf before quantizing.
    arr = np.nan_to_num(arr, nan=0.0, posinf=1.0, neginf=-1.0)
    frames, channels = arr.shape

    if float_format:
        if bit_depth != 32:
            raise ValueError("Only 32-bit IEEE float WAV writing is supported")
        audio_format = 3
        payload = np.clip(arr, -1.0, 1.0).astype("<f4").tobytes()
    else:
        audio_format = 1
        clipped = np.clip(arr, -1.0, 1.0)
        if bit_depth == 16:
            scaled = np.round(clipped * 32767.0).astype("<i2")
            payload = scaled.tobytes()
        elif bit_depth == 24:
            scaled = np.round(clipped * 8388607.0).astype(np.int32).reshape(-1)
            unsigned = np.where(scaled < 0, scaled + 0x1000000, scaled).astype(np.uint32)
            out = np.empty((unsigned.shape[0], 3), dtype=np.uint8)
            out[:, 0] = (unsigned & 0xFF).astype(np.uint8)
            out[:, 1] = ((unsigned >> 8) & 0xFF).astype(np.uint8)
            out[:, 2] = ((unsigned >> 16) & 0xFF).astype(np.uint8)
            payload = out.tobytes()
        elif bit_depth == 32:
            scaled = np.round(clipped * 2147483647.0).astype("<i4")
            payload = scaled.tobytes()
        else:
            raise ValueError(f"Unsupported PCM bit depth for writing: {bit_depth}")

    block_align = channels * (bit_depth // 8)
    byte_rate = sample_rate * block_align
    data_size = len(payload)
    fmt_chunk = struct.pack(
        "<4sIHHIIHH",
        b"fmt ",
        16,
        audio_format,
        channels,
        int(sample_rate),
        byte_rate,
        block_align,
        bit_depth,
    )
    pad = b"\x00" if (data_size & 1) else b""
    riff_size = 4 + len(fmt_chunk) + 8 + data_size + len(pad)
    header = struct.pack("<4sI4s", b"RIFF", riff_size, b"WAVE")
    data_header = struct.pack("<4sI", b"data", data_size)

    out_path = Path(path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(header + fmt_chunk + data_header + payload + pad)
    return out_path
