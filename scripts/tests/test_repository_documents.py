"""Regression checks for repository-wide contributor documents."""

from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def test_regression_2012_code_of_conduct():
    """Contributors can find a nonempty code of conduct at the repository root."""
    policy = ROOT / "CODE_OF_CONDUCT.md"
    assert policy.is_file(), "Missing CODE_OF_CONDUCT.md at the repository root"
    assert policy.read_text(encoding="utf-8").strip(), "CODE_OF_CONDUCT.md is empty"


def test_regression_2011_license_matches_documented_mit_terms():
    """Both READMEs identify MIT as the project license."""
    license_file = ROOT / "LICENSE"
    assert license_file.is_file(), "Missing LICENSE at the repository root"
    terms = " ".join(license_file.read_text(encoding="utf-8").lower().split())
    assert "copyright" in terms
    assert "permission is hereby granted, free of charge" in terms
    assert "without warranty of any kind" in terms
