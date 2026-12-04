#!/usr/bin/env bash
# Release-only smoke for the BYZ-managed package and Codex plugin surfaces.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
SOURCE_CODEX_HOME="${CODEX_HOME:-$HOME/.codex}"
SOURCE_CREATOR="$SOURCE_CODEX_HOME/skills/.system/plugin-creator"
if [ ! -f "$SOURCE_CREATOR/scripts/create_basic_plugin.py" ] &&
   [ -f "$SOURCE_CODEX_HOME/.tmp/plugins/.agents/skills/plugin-creator/scripts/create_basic_plugin.py" ]; then
  SOURCE_CREATOR="$SOURCE_CODEX_HOME/.tmp/plugins/.agents/skills/plugin-creator"
fi
TMP_ROOT=""
PYTHON_BIN=""

blocked() {
  echo "cm release surface smoke: BLOCKED ($1)" >&2
  exit 2
}

fail() {
  echo "cm release surface smoke: FAILED ($1)" >&2
  exit 1
}

cleanup() {
  status=$?
  trap - EXIT HUP INT TERM
  if [ -n "$TMP_ROOT" ] && [ -d "$TMP_ROOT" ]; then
    rm -rf "$TMP_ROOT"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

command -v byz >/dev/null 2>&1 || blocked "byz command not found"
command -v codex >/dev/null 2>&1 || blocked "codex command not found"
[ -f "$SOURCE_CREATOR/scripts/create_basic_plugin.py" ] || blocked "Codex plugin creator not found at $SOURCE_CREATOR"
for candidate in python3 python; do
  if command -v "$candidate" >/dev/null 2>&1 &&
    "$candidate" -c 'import sys; raise SystemExit(sys.version_info < (3, 9))' >/dev/null 2>&1; then
    PYTHON_BIN="$(command -v "$candidate")"
    break
  fi
done
[ -n "$PYTHON_BIN" ] || blocked "Python 3.9+ not found"

# Shared with the CI partition; contributors can run this group without BYZ or installation.
printf '%s\n' '==> Running the Codex-sandbox tests that CI cannot host'
node "$ROOT/scripts/cm-test-suite.mjs" run native

printf '%s\n' '==> Validating the public Pi/BYZ package manifest'
"$PYTHON_BIN" "$ROOT/scripts/validate-public-repo.py"

printf '%s\n' '==> Checking the local workflow root through BYZ'
BYZ_CM_WORKFLOW_ROOT="$ROOT" byz workflow check cm

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/cm-release-smoke.XXXXXX")"
TEMP_HOME="$TMP_ROOT/home"
TEMP_CODEX_HOME="$TEMP_HOME/.codex"
mkdir -p "$TEMP_CODEX_HOME/skills/.system"
cp -R "$SOURCE_CREATOR" "$TEMP_CODEX_HOME/skills/.system/plugin-creator"

printf '%s\n' '==> Installing the Codex plugin in a disposable home'
HOME="$TEMP_HOME" CODEX_HOME="$TEMP_CODEX_HOME" \
  CM_MATT_SKILLS_INSTALL=off "$ROOT/install-codex.sh" --yes

PLUGIN_LIST="$(HOME="$TEMP_HOME" CODEX_HOME="$TEMP_CODEX_HOME" codex plugin list)"
printf '%s\n' "$PLUGIN_LIST"
# grep -c reads all input; grep -q could close the pipe early and fail under pipefail.
plugin_enabled="$(printf '%s\n' "$PLUGIN_LIST" | grep -Ec '^cm-workflow@personal[[:space:]]+installed, enabled' || true)"
[ "$plugin_enabled" -gt 0 ] ||
  fail "Codex did not report cm-workflow@personal as installed and enabled"

HOME="$TEMP_HOME" CODEX_HOME="$TEMP_CODEX_HOME" \
  "$TEMP_HOME/plugins/cm-workflow/scripts/cm-check-runtime.sh" \
  --project "$TEMP_HOME/plugins/cm-workflow"

[ -f "$TEMP_HOME/plugins/cm-workflow/CHANGELOG.md" ] || fail "installed changelog missing"
cmp -s "$ROOT/CHANGELOG.md" "$TEMP_HOME/plugins/cm-workflow/CHANGELOG.md" || fail "installed changelog differs from source"

VERSION="$(tr -d '[:space:]' < "$ROOT/VERSION")"
echo "cm release surface smoke: PASSED (v${VERSION})"
