#!/usr/bin/env bash
# dsh-codex-hands — Linux side installer.
#
# Generates an ssh key, writes a managed MCP entry into a dsh profile and
# verifies that dsh can compose the config. The Windows side is set up by
# install/windows.ps1, which prints the command this script needs.
#
#   ./install/linux.sh --host 192.168.1.50 --user kyro
#   ./install/linux.sh --host win.local --user kyro --profile headless --check
#   ./install/linux.sh --uninstall
#
# Exit codes: 0 ok, 1 failure, 2 usage.

set -Eeuo pipefail
IFS=$'\n\t'

BEGIN_MARK="# >>> dsh-codex-hands:managed >>>"
END_MARK="# <<< dsh-codex-hands:managed <<<"

HOST=""
USER_NAME="${USER:-}"
PORT=22
PROFILE="web"
KEY_PATH="${HOME}/.ssh/id_ed25519_codex-hands"
REMOTE_CMD=""
DSH_HOME_DIR="${DSH_HOME:-}"
DSH_BIN="${DSH_BIN:-dsh}"
MODE="install"
DO_CHECK=1
DO_VERIFY=1
DRY_RUN=0
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(dirname -- "$SCRIPT_DIR")"

usage() {
  sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
  printf '\nOptions:\n'
  printf '  --host HOST        Windows host or IP (required)\n'
  printf '  --user USER        Windows user (default: %s)\n' "${USER:-<none>}"
  printf '  --port N           ssh port (default 22)\n'
  printf '  --profile NAME     dsh profile to patch (default web)\n'
  printf '  --key PATH         private key (default ~/.ssh/id_ed25519_codex-hands)\n'
  printf '  --remote-cmd PATH  server command on Windows\n'
  printf '                     (default C:\\Users\\USER\\AppData\\Local\\codex-hands\\codex-hands.cmd)\n'
  printf '  --dsh-home PATH    dsh home (default $DSH_HOME)\n'
  printf '  --print-key        print the public key and exit\n'
  printf "  --no-check         skip the ssh reachability check\n"
  printf "  --no-verify        skip the dsh --dump-config verification (tests/CI)\n"
  printf '  --uninstall        remove the managed block from the profile\n'
  printf '  --dry-run          print actions, change nothing\n'
}

die() { printf 'error: %s\n' "$*" >&2; exit 1; }

while (($#)); do
  case "$1" in
    --host) HOST="${2:?--host needs a value}"; shift 2 ;;
    --user) USER_NAME="${2:?--user needs a value}"; shift 2 ;;
    --port) PORT="${2:?--port needs a value}"; shift 2 ;;
    --profile) PROFILE="${2:?--profile needs a value}"; shift 2 ;;
    --key) KEY_PATH="${2:?--key needs a value}"; shift 2 ;;
    --remote-cmd) REMOTE_CMD="${2:?--remote-cmd needs a value}"; shift 2 ;;
    --dsh-home) DSH_HOME_DIR="${2:?--dsh-home needs a value}"; shift 2 ;;
    --print-key) MODE="print-key"; shift ;;
    --no-check) DO_CHECK=0; shift ;;
    --no-verify) DO_VERIFY=0; shift ;;
    --uninstall) MODE="uninstall"; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
done

[[ -n "$DSH_HOME_DIR" ]] || die "DSH_HOME is not set; export it or pass --dsh-home"
[[ -d "$DSH_HOME_DIR/profiles/$PROFILE" ]] || die "no dsh profile '$PROFILE' in $DSH_HOME_DIR/profiles"
PATCH_FILE="$DSH_HOME_DIR/profiles/$PROFILE/cordis.patch.yml"
REMOTE_CMD="${REMOTE_CMD:-C:\\Users\\${USER_NAME:-user}\\AppData\\Local\\codex-hands\\codex-hands.cmd}"

ensure_key() {
  if [[ -f "$KEY_PATH" ]]; then
    return 0
  fi
  [[ "$DRY_RUN" -eq 1 ]] && { printf 'would create key %s\n' "$KEY_PATH"; return 0; }
  mkdir -p "$(dirname -- "$KEY_PATH")"
  chmod 700 "$(dirname -- "$KEY_PATH")"
  ssh-keygen -q -t ed25519 -N '' -C "dsh-codex-hands@$(hostname -s 2>/dev/null || echo linux)" -f "$KEY_PATH"
  printf 'created key: %s\n' "$KEY_PATH"
}

