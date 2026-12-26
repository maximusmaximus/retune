"""One-command verification runner: Python unit/E2E tests + Node JS tests + browser smoke test."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
SRC_DIR = REPO_ROOT / "src"


def _run(label: str, cmd: list[str], extra_env: dict[str, str] | None = None) -> None:
    print(f"\n=== {label} ===")
    env = os.environ.copy()
    existing = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = str(SRC_DIR) if not existing else f"{SRC_DIR}{os.pathsep}{existing}"
    if extra_env:
        env.update(extra_env)
    proc = subprocess.run(cmd, cwd=str(REPO_ROOT), env=env)
    if proc.returncode != 0:
        raise SystemExit(proc.returncode)


def main() -> int:
    _run("Python unit & CLI E2E tests", [sys.executable, "-m", "unittest", "discover", "-s", "tests", "-v"])
    _run("Node JS DSP & Pages tests", ["node", "--test", "tests/js/core.test.mjs", "tests/js/pages.test.mjs"])
    _run("Headless browser E2E smoke test", ["node", "scripts/smoke_e2e.mjs"])
    print("\nALL CHECKS PASSED.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
