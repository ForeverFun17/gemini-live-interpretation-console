#!/usr/bin/env python3
"""Pack the 8 zero-build public/ files into dist/deploy.zip and verify integrity."""

from __future__ import annotations

import argparse
from pathlib import Path
import sys
import zipfile

EXPECTED_FILES = (
    "_worker.js",
    "admin.html",
    "app.js",
    "capture-worklet.js",
    "index.html",
    "playback-worklet.js",
    "style.css",
    "ui-cms.js",
)


def parse_args() -> argparse.Namespace:
    root = Path(__file__).resolve().parent.parent
    parser = argparse.ArgumentParser(
        description="Package public/ assets into a Cloudflare Pages deployable zip."
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=root / "dist" / "deploy.zip",
        help="Output zip path (default: dist/deploy.zip)",
    )
    return parser.parse_args()


def pack(public_dir: Path, out_path: Path) -> None:
    if not public_dir.is_dir():
        raise FileNotFoundError(f"Missing public directory: {public_dir}")

    missing = [name for name in EXPECTED_FILES if not (public_dir / name).is_file()]
    if missing:
        raise FileNotFoundError(
            f"Missing expected file(s) in {public_dir}: {', '.join(missing)}"
        )

    out_path.parent.mkdir(parents=True, exist_ok=True)
    if out_path.exists():
        out_path.unlink()

    with zipfile.ZipFile(
        out_path, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=6
    ) as zf:
        for name in sorted(EXPECTED_FILES):
            src = public_dir / name
            zf.write(src, arcname=name)

    with zipfile.ZipFile(out_path, mode="r") as zf:
        bad_member = zf.testzip()
        if bad_member is not None:
            raise zipfile.BadZipFile(f"Archive integrity check failed on: {bad_member}")
        names = zf.namelist()
        if len(names) != len(EXPECTED_FILES):
            raise RuntimeError(
                f"Expected {len(EXPECTED_FILES)} entries in zip, found {len(names)}"
            )

    size_bytes = out_path.stat().st_size
    print(f"Packed {len(EXPECTED_FILES)} files -> {out_path} ({size_bytes} bytes)")
    print("Integrity check (testzip): OK")


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    args = parse_args()
    out_path = args.out if args.out.is_absolute() else (Path.cwd() / args.out)
    try:
        pack(root / "public", out_path)
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
