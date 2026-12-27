# retune

**Open-source, cross-platform audio retuner — 432 Hz or any A4/C4 pitch, tempo unchanged.**

Live interactive Web Studio & Downloads: **[maximusmaximus.github.io/retune](https://maximusmaximus.github.io/retune/)**
Latest Releases (Windows, macOS, Linux, **Android APK**, Python wheel + SHA-256): **[GitHub Releases](https://github.com/maximusmaximus/retune/releases/latest)**

`retune` is a clean-room MIT-licensed alternative inspired by system-wide 432 Hz retuning tools — built for **Windows, macOS, Linux (PipeWire/PulseAudio), Android (APK), and any modern browser** with visual **IN → OUT routing**, dual IN/OUT frequency spectrum visualization, and scalable **CPU / GPU / memory** controls.

---

## Why `retune` is better

| Area | Closed-source desktop tools (e.g. YBK 432hz) | `retune` (MIT) |
|---|---|---|
| **Platforms** | Windows & macOS only | **Windows, macOS, Linux (PipeWire/PulseAudio) & Browser** |
| **Download & privacy** | Email signup wall, closed binary | **Zero email, zero telemetry, readable open source** |
| **Hot-plugged speakers** | Windows installer must be re-run after adding USB/Bluetooth outputs | **Dynamic device/sink following — zero reinstall** |
| **Verified pitch accuracy** | Closed black box (±0.2¢ claimed) | **< 0.2 cents verified (41 Hz–4 kHz)** in automated FFT tests |
| **Clock drift correction** | Proprietary DAC clock ppm correction | **Open EWMA ppm drift estimator** + manual `--clock-ppm` override |
| **Presets & modes** | Starts at 432 Hz, fixed shifter | **9 presets** (432, 440, 415, 430, 435, 442, C4=256, 528, 466) + **Phase Vocoder / Low-Latency Grain / Varispeed** |
| **Web Studio & export** | None | **Live AudioWorklet, local file player, tab/system capture & 16/24-bit WAV export** |
| **Blind ear test** | None | **Built-in Blind A/B/X test** with exact binomial p-value |
| **CLI & batch** | GUI only | **`retune-wav`, `batch`, `measure`, `doctor`, `setup`, `uninstall`, `--json`** |

---

## Quick start

### 1. Zero-install Browser Studio (Win / macOS / Linux)
Open **[maximusmaximus.github.io/retune](https://maximusmaximus.github.io/retune/)**:
- Click **▶ Test Tone** to audition 440 Hz vs 432 Hz instantly (sine, A-major chord, sweep, or pink noise).
- Drag & drop any audio file (WAV/MP3/FLAC/OGG/M4A) — processed **100% locally** — and export retuned **16-bit or 24-bit WAV**.
- Click **Capture Tab / System Audio** (Chrome/Edge desktop) to retune YouTube, Spotify Web, or browser audio live.
- Run the **Blind A/B/X test** to see if your ears statistically distinguish A4 = 440 vs your target pitch.

### 2. Python CLI (Windows, macOS, Linux)

Requires Python 3.9+ and `numpy` (no `ffmpeg` required for WAV processing):

```bash
pip install -e .              # Core CLI, DSP engine, offline WAV/batch, doctor, setup
pip install -e ".[live,dev]"  # Optional real-time PortAudio streaming (sounddevice) + pytest
pip install -e ".[tray]"      # System-tray badge icon + global hotkeys (Ctrl+Alt+R / Up / Down)
pip install -e ".[all]"       # Everything combined
```

Common commands:

```bash
retune app --profile studio                # Launch desktop studio with live OS routing & resource API
retune resources                            # Detect CPU cores, RAM, GPU & recommended profile
retune presets                              # List all 9 built-in tuning presets
retune info --a4 432                        # Show ratio, cents, C4, and octave markers
retune info --c4 256 --json                 # Scientific pitch in JSON
retune retune-wav in.wav out.wav --a4 432   # Lossless 24-bit WAV retune (tempo unchanged)
retune batch ./in_wavs ./out_wavs --a4 432 --workers 4  # Parallel batch retuning
retune measure out.wav --expected-hz 432    # Verify output peak Hz and cents error
retune tray --a4 432 --with-audio           # System-tray icon + global hotkeys + resource profiles
retune doctor                               # Inspect your OS audio stack (non-destructive)
retune serve --open                         # Run the interactive Web Studio + routing API locally
```

---

## OS system-wide setup (reversible, zero admin restarts)

Every setup command supports `--dry-run` and writes a manifest so `retune uninstall` cleanly restores your machine.

### Linux (PipeWire — first-class, no root)
```bash
sudo apt install rubberband-ladspa   # Fedora: dnf install rubberband-ladspa | Arch: pacman -S rubberband
retune setup --os linux --a4 432
systemctl --user restart pipewire wireplumber
pactl set-default-sink effect_input.retune
```
Hot-plugged USB/Bluetooth headphones follow automatically. Remove everything with `retune uninstall`.

### macOS (14.2+ live CoreAudio Process Tap & BlackHole fallback)
```bash
retune setup --os macos --a4 432
# Build and run the live zero-driver CoreAudio Process Tap (excludes self PID, follows output changes):
cd native/macos && swift build -c release
.build/release/retune-tap --list-devices
.build/release/retune-tap --a4 432 --profile studio --spectrum
```
On macOS 12–14.1, install BlackHole 2ch (`brew install blackhole-2ch`) and run `retune live --a4 432`.

### Android 10+ (Direct APK Download)
Download **`retune-android.apk`** from the [GitHub Pages Download Center](https://maximusmaximus.github.io/retune/#downloads) or [GitHub Releases](https://github.com/maximusmaximus/retune/releases/latest/download/retune-android.apk).
- Includes live ON/OFF dial, presets, **IN → OUT routing** (Speaker / Bluetooth / USB), **Test Tone / Mic / Android 10+ `AudioPlaybackCapture`**, **Overlay & Split IN/OUT FFT visualizer**, and **Eco / Balanced / Studio / Max** CPU/FFT/FPS resource controls.
- Verified with JUnit DSP unit tests (`gradle testDebugUnitTest`) in CI.
- Install directly on your phone or via `adb install -r retune-android.apk`.

### Windows 10/11 (zero-admin dynamic routing)
```powershell
.\scripts\build_windows.ps1 -IncludeLive
retune setup --os windows --a4 432
```
Optional system-wide routing without restarting `audiosrv` or UAC prompts: install `VB-Audio.Cable` (`winget install VB-Audio.Cable`), set **CABLE Input** as Windows default output, and run:
```powershell
retune live --input-device "CABLE Output" --a4 432
```
Note: ASIO and WASAPI Exclusive Mode apps intentionally bypass Windows shared audio.

---

## Testing & Verification

Run the entire suite (Python DSP & CLI E2E + Node 24 JS engine + real headless browser smoke test) in one command:

```bash
python scripts/verify_all.py
```

Or individually:

```bash
python -m unittest discover -s tests -v
node --test tests/js/core.test.mjs tests/js/pages.test.mjs
node scripts/smoke_e2e.mjs
```

### What is verified
- **Tuning math**: A4↔C4 round-trips, interval ratios, cents, clamping, validation, octave grids, exact ABX binomial p-values.
- **Acoustic DSP accuracy**: 41.2 Hz to 4,000 Hz sine sweeps retuned via the tempo-unchanged phase vocoder verified with Blackman-Harris zero-padded parabolic FFT peak measurement to **< 0.2 cents**, exact single-sample duration preservation, stereo channel isolation, varispeed, silence/NaN safety.
- **Real-time streaming**: Chunk-by-chunk `RealtimeRetuner` verified for click-free equal-power ON/OFF toggling.
- **Clock drift**: EWMA ppm estimator convergence under simulated +120 ppm DAC drift and OS stall outlier rejection.
- **CLI E2E**: Subprocess tests covering `info`, `presets`, `doctor`, `retune-wav` → `measure`, `batch`, `setup`, and `uninstall`.
- **Browser E2E smoke test**: Real headless Chromium/Edge via CDP verifying zero console/page errors, desktop (1440px) & mobile (390px) overflow-free layouts, dial ON/OFF toggle, ±1 Hz stepper, presets, A4/C4 anchor switch, Settings panel, OS tabs, Blind A/B/X scoring, Fullscreen toggle, and `R` reset shortcut.

---

## License

MIT License. Clean-room open-source implementation inspired by the concept of system-wide 432 Hz retuning; contains no proprietary code or branding.
