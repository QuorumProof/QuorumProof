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

## Nightly crash triage (#2022, #2036, #2037, #2080)

The nightly fuzz job reported crashes in the following targets:

| Issue | Target | Run |
| --- | --- | --- |
| #2022 | `fuzz_batch_operations` | [run](https://github.com/QuorumProof/QuorumProof/actions/runs/45153735575) |
| #2036 | `fuzz_bbs_plus_operations` | [run](https://github.com/QuorumProof/QuorumProof/actions/runs/45388629674) |
| #2037 | `fuzz_verification_functions` | [run](https://github.com/QuorumProof/QuorumProof/actions/runs/45388629674) |
| #2080 | `fuzz_verification_functions` | [run](https://github.com/QuorumProof/QuorumProof/actions/runs/45598357476) |

### Reproducing from the uploaded artifacts

1. Download the `fuzz-crashes-<target>` artifact from the linked Actions run
   and extract it locally.
2. Replay the saved input against the target:

```bash
cd fuzz
cargo +nightly fuzz run <target> path/to/crash-input
```

For example, to reproduce #2022:

```bash
cd fuzz
cargo +nightly fuzz run fuzz_batch_operations path/to/crash-input
```

### Regression seeds

The minimized inputs from these findings have been committed to
`fuzz/corpus/<target>/` as regression seeds, so every subsequent run of the
affected target exercises them automatically. Do not delete these seeds when
cleaning up corpora.

### Closing fuzz-crash issues

Before closing any `fuzz-crash` issue, run the affected target locally (at
minimum the 30-second CI-equivalent run) and confirm it no longer crashes:

```bash
cd fuzz
cargo +nightly fuzz run <target> -- -max_total_time=30
```

Only close the issue once the local run passes with the regression seed in
place.

## Running locally
=======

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

<<<<<<< HEAD
## Triage log

### #2086, #2087, #2088 — `fuzz_bbs_plus_operations`

Nightly crashes in the BBS+ target were caused by malformed inputs reaching
the sign / verify / derive paths without adequate length and structure
validation. The BBS+ operations and their parsing entry points have been
hardened to reject truncated or inconsistent inputs instead of panicking.

### #2090 — `fuzz_batch_operations`

The batch target crash traced back to `PresentationProof::from_bytes`
accepting inputs shorter than the minimum encoded proof size. The
minimum-size guard in `PresentationProof::from_bytes` has been corrected so
undersized buffers return an error rather than indexing out of bounds.

### Follow-up for contributors

When triaging a crash, minimize the reproducer and commit it to
`fuzz/corpus/<target>/` (e.g. `fuzz/corpus/fuzz_bbs_plus_operations/`) so
that every future nightly run exercises the input and guards against
regressions.
=======
## Triaging nightly crashes

Nightly findings are filed automatically (see above) with a link to the
Actions run that produced them. The four targets that have historically
produced nightly crashes are `fuzz_zk_verifier`,
`fuzz_verification_functions`, `fuzz_credential_issuance`, and
`fuzz_bbs_plus_operations`. Triage each one as follows:

1. **Pull the crash artifact.** Open the linked Actions run, download the
   `fuzz-crashes-<target>` artifact, and extract the reproducing input file
   (e.g. `crash-<sha1>`). Alternatively, use the GitHub CLI:

   ```bash
   gh run download <run-id> -n fuzz-crashes-fuzz_zk_verifier -D /tmp/crash
   ```

2. **Reproduce locally.** Feed the saved input to the same target:

   ```bash
   cd fuzz
   cargo +nightly fuzz run fuzz_zk_verifier /tmp/crash/crash-<sha1>
   ```

   Substitute the target name from the issue (`fuzz_zk_verifier`,
   `fuzz_verification_functions`, `fuzz_credential_issuance`, or
   `fuzz_bbs_plus_operations`). Confirm the crash is deterministic before
   proceeding.

3. **Minimize.** Shrink the input to the smallest reproducer:

   ```bash
   cargo +nightly fuzz tmin fuzz_zk_verifier /tmp/crash/crash-<sha1>
   ```

   `tmin` writes the minimized input next to the original (e.g.
   `minimized-from-<sha1>`). Re-run the target against it to confirm it still
   crashes.

4. **Fix the root cause.** Contract code must return a typed `Err(...)` for
   malformed, truncated, or adversarial input — it must never panic, abort, or
   hit an `unwrap`/`expect`/slice-index out of bounds. Fuzz harnesses wrap
   contract calls in `std::panic::catch_unwind` so that a panic surfaces as a
   fuzz failure rather than tearing down the process; a crash therefore means
   either a genuine panic in contract code or a harness that failed to catch
   one. Fix the contract (preferred) or, if the panic is expected and
   unavoidable, ensure the harness catches it and documents why.

5. **Add a regression seed.** Copy the minimized input into the target's
   corpus so every future run exercises it:

   ```bash
   cp /tmp/crash/minimized-from-<sha1> corpus/fuzz_zk_verifier/
   ```

   Commit the seed together with the fix. Keep seeds small and deterministic;
   do not commit multi-megabyte inputs.

6. **Verify.** Re-run the target locally (and let the PR `fuzz` job run) to
   confirm the crash no longer reproduces and the new corpus entry passes.
>>>>>>> origin/main

## Adding a new target

1. Add a new file in `fuzz/fuzz_targets/`.
2. Register it in `fuzz/Cargo.toml`.
3. Add the target name to the `matrix.fuzz_target` lists in
   `.github/workflows/fuzz.yml` (both the `fuzz` and `fuzz-nightly` jobs).
