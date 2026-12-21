"""Offline snapshot round trips for #2010. Requires bash and jq."""

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parents[1]


def export_snapshot(root, credentials=2, slices=1):
    """Run the exporter in a disposable checkout with deterministic Soroban replies."""
    scripts = root / "scripts"
    scripts.mkdir()
    exporter = shutil.copy(SCRIPTS / "snapshot.sh", scripts)
    soroban = root / "soroban"
    soroban.write_text(
        """#!/bin/bash
set -eu
case "$8" in
    get_credential_count) echo "$CREDENTIALS" ;;
    get_slice_count) echo "$SLICES" ;;
    get_credential) printf '{"credential":%s}' "${10}" ;;
    get_slice) printf '{"slice":%s}' "${10}" ;;
    *) exit 1 ;;
esac
"""
    )
    soroban.chmod(0o755)
    snapshot = root / "snapshot.json"
    subprocess.run(
        ["bash", exporter, snapshot],
        check=True,
        env={
            "PATH": f"{root}{os.pathsep}{os.environ['PATH']}",
            "CONTRACT_QUORUM_PROOF": "C_TEST",
            "STELLAR_NETWORK": "standalone",
            "CREDENTIALS": str(credentials),
            "SLICES": str(slices),
        },
    )
    return snapshot


def verify(snapshot):
    """Verify the exported file with the real recovery script."""
    return subprocess.run(
        ["bash", SCRIPTS / "verify_snapshot.sh", snapshot], capture_output=True, text=True
    )


@pytest.mark.parametrize("credentials,slices", [(0, 0), (2, 3)])
def test_regression_2010_snapshot_round_trip(tmp_path, credentials, slices):
    snapshot = export_snapshot(tmp_path, credentials, slices)
    data = json.loads(snapshot.read_text())
    assert data["contract_id"] == "C_TEST"
    assert data["network"] == "standalone"
    assert data["credentials"] == [{"credential": i + 1} for i in range(credentials)]
    assert data["slices"] == [{"slice": i + 1} for i in range(slices)]
    result = verify(snapshot)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "0 failed" in result.stdout


@pytest.mark.parametrize(
    "field,value,reason",
    [
        ("credential_count", 3, "Credential array length"),
        ("slice_count", 0, "Slice array length"),
        ("credentials", [None, {"credential": 2}], "No null credentials"),
    ],
)
def test_regression_2010_reject_corrupted_export(tmp_path, field, value, reason):
    snapshot = export_snapshot(tmp_path)
    data = json.loads(snapshot.read_text())
    data[field] = value
    snapshot.write_text(json.dumps(data))
    result = verify(snapshot)
    assert result.returncode == 1, result.stdout + result.stderr
    assert f"[FAIL] {reason}" in result.stdout
