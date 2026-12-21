"""Offline configuration validation for #2009."""

import os
import shutil
import subprocess
from pathlib import Path

import pytest

CONTRACTS = ("CONTRACT_QUORUM_PROOF", "CONTRACT_SBT_REGISTRY", "CONTRACT_ZK_VERIFIER")
VALID = {
    "STELLAR_NETWORK": "testnet",
    "CONTRACT_QUORUM_PROOF": "C_PROOF",
    "CONTRACT_SBT_REGISTRY": "C_REGISTRY",
    "CONTRACT_ZK_VERIFIER": "C_VERIFIER",
}


def validate(root, values):
    """Isolate the validator from the developer's environment and the network."""
    scripts = root / "scripts"
    scripts.mkdir()
    validator = shutil.copy(Path(__file__).resolve().parents[1] / "validate_env.sh", scripts)
    (root / "environments.toml").write_text('[testnet]\nrpc_url = "https://rpc.invalid"\n')
    (root / ".env").write_text("".join(f"{key}={value}\n" for key, value in values.items()))
    curl = root / "curl"
    curl.write_text("""#!/bin/bash
echo '{"result":{"entries":[]}}'
""")
    curl.chmod(0o755)
    return subprocess.run(
        ["bash", validator],
        env={"PATH": f"{root}{os.pathsep}{os.environ['PATH']}"},
        text=True,
        capture_output=True,
    )


def test_regression_2009_configured_environment(tmp_path):
    result = validate(tmp_path, VALID)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "Environment configuration is valid" in result.stdout


@pytest.mark.parametrize("key", list(VALID))
@pytest.mark.parametrize("empty", [False, True], ids=["missing", "empty"])
def test_regression_2009_required_variables(tmp_path, key, empty):
    values = VALID.copy()
    if empty:
        values[key] = ""
    else:
        del values[key]
    result = validate(tmp_path, values)
    assert result.returncode == 1
    assert f"ERROR: {key} is not set in .env" in result.stdout


def test_regression_2009_unknown_network(tmp_path):
    result = validate(tmp_path, {**VALID, "STELLAR_NETWORK": "unknown"})
    assert result.returncode == 1
    assert "ERROR: STELLAR_NETWORK=unknown is not defined" in result.stdout


@pytest.mark.parametrize("key", CONTRACTS)
@pytest.mark.parametrize("placeholder", ["<contract-id>", "change-me-now"])
def test_regression_2009_placeholder_contracts(tmp_path, key, placeholder):
    result = validate(tmp_path, {**VALID, key: placeholder})
    assert result.returncode == 1
    assert f"ERROR: {key} is not configured" in result.stdout
    assert "Verifying contracts" not in result.stdout
