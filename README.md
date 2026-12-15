# dsh-codex-hands

[![ci](https://github.com/kyrofs/dsh-codex-hands/actions/workflows/ci.yml/badge.svg)](https://github.com/kyrofs/dsh-codex-hands/actions/workflows/ci.yml)

**Let `dsh` on Linux drive the Codex CLI on a Windows machine, over SSH.**
The bridge registers four MCP tools in dsh, so an agent session can run Codex
tasks inside Windows repositories, continue the same Codex thread, and kill a
stuck run — without WSL, shared folders or a second agent UI.

```
┌──────────────── Linux ────────────────┐        ┌──────────── Windows ────────────┐
│ dsh (web / headless)                  │  ssh   │ sshd                            │
│  └─ mcp-client: codex-hands ──────────┼───────▶│  codex-hands.cmd                │
│                                       │ stdio  │   └─ node server.mjs            │
│                                       │◀───────┼────── codex exec --json         │
└───────────────────────────────────────┘        └─────────────────────────────────┘
```

## Why this exists

Agents are most useful when they run where the work already is, but the work is
rarely on one OS:

- Your shell, repositories, containers and `dsh` sessions live on Linux.
- Your desktop, GUI apps, proprietary Windows-only toolchains (MSVC, .NET,
  Office automation, hardware vendor utilities) live on Windows.

Copying the repo to a second machine and running a second agent there produces
two divergent histories and no shared context. WSL solves part of it but still
cannot reach GUI-only or driver-bound Windows tooling, and it needs
virtualization enabled.

This repo keeps both agents native and connects them at the only seam both
already speak: **MCP**. dsh stays the orchestrator; Codex becomes remote hands
that operate in real Windows paths with the real Windows environment.

Typical uses:

- "Build and run the tests in `C:\work\app`, then show me the failing assertion."
- "Regenerate the Office documents with the Windows-only add-in."
- "Check out this branch on the Windows box, reproduce the bug, report back."
- Long Codex refactors driven from a dsh session that keeps its own memory.

The shared boundary stays `git`: the bridge ships prompts and answers, not
working trees. Nothing is synced behind your back.

## Which half do I need?

| You want | Repo |
|---|---|
| dsh on Linux orchestrates Codex on Windows | **this repo** (`dsh-codex-hands`) |
| Codex on Windows orchestrates dsh on Linux | [`codex-dsh-hands`](https://github.com/kyrofs/codex-dsh-hands) |

Both halves are independent: install one, the other, or both.

## How it works

MCP servers are processes that speak JSON-RPC 2.0 over stdin/stdout. An `ssh`
session provides exactly that pipe for a remote process, so the client never
learns the server is not local.

1. dsh spawns `ssh -i <key> <user>@<host> C:\...\codex-hands.cmd`.
2. The wrapper starts `node server.mjs`; MCP traffic flows over the SSH channel.
3. On `codex_task` the server runs `codex exec --json --skip-git-repo-check -C <cwd>
   --output-last-message <tmp> --sandbox <mode> -` and writes the prompt to stdin.
4. Codex JSONL is parsed into state: `thread.started` → `thread_id`,
   `item.completed` / `agent_message` → answer, `command_execution` → last command,
   `turn.failed` → error.
5. The call returns after `wait_sec` (25 s by default) with either a final answer
   or `state: "running"` plus a `job_id` for `codex_job`.

The prompt goes over stdin (the CLI's `-` positional), never through argv. On
Windows the npm shim is `codex.cmd`, which Node can only start through a shell;
keeping user text out of the command line removes the whole class of quoting and
`cmd.exe` metacharacter bugs.

## Requirements

Linux (orchestrator):

- `dsh` 0.2.x on `PATH`, `DSH_HOME` set, at least one profile (`web` or `headless`).
- `ssh`, `bash`, `node` ≥ 20 (the installer runs `patch-config.mjs` with node; the bridge itself runs on Windows).

Windows (hands):

- Windows 10/11 with OpenSSH Server (the installer enables the capability).
- Node.js ≥ 20 on `PATH`.
- Codex CLI installed and logged in: `codex --version`, `codex login`.
- Administrator PowerShell for the install step.

## Install

Three steps: Linux makes a key, Windows authorises it and installs the server,
Linux registers the MCP entry.

```bash
# 1. Linux: create the key and print the public half
./install/linux.sh --host 192.168.1.50 --user dev --print-key
```

```powershell
# 2. Windows, elevated PowerShell: enable sshd, authorise the key,
#    copy the server to %LOCALAPPDATA%\codex-hands and run its selftest
.\install\windows.ps1 -LinuxPubKey 'ssh-ed25519 AAAA... dsh-codex-hands@linux'
```

The script prints a `--remote-cmd` line. Pass it back on Linux:

```bash
# 3. Linux: write the MCP entry into the dsh profile and verify the SSH hop
./install/linux.sh --host 192.168.1.50 --user dev \
  --remote-cmd 'C:\Users\dev\AppData\Local\codex-hands\codex-hands.cmd' --check
```

Restart dsh (or `/reload`). The tools appear as `mcp__codex-hands__codex_probe`,
`mcp__codex-hands__codex_task`, `mcp__codex-hands__codex_job`,
`mcp__codex-hands__codex_cancel`.

Useful flags:

- `--profile headless` — if there is no `web` profile.
- `--port 2222` — non-default SSH port; `-Port 2222` on Windows writes `Port` into `sshd_config`, restarts sshd and opens the firewall for it.
- `--key <path>` — reuse an existing key (default `~/.ssh/id_ed25519_codex-hands`).
- `--dsh-home <path>` — profile root when `DSH_HOME` is not exported.
- `--no-check`, `--no-verify` — skip the SSH probe / `dsh --dump-config` gate.
- `--dry-run`, `--uninstall` — preview, or remove the managed block.

The MCP entry is written as a `- insert:` block in `profiles/<profile>/cordis.patch.yml`
with `toolCallTimeoutMs: 3600000`. A bare `- id: ...` entry is rejected by dsh
(`entry "..." not found`), so the wrapper group matters. The installer keeps a
pid-suffixed backup (`cordis.patch.yml.codex-hands-backup.<pid>`) and restores it
if `dsh --dump-config` fails.

## Tools

| Tool | What it does |
|---|---|
| `codex_probe` | Codex version, Node version, platform, bridge pid, default workspace, the model and reasoning effort actually in force (`config.toml`), probe latency |
| `codex_task` | Run `codex exec`; returns `answer`, `thread_id`, `job_id`, `state` |
| `codex_job` | Poll a long run by `job_id`; same payload shape |
| `codex_cancel` | Kill the whole process tree of a run |

`codex_task` arguments:

| Argument | Meaning |
|---|---|
| `prompt` (required) | Task text; sent over stdin |
| `cwd` | Absolute Windows path, e.g. `C:\work\repo`; defaults to `CODEX_HANDS_WORKSPACE` |
| `sandbox` | `read-only`, `workspace-write` (default) or `danger-full-access` |
| `bypass` | Adds `--dangerously-bypass-approvals-and-sandbox`; sandbox becomes a no-op |
| `resume_thread` | `thread_id` from a previous call, continues the same Codex thread |
| `model` | Passes `--model <name>` for this run only; omit to use `config.toml` |
| `reasoning_effort` | Passes `-c model_reasoning_effort=<level>` for this run only (`minimal`, `low`, `medium`, `high`, `xhigh`) |
| `wait_sec` | Blocking window, 0–600, default 25 |
| `timeout_sec` | Hard kill, 10–21600, default 3600 |

### Choosing the model

`codex_probe` reports `default_model` and `default_reasoning_effort`, read from
`%USERPROFILE%\.codex\config.toml` (or `CODEX_HOME`), so the caller knows what a
run will use before starting it. `model` and `reasoning_effort` override both for
one call only — the user config is never edited. Model names are validated by the
Codex account, not by the bridge; an unknown name comes back as a normal failed
turn.

## Job model

One MCP call cannot wait for a twenty-minute refactor: client timeouts fire
first. So the server owns the state instead:

- up to 4 concurrent jobs (`BRIDGE_MAX_JOBS`), further starts are rejected with a
  clear message rather than queued silently;
- default hard timeout 1 hour, cancelled jobs keep `cancel_reason` (`timeout`,
  `cancelled by caller`, `stdin closed`, `bridge received SIGTERM`, or a
  caller-supplied `reason` from `notifications/cancelled`);
- `codex_cancel` kills the process group on POSIX and runs
  `taskkill /PID <pid> /T /F` on Windows, so no orphan `codex` processes remain;
  `cancelled: true` means a running job was stopped, and cancelling a finished
  job returns `cancelled: false` with its final state untouched;
- `wait_sec`/`timeout_sec` outside their documented range is a tool error, not a
  silent fallback; the job finishes on process exit even if a grandchild keeps
  the pipes open; arguments are quoted for cmd.exe with no `shell: true`;
- stdout/stderr tails keep the last 2 MB inside the job; the job payload carries the last 4 KB of stderr. Answers are capped at 200k characters.

## Sandbox and approvals

Default is Codex's `workspace-write`: writes are limited to the task `cwd`,
network is off. `bypass: true` removes both the sandbox and the approval gate —
use it for unattended runs on a disposable machine, not as a default.

Since Codex runs non-interactively under `codex exec`, an approval request has
nobody to answer it. Prefer sandbox levels that do not prompt, or run the hands
box in a VM/snapshot you can throw away.

## Verify without dsh

```bash
node bridge/server.mjs --selftest        # JSON: ok, codex_version, platform, cwd
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}' \
  | node bridge/server.mjs               # raw MCP handshake
```

On the Linux side, `./install/linux.sh ... --check` runs the remote wrapper with
`--selftest` over SSH and prints the JSON it gets back.

## Troubleshooting

- `dsh --dump-config` does not list `mcp-codex-hands` — wrong profile; try
  `--profile headless` if there is no `web` profile.
- `Permission denied (publickey)` — the key is not in the right file. When sshd
  runs for an administrator account it reads
  `%ProgramData%\ssh\administrators_authorized_keys`, not the user's file; the
  the installer writes that file and must run elevated.
- `spawn codex ENOENT` in a non-interactive session — the wrapper calls
  `node.exe` by absolute path, while `codex` is resolved from the process `PATH`.
  Check `where codex` in a normal console and keep it on the system `PATH`.
- MCP client timeout — `toolCallTimeoutMs: 3600000` is already written; restart
  dsh after any profile edit, the config is read at startup.
- `codex exec` exits 0 with an error — the bridge still reports `state: "failed"`
  and the text as `answer`, because Codex surfaces some failures inside JSONL.

## Security model

- Authentication is the SSH key only; there is no extra port, daemon or token.
- The bridge runs as the SSH user and can do anything that user can do —
  scope the key to a dedicated account if the Windows box is shared.
- MCP traffic is not additionally encrypted: it travels inside the SSH channel.
- The bridge does not copy files or mount directories; only prompts and answers
  cross the wire.
- This is a LAN tool. Keep sshd off the public internet; for remote work put
  WireGuard, Tailscale or an SSH jump host in front of it, and do not route the
  hop through a third-party relay that terminates SSH.

A request line longer than 4 MiB is answered with -32600; only that line is
dropped and the next request is parsed. A client that needs to send a bigger
prompt must split it into several calls.

## Layout

```
bridge/core.mjs        MCP stdio server + job runner (shared shape with the other half)
bridge/server.mjs      Codex-specific: argv, JSONL parsing, selftest
install/linux.sh       key, managed patch block, verification, uninstall
install/patch-config.mjs  managed-block editor for cordis.patch.yml
install/windows.ps1    sshd, authorized_keys, server copy, wrapper, selftest
test/mcp.mjs           MCP client over stdio against a fake codex
test/install-config.sh idempotent patch editing against a temp DSH_HOME
test/lifecycle.mjs     signals, EOF, detached-child cancellation, failing notifications
.github/workflows/ci.yml  Linux + macOS + Windows, Node 20 and 22
test/fixtures/codex    fake CLI speaking `codex exec --json`
```

## Uninstall

```bash
./install/linux.sh --uninstall
```

On Windows remove `%LOCALAPPDATA%\codex-hands`, the wrapper, and the public key
from `authorized_keys`; stop `sshd` if you enabled it only for this bridge.

## Tests

```bash
node test/mcp.mjs                                       # 56 checks: handshake, task, resume, cancel (incl. during wait), retention, argv injection, bounds, annotations, cwd guard, turn failure, quoting
bash test/install-config.sh                              # 35 checks: idempotent patch editing, guards, dry-run, uninstall
node test/lifecycle.mjs                                  # 11 checks: null line, EOF keeps an answer, EOF budget, EOF cancels a detached job, SIGTERM stops the bridge and its child, a failing notification survives
```

The fixture `DSH_HOME` is created by the test; it does not touch your real profile.

## License

MIT — see [LICENSE](LICENSE).

## Status

Linux side is covered by tests and was exercised against dsh 0.2.2-rc.1 with the
real CLI. CI runs the protocol and config tests on Linux, macOS and Windows with Node
20 and 22. The PowerShell installers are reviewed but have never been executed
on a Windows host — the first run there may need small adjustments.

MCP contract: every tool declares JSON Schema output and hints, `codex_task`
accepts `notifications/cancelled`, and finished jobs are pruned after 20 entries
(`BRIDGE_MAX_FINISHED`). `mcplint -- node bridge/server.mjs` reports grade A.
