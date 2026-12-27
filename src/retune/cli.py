"""Cross-platform CLI for retune."""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
import sys
import webbrowser
from pathlib import Path
from typing import List, Optional, Sequence

from . import __version__
from .dsp import measure_peak_frequency, retune_array
from .live import list_audio_devices, run_live_stream
from .platform import detect_os, run_doctor, run_setup, run_uninstall
from .presets import PRESETS, get_preset
from .resources import PROFILES, detect_hardware, list_profiles, resolve_resource_config
from .server import start_app_server
from .tray import run_tray_app
from .tuning import cents_between, format_cents, format_hz, make_tuning_spec, octave_markers
from .wav_io import read_wav, write_wav


def _resolve_tuning(args: argparse.Namespace):
    if getattr(args, "preset", None):
        preset = get_preset(args.preset)
        if preset is None:
            valid = ", ".join(p.id for p in PRESETS)
            raise SystemExit(f"Unknown preset {args.preset!r}. Choose one of: {valid}")
        return make_tuning_spec(preset.a4_hz, anchor="A4", reference_a4_hz=args.ref_a4)
    if getattr(args, "c4", None) is not None:
        return make_tuning_spec(args.c4, anchor="C4", reference_a4_hz=args.ref_a4)
    return make_tuning_spec(args.a4, anchor="A4", reference_a4_hz=args.ref_a4)


def _cmd_info(args: argparse.Namespace) -> int:
    spec = _resolve_tuning(args)
    data = spec.to_dict()
    if args.clock_ppm:
        data["clock_ppm"] = args.clock_ppm
        data["compensated_ratio"] = spec.ratio / (1.0 + args.clock_ppm * 1e-6)
    data["a_markers"] = [{"note": n, "hz": round(h, 3)} for n, h in octave_markers(spec.target_a4_hz, "A")]
    data["c_markers"] = [{"note": n, "hz": round(h, 3)} for n, h in octave_markers(spec.target_a4_hz, "C")]
    if args.json:
        print(json.dumps(data, indent=2))
        return 0
    print(f"A4 = {format_hz(spec.target_a4_hz)} Hz  (C4 = {format_hz(spec.target_c4_hz)} Hz)")
    print(f"Shift vs A4={format_hz(spec.reference_a4_hz)}: {format_cents(spec.cents)}  ({spec.semitones:+.4f} semitones)")
    print(f"Pitch ratio: {spec.ratio:.10f}")
    if args.clock_ppm:
        print(f"Clock-drift compensated ratio ({args.clock_ppm:+.1f} ppm): {data['compensated_ratio']:.10f}")
    a_line = ", ".join(f"{n}={format_hz(h)}" for n, h in octave_markers(spec.target_a4_hz, "A")[:6])
    print(f"A markers: {a_line}")
    return 0


def _cmd_presets(args: argparse.Namespace) -> int:
    if args.json:
        print(json.dumps([p.to_dict() for p in PRESETS], indent=2))
        return 0
    for p in PRESETS:
        cents = cents_between(p.a4_hz, 440.0)
        print(f"  {p.id:<18} A4={p.a4_hz:7.2f} Hz  ({cents:+6.2f} cents)  {p.description}")
    return 0


def _cmd_measure(args: argparse.Namespace) -> int:
    wav = read_wav(args.input)
    m = measure_peak_frequency(wav.samples, wav.sample_rate, min_hz=args.min_hz, max_hz=args.max_hz)
    cents_err = cents_between(m.frequency_hz, args.expected_hz) if (args.expected_hz and m.frequency_hz > 0) else None
    payload = {
        "file": str(args.input),
        "sample_rate": wav.sample_rate,
        "frames": wav.frames,
        "channels": wav.channels,
        "duration_seconds": round(wav.duration_seconds, 6),
        "peak_hz": round(m.frequency_hz, 6),
        "magnitude_db": round(m.magnitude_db, 3),
    }
    if cents_err is not None:
        payload["expected_hz"] = args.expected_hz
        payload["error_cents"] = round(cents_err, 5)
    if args.json:
        print(json.dumps(payload, indent=2))
        return 0
    line = (
        f"{args.input}: peak={m.frequency_hz:.4f} Hz ({m.magnitude_db:.1f} dBFS) | "
        f"{wav.sample_rate} Hz, {wav.channels}ch, {wav.duration_seconds:.3f}s"
    )
    if cents_err is not None:
        line += f" | error={cents_err:+.4f} cents vs {args.expected_hz:.4f} Hz"
    print(line)
    return 0


