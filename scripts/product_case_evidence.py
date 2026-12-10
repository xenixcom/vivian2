#!/usr/bin/env python3
"""Run one clean product case and reuse the existing private evidence archive."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import toolchain_selftest_evidence as evidence

ROOT = Path(__file__).resolve().parents[1]


def context(target):
    if target not in ("android", "ios") or (target == "ios" and sys.platform != "darwin"):
        raise ValueError("Unsupported target")
    case = os.environ["CASE_ID"]
    if not re.fullmatch(r"[A-Z]-[0-9]{2}", case):
        raise ValueError("Invalid case ID")
    return case, ROOT / "test/reports" / target, Path(os.environ["RUNNER_TEMP"]) / "vivian-product"


def run(target):
    case, base, folder = context(target)
    sha = evidence.identity(ROOT)
    folder.mkdir(mode=0o700)
    base.mkdir(parents=True, exist_ok=True)
    prefix = case.lower().replace("-", "") + "-"
    if base.is_symlink() or (base / "run.log").exists() or list(base.glob(prefix + "*")):
        raise ValueError("Expected fresh validation reports")
    env = {k: v for k, v in os.environ.items() if k not in
           ("GH_TOKEN", "GITHUB_TOKEN", "GITHUB_PAT", "GH_ENTERPRISE_TOKEN",
            "VIVIAN_TEST_TARGET", "VIVIAN_BUILD_REUSE")}
    config = json.loads(subprocess.check_output(["node", "test/run.ts", "config"], cwd=ROOT, env=env))
    if config["fast"] or config["verbose"]:
        raise ValueError("Product validation requires nonfast, private output")
    with (folder / "cli.log").open("xb") as out:
        rc = subprocess.run(["./run", "test", target, "--test", case], cwd=ROOT,
                            env=env, stdout=out, stderr=subprocess.STDOUT, check=False).returncode
    evidence.identity(ROOT)
    (folder / "result.json").write_text(json.dumps(
        {"source_sha": sha, "target": target, "case": case, "child_exit": rc}))
    print("PRODUCT_CASE", case, "exit=" + str(rc))
    return rc


def archive(target):
    import android_remote_session as agent
    case, base, folder = context(target)
    sha = evidence.identity(ROOT)
    prefix = case.lower().replace("-", "") + "-"
    log = base / "run.log"
    if base.is_symlink() or log.is_symlink():
        raise ValueError("Unsafe reports")
    # Preserve a failed launch log even if no case directory was created.
    if not log.exists() and (folder / "cli.log").is_file():
        log.write_bytes(evidence.regular(folder / "cli.log"))
    if not list(base.glob(prefix + "*")) and log.is_file():
        (base / (prefix + "precase-" + agent.RUN + "-" + agent.ATTEMPT)).mkdir()
    agent.private()
    base_sha = agent.gh(f"{agent.API}/git/ref/heads/main")["object"]["sha"]
    agent.gh(f"{agent.API}/git/refs", "POST",
             {"ref": f"refs/heads/{agent.BRANCH}", "sha": base_sha})
    result = {"case": case, "target": target, "source_sha": sha}
    try:
        if (folder / "result.json").is_file():
            result.update(json.loads(evidence.regular(folder / "result.json")))
        result.update(agent.archive_a01_evidence(base, set(), case_id=case))
        agent.verify_archive_readback(result)
        lines = log.read_text(encoding="utf8", errors="replace").splitlines()
        selected = [line for line in lines if re.fullmatch(r"\[TEST_CASE\] .+ selected=true", line)]
        # Report the actual CLI status; the case owns its acceptance criteria.
        statuses = [status for status in ("PASS", "PASS_WITH_WARNING", "FAIL", "NOT_TESTED")
                    if any(line.startswith(f"[TEST_RESULT] platform={target} status={status} exitCode=")
                           for line in lines)]
        status = statuses[0] if len(statuses) == 1 else "NOT_TESTED"
        declared = result.get("declared_status")
        case_ok = (result.get("child_exit") == 0 and status in ("PASS", "PASS_WITH_WARNING")
                   and selected == [f"[TEST_CASE] {case} selected=true"]
                   and f"[SESSION_RESULT] platform={target} status={status} exitCode=0" in lines
                   and f"[CLEANUP] platform={target} status=PASS" in lines
                   and (case == "A-01" and "[A-01] checkpoint=assertions_passed" in lines
                        or case != "A-01" and declared in ("PASS", "PASS_WITH_WARNING")))
        case_ok = (case_ok and lines.count(f"[TEST_RESULT] platform={target} status={status} exitCode=0") == 1
                   and not any(line.startswith(f"[NOT_TESTED] {case}:") for line in lines))
        result.update(cli_status=status, case_verified=case_ok)
    except Exception:
        result.update(case_verified=False)
    # Optional A-01 diagnostic sidecar stays separate from the product verdict.
    if case == "A-01" and result.get("archive_complete") and result.get("archive_readback_verified"):
        try:
            import toolchain_a01_health_evidence as health
            staged = folder / "system-health"
            health.stage(base, set(), staged)
            reference = health.h.digest(health.h.read(ROOT / "test/core/assets/tone.wav", 16_000_000))
            result["system_health_delivery"] = health.archive(
                agent, staged, base, sha, sys.platform, target, reference)
        except Exception:
            result["system_health_delivery"] = "INCOMPLETE"
    agent.publish("validation.json", result)
    complete = result.get("archive_complete") and result.get("archive_readback_verified")
    print("PRODUCT_CASE_ARCHIVE", "COMPLETE" if complete else "INCOMPLETE")
    return 0 if complete and result.get("case_verified") else 1


if __name__ == "__main__":
    try:
        action, target = sys.argv[1:]
        if action not in ("run", "archive"):
            raise ValueError("Unknown action")
        sys.exit(run(target) if action == "run" else archive(target))
    except Exception:
        print("PRODUCT_CASE_EVIDENCE FAIL")
        sys.exit(1)
