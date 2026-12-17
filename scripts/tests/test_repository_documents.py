"""Regression checks for repository-wide contributor documents."""

from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def test_regression_2012_code_of_conduct():
    """Contributors can find a nonempty code of conduct at the repository root."""
    policy = ROOT / "CODE_OF_CONDUCT.md"
    assert policy.is_file(), "Missing CODE_OF_CONDUCT.md at the repository root"
    assert policy.read_text(encoding="utf-8").strip(), "CODE_OF_CONDUCT.md is empty"
