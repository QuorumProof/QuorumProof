# Fuzz testing

Issue #1487. QuorumProof uses [cargo-fuzz](https://rust-fuzz.github.io/book/cargo-fuzz.html)
(libFuzzer) to fuzz the core cryptographic and credential-handling paths.
A broader guide to the fuzz suite — including corpus management and reproducing
historical findings — is at [`docs/fuzz-testing-guide.md`](../docs/fuzz-testing-guide.md).

## Fuzz targets

| Target | What it exercises |
| --- | --- |
| `fuzz_verification_functions` | Groth16 / PLONK proof parsing and verification entry points |
| `fuzz_bbs_plus_operations` | BBS+ selective-disclosure sign / verify / derive paths |
| `fuzz_zk_verifier` | ZK verifier contract dispatch and public-input parsing |
| `fuzz_credential_issuance` | Credential issuance, metadata hashing, and revocation |
| `fuzz_batch_operations` | Batch-verify and batch-issue paths |

## CI pass/fail semantics

### PR / push jobs (`fuzz` workflow job)

The 30-second fuzz run on pull requests and pushes to `main`/`develop`
**fails the build** if any crash, timeout, or sanitiser violation is detected.
`continue-on-error` is intentionally absent — a newly discovered crash in any
of the five targets will block the PR so it is triaged before merging.

Crash artifacts (the reproducing input) are uploaded as a GitHub Actions
artifact (`fuzz-crashes-<target>`) on failure.

### Nightly jobs (`fuzz-nightly` workflow job)

The extended 5-minute nightly run (scheduled at 02:00 UTC) also **fails the
job** on crash, but because it is triggered by `schedule` (not by a PR), it
does not block any merge. Instead, on failure it:

1. Uploads crash artifacts to the Actions run.
2. Opens a GitHub issue labeled `bug`, `security`, and `fuzz-crash` with a
   direct link to the run and reproduction instructions.

This ensures nightly findings are immediately visible in the issue tracker
rather than requiring someone to manually check the Actions tab.

## Running locally

```bash
# One-off 30-second run (same as CI)
cd fuzz
cargo +nightly fuzz run fuzz_verification_functions -- -max_total_time=30

# Extended run (no time limit — Ctrl-C to stop)
cargo +nightly fuzz run fuzz_bbs_plus_operations

# Reproduce a crash from a saved input file
cargo +nightly fuzz run fuzz_zk_verifier path/to/crash-input
```

Crash inputs are written to `fuzz/artifacts/<target>/` automatically by
libFuzzer.  Commit any non-trivial reproducer to `fuzz/corpus/<target>/` so
it is exercised on all future runs.

## Triaging a nightly crash

Nightly findings (e.g. #2103–#2106) arrive as issues opened by the
`fuzz-nightly` job, each linking to the Actions run that produced the crash.
Triage them as follows:

1. **Download the crash artifact.** Open the linked Actions run, scroll to the
   `Artifacts` section, and download `fuzz-crashes-<target>`. Unzip it — it
   contains the exact input that triggered the crash (typically named
   `crash-<hash>`).
2. **Reproduce locally.** Pass the artifact path to the target:

   ```bash
   cd fuzz
   cargo +nightly fuzz run <target> path/to/crash-<hash>
   ```

   Confirm the crash reproduces deterministically before investigating.
3. **Classify the failure.** Read the panic/abort message carefully:
   - **Genuine contract panic** — the panic originates inside the contract
     code under test (e.g. an arithmetic overflow, out-of-bounds slice index,
     or an explicit `panic!`/`unwrap()` in a verification path). This is a
     real bug: fix the contract, not the fuzz target.
   - **Fuzz-target assertion failure** — the panic comes from the harness
     itself (e.g. an `assert!` in `fuzz/fuzz_targets/<target>.rs` that
     assumes a precondition the fuzzer is free to violate, or a malformed
     input that the target should have rejected gracefully). Fix the harness
     to handle the input without panicking.
4. **Add a regression seed.** Once fixed, copy the reproducer into the
   target's corpus so every future run exercises it:

   ```bash
   cp path/to/crash-<hash> fuzz/corpus/<target>/
   ```

   Commit the seed alongside the fix and reference the issue number in the
   commit message.

## Adding a new target

1. Add a new file in `fuzz/fuzz_targets/`.
2. Register it in `fuzz/Cargo.toml`.
3. Add the target name to the `matrix.fuzz_target` lists in
   `.github/workflows/fuzz.yml` (both the `fuzz` and `fuzz-nightly` jobs).