def _cmd_retune_wav(args: argparse.Namespace) -> int:
    spec = _resolve_tuning(args)
    wav = read_wav(args.input)
    ratio = spec.ratio
    if args.clock_ppm:
        ratio = ratio / (1.0 + args.clock_ppm * 1e-6)
    processed = retune_array(
        wav.samples,
        ratio,
        mode=args.mode,
        fft_size=args.fft_size,
        phase_lock=not args.no_phase_lock,
    )
    out_path = Path(args.output)
    write_wav(
        out_path,
        processed,
        wav.sample_rate,
        bit_depth=args.bit_depth,
        float_format=args.float_out,
    )
    payload = {
        "input": str(args.input),
        "output": str(out_path),
        "target_a4_hz": round(spec.target_a4_hz, 6),
        "cents": round(spec.cents, 4),
        "mode": args.mode,
        "sample_rate": wav.sample_rate,
        "input_frames": wav.frames,
        "output_frames": int(processed.shape[0]),
        "bit_depth": 32 if args.float_out else args.bit_depth,
    }
    if args.json:
        print(json.dumps(payload, indent=2))
        return 0
    print(
        f"Retuned {args.input} -> {out_path} | A4={format_hz(spec.target_a4_hz)} Hz "
        f"({format_cents(spec.cents)}) | mode={args.mode} | "
        f"frames={wav.frames}->{processed.shape[0]}"
    )
    return 0


def _cmd_batch(args: argparse.Namespace) -> int:
    spec = _resolve_tuning(args)
    in_dir = Path(args.input_dir)
    out_dir = Path(args.output_dir)
    if not in_dir.is_dir():
        print(f"Input directory not found: {in_dir}", file=sys.stderr)
        return 2
    files = sorted(p for p in in_dir.glob("*.wav") if p.is_file())
    if not files:
        print(f"No .wav files found in {in_dir}", file=sys.stderr)
        return 1
    res = resolve_resource_config(args.profile, fft_size=args.fft_size, worker_threads=args.workers)

    def _process_one(src: Path) -> dict:
        wav = read_wav(src)
        processed = retune_array(
            wav.samples,
            spec.ratio,
            mode=args.mode,
            fft_size=res.fft_size,
            phase_lock=not args.no_phase_lock,
        )
        dst = out_dir / f"{src.stem}_{format_hz(spec.target_a4_hz)}hz.wav"
        write_wav(dst, processed, wav.sample_rate, bit_depth=args.bit_depth)
        return {"input": str(src), "output": str(dst), "frames": int(processed.shape[0])}

    if res.worker_threads > 1 and len(files) > 1:
        with ThreadPoolExecutor(max_workers=res.worker_threads) as pool:
            results = list(pool.map(_process_one, files))
    else:
        results = [_process_one(src) for src in files]

    if args.json:
        print(
            json.dumps(
                {
                    "target_a4_hz": spec.target_a4_hz,
                    "profile": res.profile,
                    "workers": res.worker_threads,
                    "fft_size": res.fft_size,
                    "files": results,
                },
                indent=2,
            )
        )
        return 0
    print(
        f"Batch retuned {len(results)} WAV file(s) to {out_dir} "
        f"(A4={format_hz(spec.target_a4_hz)} Hz, profile={res.profile}, workers={res.worker_threads})"
    )
    return 0


