"""Pure deployment acceptance helpers; no A01 verdict changes."""
import hashlib
import json
import re
import zipfile
from pathlib import Path

SHA = re.compile(r"[0-9a-f]{64}")
NONCE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
REVISIONS = ("VIVIAN_DEPLOY_REV_A", "VIVIAN_DEPLOY_REV_B")


def apk_hash(path, revision):
    if revision not in REVISIONS:
        raise ValueError("unknown revision")
    with zipfile.ZipFile(path) as apk:
        scripts = [apk.read(n) for n in apk.namelist()
                   if n.startswith("assets/public/") and n.endswith(".js")]
        if not any(revision.encode() in s for s in scripts):
            raise ValueError("deployment revision absent")
        if any(b"VIVIAN_A01_HARNESS_DIAG" in s for s in scripts):
            raise ValueError("A01 fixture unexpectedly included")
        if any(other.encode() in s for other in REVISIONS if other != revision for s in scripts):
            raise ValueError("unexpected revision")
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def signing_digest(output):
    values = re.findall(r"(?m)^Signer #\d+ certificate SHA-256 digest: ([0-9a-fA-F]{64})\s*$", output)
    if len(values) != 1:
        raise ValueError("expected exactly one APK signer")
    return values[0].lower()


def marker(raw, revision):
    if len(raw) > 4096:
        raise ValueError("marker too large")
    data = json.loads(raw)
    if not isinstance(data, dict) or data.get("revision") != revision:
        raise ValueError("wrong revision")
    if not isinstance(data.get("nonce"), str) or not NONCE.fullmatch(data["nonce"]):
        raise ValueError("invalid nonce")
    for key in ("started", "sequence"):
        if type(data.get(key)) is not int or data[key] <= 0:
            raise ValueError("invalid marker counter")
    return data


def fresh_progress(first, second, prior_nonce=None):
    return (first["nonce"] == second["nonce"]
            and second["nonce"] != prior_nonce
            and first["revision"] == second["revision"]
            and first["started"] == second["started"]
            and second["sequence"] > first["sequence"])


def verdict(records):
    if len(records) != 2:
        return False
    for expected, r in zip(REVISIONS, records):
        if r.get("revision") != expected or not all(r.get(k) is True for k in
                ("real_build", "install_success", "fresh_marker", "ownership_verified")):
            return False
        if not all(isinstance(r.get(k), str) and SHA.fullmatch(r[k])
                   for k in ("apk_sha256", "signing_sha256")):
            return False
        if not isinstance(r.get("nonce"), str) or not NONCE.fullmatch(r["nonce"]):
            return False
        if not isinstance(r.get("boot_id"), str) or not NONCE.fullmatch(r["boot_id"]):
            return False
        if not isinstance(r.get("serial"), str) or not re.fullmatch(r"emulator-\d+", r["serial"]):
            return False
        if r.get("installed_sha256") not in ("unavailable", r["apk_sha256"]):
            return False
    a, b = records
    return (a["boot_id"] == b["boot_id"] and a["serial"] == b["serial"]
            and a["signing_sha256"] == b["signing_sha256"]
            and a["apk_sha256"] != b["apk_sha256"] and a["nonce"] != b["nonce"])


def installed_base_path(output, app="io.labx.vivian"):
    """Parse one APK only; Android randomized install directory may contain '~'."""
    paths = [line.strip()[8:] for line in output.splitlines()
             if line.strip().startswith("package:")]
    if len(paths) != 1:
        raise ValueError("expected one installed APK")
    path = paths[0]
    # Restrict to the expected package under /data/app, not arbitrary guest paths.
    if not re.fullmatch(r"/data/app/(?:[A-Za-z0-9_~+=.-]+/)*"
                        + re.escape(app) + r"(?:-[A-Za-z0-9_~+=.-]+)?/base\.apk", path):
        raise ValueError("unexpected installed APK path")
    if any(part in (".", "..") for part in path.split("/")):
        raise ValueError("unsafe installed APK path")
    return path
