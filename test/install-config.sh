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

# 1b. pristine profile with a trailing comment
FILE0="$TMP/commented.yml"
printf '[]  # profile default\n' >"$FILE0"
node "$PATCHER" "$FILE0" install "$ENTRY" >/dev/null
expect "install into [] with a comment replaces it" grep -q 'id: mcp-codex-hands' "$FILE0"
expect "no stray [] with comment left" bash -c "! grep -q '^\[\]' '$FILE0'"

# 1c. uninstall on a missing file is a no-op, not a new file
FILE00="$TMP/never.yml"
set +e
node "$PATCHER" "$FILE00" uninstall >/dev/null
status=$?
set -e
expect "uninstall of a missing file exits 10" test "$status" = 10
expect "uninstall of a missing file creates nothing" test ! -e "$FILE00"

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
expect "print-key emits a public key" bash -c "HOME='$TMP_HOME' '$REPO/install/linux.sh' --print-key --dsh-home '$PROFILE_HOME' >'$TMP/key.out' 2>/dev/null && grep -q 'ssh-ed25519' '$TMP/key.out'"
expect "print-key output is not echoed to the log" bash -c "grep -q 'ssh-ed25519' '$TMP/key.out' && ! grep -q 'ssh-ed25519' '$TMP/install.log' 2>/dev/null"
expect "dry-run quotes a remote path for cmd.exe" bash -c "HOME='$TMP_HOME' '$REPO/install/linux.sh' --host 192.0.2.10 --user test --remote-cmd 'C:\\Program Files\\codex-hands\\codex-hands.cmd' --dsh-home '$PROFILE_HOME' --no-check --no-verify --dry-run | grep -q '\"C:\\\\Program Files\\\\codex-hands\\\\codex-hands.cmd\"'"
expect "dry-run rejects a path cmd.exe would expand" bash -c "! HOME='$TMP_HOME' '$REPO/install/linux.sh' --host 192.0.2.10 --user test --remote-cmd 'C:\\%TEMP%\\x.cmd' --dsh-home '$PROFILE_HOME' --no-check --no-verify --dry-run 2>/dev/null"
expect "installer rejects a traversing profile" bash -c "! '$REPO/install/linux.sh' --host 192.0.2.10 --user test --profile ../../outside --dsh-home '$PROFILE_HOME' --no-check --no-verify 2>/dev/null"

# A symlinked profile must keep the link and the real file mode.
LINK_HOME="$TMP/symlink-home"
mkdir -p "$LINK_HOME/profiles/web"
REAL="$LINK_HOME/real.yml"
printf "[]\n" >"$REAL"
chmod 600 "$REAL"
ln -sfn "$REAL" "$LINK_HOME/profiles/web/cordis.patch.yml"
if [[ -L "$LINK_HOME/profiles/web/cordis.patch.yml" ]]; then
  node "$PATCHER" "$LINK_HOME/profiles/web/cordis.patch.yml" install "$ENTRY" >/dev/null
  expect "install through a symlink keeps the link" test -L "$LINK_HOME/profiles/web/cordis.patch.yml"
  expect "install through a symlink patches the target" grep -q "id: mcp-codex-hands" "$REAL"
  mode_of() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }
  expect "install through a symlink keeps the mode" test "$(mode_of "$REAL")" = 600
else
  # Windows without developer mode has no symlinks: ln -s copies the file.
  echo "skip symlink checks: this platform cannot create symbolic links"
fi

# A malformed block (two BEGIN, one END) must be refused, not silently truncated.
DUP="$TMP/duplicate.yml"
printf -- "-- id: one\n# >>> dsh-codex-hands:managed >>>\n- id: two\n# <<< dsh-codex-hands:managed <<<\n- id: three\n# >>> dsh-codex-hands:managed >>>\n- id: four\n" >"$DUP"
expect "a malformed managed block exits 2" bash -c "node '$PATCHER' '$DUP' install '$ENTRY' >/dev/null 2>&1; test \$? -eq 2"
expect "a malformed managed block is left untouched" grep -q "id: four" "$DUP"

expect "usage errors exit 2" bash -c "'$REPO/install/linux.sh' --bogus >/dev/null 2>&1; test \$? -eq 2"
expect "an out-of-range port exits 2" bash -c "'$REPO/install/linux.sh' --host 192.0.2.10 --user test --port 99999 --dsh-home '$PROFILE_HOME' --dry-run >/dev/null 2>&1; test \$? -eq 2"
expect "no backup files are left in the profile" bash -c "! ls '$LINK_HOME/profiles/web'/*.bak.* >/dev/null 2>&1"

# A pristine profile with comments after [] must not keep the empty flow root.
COMMENTS="$TMP/comments.yml"
printf '[]\n# profile default\n# managed by hand\n' >"$COMMENTS"
node "$PATCHER" "$COMMENTS" install "$ENTRY" >/dev/null
expect "[] with two comment lines is replaced" bash -c "! grep -q '^\[\]' '$COMMENTS'"
expect "[] with comments gets the managed block" grep -q "dsh-codex-hands:managed" "$COMMENTS"

expect "uninstall without a managed block is a no-op" bash -c "HOME='$TMP_HOME' '$REPO/install/linux.sh' --uninstall --dsh-home '$PROFILE_HOME' >/dev/null"

exit "$fail"
