#!/usr/bin/env bash
set -euo pipefail

A4="${1:-432}"
ACTION="${2:-install}"

if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 is required." >&2
  exit 1
fi

case "$ACTION" in
  install)
    python3 -m retune.cli setup --os linux --a4 "$A4"
    if command -v systemctl >/dev/null 2>&1; then
      echo "Restarting user PipeWire session..."
      systemctl --user restart pipewire wireplumber || true
    fi
    if command -v pactl >/dev/null 2>&1; then
      echo "Tip: pactl set-default-sink effect_input.retune"
    fi
    ;;
  uninstall)
    python3 -m retune.cli uninstall
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user restart pipewire wireplumber || true
    fi
    ;;
  *)
    echo "Usage: $0 [A4_HZ] [install|uninstall]" >&2
    exit 2
    ;;
esac
