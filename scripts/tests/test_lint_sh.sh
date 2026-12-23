#!/usr/bin/env bash
# scripts/tests/test_lint_sh.sh — Tests for scripts/lint.sh
#
# Copies the real lint.sh into a throwaway repo tree and runs it with stub
# linters on PATH, so the exit status can be checked for passing and failing
# checks without needing ruff, cargo or node installed.
#
# Run with: ./scripts/tests/test_lint_sh.sh

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"
LINT_SCRIPT="$ROOT_DIR/lint.sh"

PASS=0
FAIL=0

WORK_DIR="$(mktemp -d)"
cleanup() { rm -rf "$WORK_DIR"; }
trap cleanup EXIT

FIXTURE_REPO="$WORK_DIR/repo"
STUB_BIN="$WORK_DIR/bin"

pass() { echo "  PASS: $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL: $1"; FAIL=$((FAIL + 1)); }

reset_repo() {
  rm -rf "$FIXTURE_REPO" "$STUB_BIN"
  mkdir -p "$FIXTURE_REPO/scripts" "$STUB_BIN"
  cp "$LINT_SCRIPT" "$FIXTURE_REPO/scripts/lint.sh"
  chmod +x "$FIXTURE_REPO/scripts/lint.sh"
}

# write_ruff <check-exit> <format-exit>: a stub ruff that logs each call.
write_ruff() {
  cat > "$STUB_BIN/ruff" <<STUB
#!/usr/bin/env bash
echo "ruff \$*" >> "$WORK_DIR/calls.log"
case "\$1" in
  check)  exit $1 ;;
  format) exit $2 ;;
esac
STUB
  chmod +x "$STUB_BIN/ruff"
}

# run_lint <args...>: run the fixture copy, record its exit status in $STATUS.
run_lint() {
  : > "$WORK_DIR/calls.log"
  PATH="$STUB_BIN:$PATH" "$FIXTURE_REPO/scripts/lint.sh" "$@" \
    > "$WORK_DIR/stdout.log" 2> "$WORK_DIR/stderr.log"
  STATUS=$?
}

echo "test_lint_sh"

# 1. lint.sh enables errexit, nounset and pipefail.
if grep -qE '^set -euo pipefail$' "$LINT_SCRIPT"; then
  pass "lint.sh sets -euo pipefail"
else
  fail "lint.sh does not set -euo pipefail"
fi

# 2. Every linter passes: exit 0.
reset_repo; write_ruff 0 0; run_lint python
[ "$STATUS" -eq 0 ] && pass "passing checks exit 0" || fail "passing checks exited $STATUS"

# 3. A failing check gives a failing exit status.
reset_repo; write_ruff 1 0; run_lint python
[ "$STATUS" -eq 1 ] && pass "failing ruff check exits 1" || fail "failing ruff check exited $STATUS"

# 4. A failing check does not stop the later checks from running.
if grep -q '^ruff format' "$WORK_DIR/calls.log"; then
  pass "ruff format still runs after ruff check fails"
else
  fail "ruff format was skipped after ruff check failed"
fi

# 5. Only the last check failing still fails the run.
reset_repo; write_ruff 0 1; run_lint python
[ "$STATUS" -eq 1 ] && pass "failing ruff format exits 1" || fail "failing ruff format exited $STATUS"

# 6. A failing JS lint fails the run.
reset_repo
mkdir -p "$FIXTURE_REPO/frontend/node_modules"
cat > "$STUB_BIN/npm" <<'STUB'
#!/usr/bin/env bash
exit 1
STUB
chmod +x "$STUB_BIN/npm"
run_lint js
[ "$STATUS" -eq 1 ] && pass "failing eslint exits 1" || fail "failing eslint exited $STATUS"

# 7. Unknown target is a usage error.
reset_repo; run_lint nope
[ "$STATUS" -eq 2 ] && pass "unknown target exits 2" || fail "unknown target exited $STATUS"

echo
echo "Results: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