def _cmd_devices(args: argparse.Namespace) -> int:
    devs = list_audio_devices()
    if args.json:
        print(json.dumps(devs, indent=2))
        return 0
    if not devs:
        print("No live device list available (install optional 'sounddevice': pip install 'retune-audio[live]').")
        return 0
    for d in devs:
        print(
            f"  [{d['index']:2d}] {d['name']}  "
            f"(in={d['max_input_channels']}, out={d['max_output_channels']}, sr={int(d['default_samplerate'])})"
        )
    return 0


def _cmd_live(args: argparse.Namespace) -> int:
    spec = _resolve_tuning(args)
    return run_live_stream(
        a4_hz=spec.target_a4_hz,
        input_device=args.input_device,
        output_device=args.output_device,
        sample_rate=args.sample_rate,
        block_size=args.block_size,
        channels=args.channels,
        fft_size=args.fft_size,
        clock_ppm=args.clock_ppm,
        profile=args.profile,
    )


def _cmd_resources(args: argparse.Namespace) -> int:
    hw = detect_hardware(probe_gpu=True)
    active = resolve_resource_config(args.profile or hw.recommended_profile, cpu_cores=hw.cpu_cores)
    payload = {
        "hardware": hw.to_dict(),
        "active_profile": active.to_dict(),
        "profiles": list_profiles(),
    }
    if args.json:
        print(json.dumps(payload, indent=2))
        return 0
    ram_txt = f"{hw.ram_mb:,} MB" if hw.ram_mb else "unknown"
    vram_txt = f" ({hw.gpu_vram_mb:,} MB VRAM)" if hw.gpu_vram_mb else ""
    print(f"CPU cores: {hw.cpu_cores} | RAM: {ram_txt} | GPU: {hw.gpu_name}{vram_txt}")
    print(f"Recommended profile: {hw.recommended_profile}")
    print(
        f"Active [{active.profile}]: FFT={active.fft_size}, block={active.block_size}, "
        f"workers={active.worker_threads}, mem={active.memory_budget_mb} MB, "
        f"renderer={active.gpu_mode} ({active.spectrum_fps} fps)"
    )
    return 0


def _cmd_doctor(args: argparse.Namespace) -> int:
    report = run_doctor()
    if args.json:
        print(json.dumps(report, indent=2))
        return 0
    print(f"retune doctor — OS: {report['os']} ({report['platform']})")
    print(f"Audio stack: {report['audio_stack']}")
    for check in report["checks"]:
        mark = "OK  " if check["ok"] else "WARN"
        print(f"  [{mark}] {check['name']}: {check['detail']}")
    if report["recommendations"]:
        print("\nNext steps:")
        for rec in report["recommendations"]:
            print(f"  - {rec}")
    return 0


def _cmd_setup(args: argparse.Namespace) -> int:
    spec = _resolve_tuning(args)
    target_os = args.os or detect_os()
    plan = run_setup(
        target_os=target_os,
        a4_hz=spec.target_a4_hz,
        dry_run=args.dry_run,
        state_dir=Path(args.state_dir) if args.state_dir else None,
        home_dir=Path(args.home_dir) if args.home_dir else None,
    )
    if args.json:
        print(json.dumps(plan, indent=2))
        return 0
    mode = "DRY RUN" if args.dry_run else "APPLIED"
    print(f"retune setup ({target_os}) [{mode}] — A4 = {format_hz(spec.target_a4_hz)} Hz")
    for item in plan["files"]:
        print(f"  wrote {item['path']}  ({item['purpose']})")
    for note in plan["instructions"]:
        print(f"  * {note}")
    return 0


def _cmd_uninstall(args: argparse.Namespace) -> int:
    result = run_uninstall(
        dry_run=args.dry_run,
        state_dir=Path(args.state_dir) if args.state_dir else None,
    )
    if args.json:
        print(json.dumps(result, indent=2))
        return 0
    mode = "DRY RUN" if args.dry_run else "REMOVED"
    print(f"retune uninstall [{mode}]")
    if not result["removed"]:
        print("  Nothing to remove — system is already clean.")
    else:
        for p in result["removed"]:
            print(f"  removed {p}")
    for note in result["notes"]:
        print(f"  * {note}")
    return 0


