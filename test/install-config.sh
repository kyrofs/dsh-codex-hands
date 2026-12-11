#!/usr/bin/env bash
# Config-layer test: managed block insertion, idempotency, unwrapping, and a
# real dsh parse of the produced patch file (skipped when dsh is absent).

set -Eeuo pipefail
IFS=$'\n\t'

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(dirname -- "$HERE")"
PATCHER="$REPO/install/patch-config.mjs"
DSH_BIN="${DSH_BIN:-dsh}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fail=0
ok() { printf 'ok   %s\n' "$1"; }
no() { printf 'FAIL %s\n' "$1"; fail=1; }

expect() { # expect <description> <command...>
  local description="$1"
  shift
  if "$@"; then ok "$description"; else no "$description"; fi
}

ENTRY="$TMP/entry.yml"
cat >"$ENTRY" <<'YAML'
- insert:
    - id: mcp-codex-hands
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: codex-hands
        transport: stdio
        command: ssh
        args: [ '-i', '/home/x/.ssh/id_ed25519_codex-hands', 'user@host', 'C:/Users/user/AppData/Local/codex-hands/codex-hands.cmd' ]
        toolCallTimeoutMs: 3600000
YAML

count_blocks() { grep -c 'dsh-codex-hands:managed >>>' "$1" || true; }

# 1. pristine profile: `[]` must be replaced, not appended to
FILE="$TMP/empty.yml"
printf '[]\n' >"$FILE"
node "$PATCHER" "$FILE" install "$ENTRY" >/dev/null
expect "install into [] replaces the empty array" grep -q 'id: mcp-codex-hands' "$FILE"
expect "no stray [] left" bash -c "! grep -qx '\[\]' '$FILE'"
expect "one managed block" test "$(count_blocks "$FILE")" = 1

# 2. idempotency
set +e
node "$PATCHER" "$FILE" install "$ENTRY" >/dev/null
status=$?
set -e
expect "second install is a no-op (exit 10)" test "$status" = 10
expect "still one managed block" test "$(count_blocks "$FILE")" = 1

# 3. existing entries survive
FILE2="$TMP/existing.yml"
printf -- '- id: keep-me\n  disabled: false\n' >"$FILE2"
node "$PATCHER" "$FILE2" install "$ENTRY" >/dev/null
expect "existing entry preserved" grep -q 'id: keep-me' "$FILE2"
expect "block appended after entry" bash -c "grep -n 'keep-me' '$FILE2' | head -1 | cut -d: -f1 | xargs -I{} test {} -lt \$(grep -n 'managed >>>' '$FILE2' | cut -d: -f1)"

# 4. uninstall leaves a valid empty array
node "$PATCHER" "$FILE2" uninstall >/dev/null
expect "uninstall removes the block" bash -c "! grep -q 'mcp-codex-hands' '$FILE2'"
expect "keep-me still there after uninstall" grep -q 'id: keep-me' "$FILE2"

# 5. dsh parses the produced file
if command -v "$DSH_BIN" >/dev/null && [[ -n "${DSH_HOME:-}" && -d "${DSH_HOME}/profiles/web" ]]; then
  out="$("$DSH_BIN" --profile web --patch "$FILE" --dump-config 2>&1)" || true
  printf '%s\n' "$out" >"$TMP/dump.txt"
  expect "dsh composes the generated patch" grep -q 'id: mcp-codex-hands' "$TMP/dump.txt"
  expect "no patch error for mcp-codex-hands" bash -c "! grep -q 'entry \"mcp-codex-hands\" not found' '$TMP/dump.txt'"
else
  printf 'skip dsh parse (dsh or DSH_HOME/profiles/web unavailable)\n'
fi

# 6. installer-level behaviour (dry-run, guards, key handling)
TMP_HOME="$TMP/home"
PROFILE_HOME="$TMP/dshhome"
mkdir -p "$TMP_HOME" "$PROFILE_HOME/profiles/web"
printf '[]\n' >"$PROFILE_HOME/profiles/web/cordis.patch.yml"

expect "installer requires a dsh home" bash -c "! DSH_HOME= '$REPO/install/linux.sh' --host 192.0.2.10 --user test --no-check --no-verify 2>/dev/null"
expect "installer rejects a missing profile" bash -c "! '$REPO/install/linux.sh' --host 192.0.2.10 --user test --dsh-home '$TMP/no-such' --no-check --no-verify 2>/dev/null"
expect "installer rejects an unknown flag" bash -c "! '$REPO/install/linux.sh' --bogus 2>/dev/null"
expect "dry-run leaves the profile untouched" bash -c "HOME='$TMP_HOME' '$REPO/install/linux.sh' --host 192.0.2.10 --user test --dsh-home '$PROFILE_HOME' --no-check --no-verify --dry-run >/dev/null && ! grep -q mcp-codex-hands '$PROFILE_HOME/profiles/web/cordis.patch.yml'"
expect "print-key emits a public key" bash -c "HOME='$TMP_HOME' '$REPO/install/linux.sh' --print-key --dsh-home '$PROFILE_HOME' | grep -q 'ssh-ed25519'"
expect "uninstall without a managed block is a no-op" bash -c "HOME='$TMP_HOME' '$REPO/install/linux.sh' --uninstall --dsh-home '$PROFILE_HOME' >/dev/null"

exit "$fail"
