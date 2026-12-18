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

## Triaging nightly fuzz crashes

When a nightly run files a `fuzz-crash` issue (e.g. #2099 `fuzz_batch_operations`,
#2100 `fuzz_verification_functions`, #2101 `fuzz_bbs_plus_operations`,
#2102 `fuzz_credential_issuance`), triage it as follows:

1. **Download the crash artifact.** Open the Actions run linked in the issue and
   download the `fuzz-crashes-<target>` artifact. Unzip it to obtain the
   reproducing input file (libFuzzer names it `crash-<hash>`).
2. **Reproduce locally.** Run the target against the saved input:
   ```bash
   cd fuzz
   cargo +nightly fuzz run <target> <path/to/crash-input>
   ```
   Confirm the crash is deterministic before investigating further.
3. **Fix the root cause.** If the failure is a contract-level rejection (an
   `Err`/panic that is expected for malformed input), the fuzz target must wrap
   the call in `catch_unwind` so the rejection is handled as a normal result and
   is not reported as a crash. Genuine panics, aborts, or sanitiser violations
   indicate a bug in the library and must be fixed there.
4. **Commit the reproducer as a regression seed.** Copy the crash input into
   `fuzz/corpus/<target>/` (with a descriptive name) and commit it so every
   future run exercises the case.
5. **Re-run and verify.** Re-run the target locally (and optionally with
   `-runs=0` to replay the corpus) and run the relevant contract tests, e.g.
   ```bash
   cargo test -p quorum-proof
   ```
   Only close the issue once the target no longer crashes and the tests pass.

## Adding a new target

1. Add a new file in `fuzz/fuzz_targets/`.
2. Register it in `fuzz/Cargo.toml`.
3. Add the target name to the `matrix.fuzz_target` lists in
   `.github/workflows/fuzz.yml` (both the `fuzz` and `fuzz-nightly` jobs).