def _find_docs_dir() -> Path:
    # Support PyInstaller frozen single-file EXE / AppImage binaries cleanly.
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        bundled = Path(meipass) / "docs"
        if (bundled / "index.html").is_file():
            return bundled
    here = Path(__file__).resolve()
    for parent in here.parents:
        candidate = parent / "docs"
        if (candidate / "index.html").is_file():
            return candidate
    raise SystemExit("Could not locate docs/ web studio directory.")


def _cmd_tray(args: argparse.Namespace) -> int:
    spec = _resolve_tuning(args)
    return run_tray_app(
        a4_hz=spec.target_a4_hz,
        enable_hotkeys=not args.no_hotkeys,
        with_audio=args.with_audio,
    )


def _cmd_serve(args: argparse.Namespace) -> int:
    docs = _find_docs_dir()
    server, url, _ = start_app_server(
        docs,
        host=args.host,
        port=args.port,
        profile=args.profile,
    )
    print(f"Serving retune Desktop Web Studio + Routing API at {url} (Ctrl+C to stop)")
    if args.open:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
    finally:
        server.server_close()
    return 0


def _add_tuning_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--a4", type=float, default=432.0, help="Target A4 pitch in Hz (default: 432)")
    p.add_argument("--c4", type=float, default=None, help="Target C4 pitch in Hz (overrides --a4)")
    p.add_argument("--preset", type=str, default=None, help="Named preset id (see 'retune presets')")
    p.add_argument("--ref-a4", type=float, default=440.0, help="Source reference A4 in Hz (default: 440)")
    p.add_argument("--clock-ppm", type=float, default=0.0, help="Manual DAC clock-drift offset in ppm")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="retune",
        description="Open-source cross-platform audio retuner (432 Hz or any A4/C4 pitch, tempo unchanged).",
    )
    parser.add_argument("--version", action="version", version=f"retune {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    p_info = sub.add_parser("info", help="Show tuning ratio, cents shift, and octave markers.")
    _add_tuning_args(p_info)
    p_info.add_argument("--json", action="store_true")
    p_info.set_defaults(func=_cmd_info)

    p_presets = sub.add_parser("presets", help="List built-in tuning presets.")
    p_presets.add_argument("--json", action="store_true")
    p_presets.set_defaults(func=_cmd_presets)

    p_measure = sub.add_parser("measure", help="Measure dominant frequency of a WAV file.")
    p_measure.add_argument("input", help="Input WAV path")
    p_measure.add_argument("--expected-hz", type=float, default=None, help="Compute cents error vs this Hz")
    p_measure.add_argument("--min-hz", type=float, default=20.0)
    p_measure.add_argument("--max-hz", type=float, default=None)
    p_measure.add_argument("--json", action="store_true")
    p_measure.set_defaults(func=_cmd_measure)

    p_wav = sub.add_parser("retune-wav", help="Retune a single WAV file (lossless, no ffmpeg required).")
    p_wav.add_argument("input", help="Input WAV path")
    p_wav.add_argument("output", help="Output WAV path")
    _add_tuning_args(p_wav)
    p_wav.add_argument("--mode", choices=("phase-vocoder", "varispeed"), default="phase-vocoder")
    p_wav.add_argument("--fft-size", type=int, default=8192)
    p_wav.add_argument("--no-phase-lock", action="store_true")
    p_wav.add_argument("--bit-depth", type=int, choices=(16, 24, 32), default=24)
    p_wav.add_argument("--float-out", action="store_true", help="Write 32-bit IEEE float WAV")
    p_wav.add_argument("--json", action="store_true")
    p_wav.set_defaults(func=_cmd_retune_wav)

    p_batch = sub.add_parser("batch", help="Retune every WAV file in a directory.")
    p_batch.add_argument("input_dir")
    p_batch.add_argument("output_dir")
    _add_tuning_args(p_batch)
    p_batch.add_argument("--mode", choices=("phase-vocoder", "varispeed"), default="phase-vocoder")
    p_batch.add_argument("--profile", choices=tuple(PROFILES.keys()), default="balanced")
    p_batch.add_argument("--workers", type=int, default=None, help="CPU worker threads for parallel batch processing")
    p_batch.add_argument("--fft-size", type=int, default=None)
    p_batch.add_argument("--no-phase-lock", action="store_true")
    p_batch.add_argument("--bit-depth", type=int, choices=(16, 24, 32), default=24)
    p_batch.add_argument("--json", action="store_true")
    p_batch.set_defaults(func=_cmd_batch)

    p_devs = sub.add_parser("devices", help="List available audio input/output devices.")
    p_devs.add_argument("--json", action="store_true")
    p_devs.set_defaults(func=_cmd_devices)

    p_res = sub.add_parser("resources", help="Inspect detected CPU/RAM/GPU and recommended resource profile.")
    p_res.add_argument("--profile", choices=tuple(PROFILES.keys()), default=None)
    p_res.add_argument("--json", action="store_true")
    p_res.set_defaults(func=_cmd_resources)

    p_live = sub.add_parser("live", help="Run real-time duplex audio retuning.")
    _add_tuning_args(p_live)
    p_live.add_argument("--input-device", default=None)
    p_live.add_argument("--output-device", default=None)
    p_live.add_argument("--sample-rate", type=float, default=48000.0)
    p_live.add_argument("--profile", choices=tuple(PROFILES.keys()), default="balanced")
    p_live.add_argument("--block-size", type=int, default=None)
    p_live.add_argument("--channels", type=int, default=2)
    p_live.add_argument("--fft-size", type=int, default=None)
    p_live.set_defaults(func=_cmd_live)

    p_doc = sub.add_parser("doctor", help="Inspect OS audio stack and print actionable setup advice.")
    p_doc.add_argument("--json", action="store_true")
    p_doc.set_defaults(func=_cmd_doctor)

    p_setup = sub.add_parser("setup", help="Generate reversible user-space OS audio integration files.")
    _add_tuning_args(p_setup)
    p_setup.add_argument("--os", choices=("linux", "macos", "windows"), default=None)
    p_setup.add_argument("--dry-run", action="store_true")
    p_setup.add_argument("--state-dir", default=None)
    p_setup.add_argument("--home-dir", default=None)
    p_setup.add_argument("--json", action="store_true")
    p_setup.set_defaults(func=_cmd_setup)

    p_un = sub.add_parser("uninstall", help="Remove files created by 'retune setup' cleanly.")
    p_un.add_argument("--dry-run", action="store_true")
    p_un.add_argument("--state-dir", default=None)
    p_un.add_argument("--json", action="store_true")
    p_un.set_defaults(func=_cmd_uninstall)

    p_tray = sub.add_parser("tray", help="Launch desktop system-tray icon with global hotkeys (Ctrl+Alt+R / Up / Down).")
    _add_tuning_args(p_tray)
    p_tray.add_argument("--no-hotkeys", action="store_true", help="Disable global hotkeys")
    p_tray.add_argument("--with-audio", action="store_true", help="Start live sounddevice stream alongside tray icon")
    p_tray.set_defaults(func=_cmd_tray)

    p_serve = sub.add_parser("serve", help="Run the interactive local Web Studio with routing & resource APIs.")
    p_serve.add_argument("--host", default="127.0.0.1")
    p_serve.add_argument("--port", type=int, default=4320)
    p_serve.add_argument("--profile", choices=tuple(PROFILES.keys()), default="balanced")
    p_serve.add_argument("--open", action="store_true")
    p_serve.set_defaults(func=_cmd_serve)

    p_app = sub.add_parser("app", help="Alias for 'serve --open': launch desktop studio window with live API.")
    p_app.add_argument("--host", default="127.0.0.1")
    p_app.add_argument("--port", type=int, default=4320)
    p_app.add_argument("--profile", choices=tuple(PROFILES.keys()), default="balanced")
    p_app.set_defaults(func=lambda a: _cmd_serve(argparse.Namespace(host=a.host, port=a.port, profile=a.profile, open=True)))

    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    # Honor NO_COLOR / UTF-8 safely on Windows terminals.
    if os.name == "nt" and hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
