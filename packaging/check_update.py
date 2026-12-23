"""Verify the NSIS package against the feed used by electron-updater."""

import base64
import hashlib
import sys
from pathlib import Path

import yaml

folder, version = Path(sys.argv[1]), sys.argv[2]
feed = yaml.safe_load((folder / "latest.yml").read_text(encoding="utf-8"))
product = "Jevora-IDE" if "--legacy" in sys.argv[3:] else "Jevora"
installer = folder / f"{product}-Setup-{version}.exe"
with installer.open("rb") as handle:
    digest = base64.b64encode(hashlib.file_digest(handle, "sha512").digest()).decode("ascii")
if feed["version"] != version or feed["path"] != installer.name or feed["sha512"] != digest:
    raise SystemExit("Incorrect update version, path or digest")
file = feed["files"][0]
if file["url"] != installer.name or file["sha512"] != digest or file["size"] != installer.stat().st_size:
    raise SystemExit("Incorrect installer entry")
print(f"Verified {installer.name}")