show_key() {
  if [[ ! -f "$KEY_PATH.pub" ]]; then
    [[ "$DRY_RUN" -eq 1 ]] && { printf "\n(dry-run: %s.pub not created yet)\n" "$KEY_PATH"; return 0; }
    die "no public key at $KEY_PATH.pub"
  fi
  printf '\nPublic key (paste into install/windows.ps1 as -LinuxPubKey):\n\n'
  cat "$KEY_PATH.pub"
  printf '\n'
}

if [[ "$MODE" == "print-key" ]]; then
  ensure_key
  show_key
  exit 0
fi

if [[ "$MODE" == "uninstall" ]]; then
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf 'would remove managed block from %s\n' "$PATCH_FILE"
    exit 0
  fi
  node "$SCRIPT_DIR/patch-config.mjs" "$PATCH_FILE" uninstall || [[ $? -eq 10 ]] || die "patch failed"
  printf 'removed. Restart dsh (or /reload) to drop the tools.\n'
  exit 0
fi

[[ -n "$HOST" ]] || die "--host is required (or use --uninstall)"
[[ -n "$USER_NAME" ]] || die "--user is required"
[[ "$PORT" =~ ^[0-9]+$ ]] || die "--port must be a number"

SQ() { local value="$1"; printf "'%s'" "${value//\'/\'\'}"; }

build_yaml() {
  local target="$1"
  cat >"$target" <<YAML
- insert:
    - id: mcp-codex-hands
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: codex-hands
        transport: stdio
        command: ssh
        args:
          - $(SQ "-i")
          - $(SQ "$KEY_PATH")
          - $(SQ "-o")
          - BatchMode=yes
          - $(SQ "-o")
          - StrictHostKeyChecking=accept-new
          - $(SQ "-o")
          - ConnectTimeout=10
          - $(SQ "-o")
          - ServerAliveInterval=30
          - $(SQ "-p")
          - $(SQ "$PORT")
          - $(SQ "${USER_NAME}@${HOST}")
          - $(SQ "$REMOTE_CMD")
        toolCallTimeoutMs: 3600000
YAML
}

ensure_key
show_key

TMP_YAML="$(mktemp)"
BACKUP=""
cleanup() { rm -f "$TMP_YAML"; }
trap cleanup EXIT

build_yaml "$TMP_YAML"
if [[ "$DRY_RUN" -eq 1 ]]; then
  printf 'would write into %s:\n\n' "$PATCH_FILE"
  cat "$TMP_YAML"
  exit 0
fi
if [[ -f "$PATCH_FILE" ]]; then
  BACKUP="$PATCH_FILE.codex-hands-backup.$$"
  cp "$PATCH_FILE" "$BACKUP"
fi

node "$SCRIPT_DIR/patch-config.mjs" "$PATCH_FILE" install "$TMP_YAML" || [[ $? -eq 10 ]] || die "patch failed"

verify_config() {
  local out
  if ! out="$(DSH_HOME="$DSH_HOME_DIR" timeout 180 "$DSH_BIN" --profile "$PROFILE" --dump-config 2>&1)"; then
    printf '%s\n' "$out" >&2
    return 1
  fi
  grep -q 'id: mcp-codex-hands' <<<"$out"
}

if [[ "$DO_VERIFY" -eq 1 ]] && ! verify_config; then
  if [[ -n "$BACKUP" && -f "$BACKUP" ]]; then
    mv "$BACKUP" "$PATCH_FILE"
    printf 'verification failed; profile restored from %s\n' "$BACKUP" >&2
  fi
  die "dsh --dump-config does not show mcp-codex-hands"
fi
if [[ -n "$BACKUP" && -f "$BACKUP" ]]; then rm -f "$BACKUP"; fi

if [[ "$DO_CHECK" -eq 1 ]]; then
  printf '\nChecking ssh to %s@%s:%s ...\n' "$USER_NAME" "$HOST" "$PORT"
  set +e
  out="$(ssh -i "$KEY_PATH" -p "$PORT" -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 \
    "${USER_NAME}@${HOST}" "$REMOTE_CMD" --selftest 2>&1)"
  status=$?
  set -e
  printf '%s\n' "$out"
  [[ $status -eq 0 ]] || die "remote selftest failed (exit $status). Finish install/windows.ps1 on the Windows box and check the key in authorized_keys."
fi

printf '\nDone. dsh profile %s now has server "codex-hands".\n' "$PROFILE"
printf 'Restart dsh (or /reload) and check that tools mcp__codex-hands__codex_probe appear.\n'
printf 'Remove with: %s --uninstall --dsh-home %s\n' "$0" "$DSH_HOME_DIR"
