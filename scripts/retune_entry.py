"""PyInstaller single-file executable entrypoint for retune desktop releases."""

from __future__ import annotations

from retune.cli import main

if __name__ == "__main__":
    raise SystemExit(main())
