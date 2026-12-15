# Changelog

## 0.1.12 — 2026-12-15

- Installer exit codes match its contract: missing or invalid `--user`, a remote path cmd.exe cannot
  carry, and a successful install all exit cleanly (no unbound `$PREFIX`/`$BIN_DIR` in the uninstall
  hint), and `--check` is accepted as documented.
- A failed verification removes a profile file that the install created when none existed before.
- CRLF managed blocks are accepted: the marker predicate strips a trailing `\r` before comparing
  against the indentation.
- A stdout line above 4 MiB is dropped whole instead of being sliced into a fake non-JSON tail.
- Only the first concurrent cancel on a job reports `cancelled: true`.
- `codex_probe` output schema declares `profile`, with a test; the dead per-user branch is gone from
  `install/windows.ps1`; README states the actual test count.

## 0.1.11 — 2026-12-15

- An indented managed marker is refused as corruption instead of being half-counted: counting and
  stripping use the same predicate, so a first run cannot silently cut the user's tail.
- A failed verification restores the profile through the symlink target, so the link survives and
  the real file is clean; the backup is removed when patch-config refuses.
- `--user` is required (the default `$USER` was a Linux name on a Windows host); a cancel that
  failed no longer leaves `cancel_reason` on a completed run.
- `model`, `reasoning_effort` and `resume_thread` are validated before they reach argv;
  `--check` names the ssh config variables; the installer has no dead per-user branch.

## 0.1.10 — 2026-12-15

- A closed stderr no longer kills the bridge: `log()` swallows the write error and `process.stderr` has an `error` listener.
- The last request without a trailing newline is parsed at EOF instead of exiting 0 in silence.
- The 4 MiB guard measures the candidate line, not the whole buffer, so a maximum-size line followed by another is answered.
- `configDefaults()` honours a top-level `profile` and its `[profiles.<name>]` model/effort, so `codex_probe` reports what a run will use.
- `install/windows.ps1` writes a UTF-8 `codex-hands.ps1` launcher and an ASCII `.cmd` stub, so a non-ASCII workspace path survives cmd.exe.

## 0.1.9 — 2026-12-15

- A closed stdout (EPIPE) runs the shutdown path: the detached dsh run is cancelled and the bridge exits cleanly.
- Any prefixed or reversed marker in a managed config block is refused as corruption (exit 2); the original file is restored from the backup.
- A symlinked profile is edited through its target and restored through the real file.

## 0.1.8 — 2026-12-15

- The EOF budget is read from `params.arguments`; comment-only profiles and non-object arguments are rejected.
- Request lines are capped at 4 MiB with a resync that keeps the following request; tool arguments are schema-checked.
- Installer guards and `--uninstall` markers are covered by tests.

## 0.1.7 — 2026-12-15

- EOF cancels running jobs before exiting.
- `--remote-cmd` arguments with newlines or shell metacharacters are refused.
- Windows wrapper escapes the workspace path.

## 0.1.6 — 2026-12-15

- Overlay files are deleted on exit, failure and cancellation alike.
- A cancellation that overtakes its request is remembered briefly.


## [0.1.5] - 2026-12-15

### Fixed

- Cancellation runs before the snapshot is built, so `cancelled` reflects the real state.
- Stdout/stderr tails are bounded by `maxBytes` with amortised trimming.

## [0.1.4] - 2026-12-15

### Fixed

- A burst of stdout on exit is no longer lost: the bridge finalizes on `close`, records the code on
  `exit` and drains the readable buffer for 1.5 s before giving up on a grandchild that holds the pipe.
- A `turn.failed` event with exit code 0 reports `state: failed`, matching the documented contract.
- `last_message` is capped like `answer`; a 3 MB message used to be kept twice.
- A quoted Windows argument that ends in a backslash doubles it, so a path with spaces and a trailing
  separator does not swallow its closing quote.
- `--print-key` works before any dsh profile exists; `--uninstall` on a missing file is a no-op and
  creates nothing. The patcher treats `[]  # comment` as pristine, writes atomically and never
  truncates at a managed block without its end marker.

## [0.1.3] - 2026-12-15

### Fixed

- The installer validates the remote path before writing anything: `cmd_quote` in a command
  substitution used to abort only its subshell, leaving an empty argument in the generated profile.
- Every ssh transport entry and the `--check` probe quote the remote path the same way, so a path
  with spaces reaches cmd.exe as one argument.
- The Windows wrapper sets `CODEX_HANDS_WORKSPACE` inside quotes, so a workspace with `&` or `%`
  survives `cmd.exe`.

## [0.1.2] - 2026-12-12

### Fixed

- `notifications/cancelled` during `wait_sec` now reaches the job: the request
  is mapped to it the moment the process starts.
- `codex_cancel` returns `cancelled: true` only when the kill succeeded and the
  job reached `cancelled`; a failed `taskkill` (non-zero exit) no longer looks
  like success.
- `-Port` inserts `Port` before the first `Match` block instead of appending it
  at the end of `sshd_config`, where sshd refuses to start.
- The remote selftest path is quoted for cmd.exe (the Windows login shell), not
  with POSIX `printf %q`.
- `wait_sec`/`timeout_sec` are strict integers with bounds (`timeout_sec` ≥ 10);
  `""`, `true` and `1.5` are tool errors, not silent coercion.

## [0.1.1] - 2026-12-12

### Fixed

- Windows arguments are quoted for cmd.exe instead of spawning through
  `shell: true`, so a model or path containing `&`, `|` or `;` cannot run a
  second command.
- Jobs finish on process `exit` even when a grandchild keeps the pipes open, and
  reading a closed pipe no longer throws an unhandled `error`.
- `codex_cancel` waits for `taskkill` and reports `cancelled: true` only when it
  stopped a running job; cancelling a finished job returns `cancelled: false`.
- `codex_probe` runs asynchronously, so the version check no longer blocks job
  streaming for the duration of its timeout.
- `wait_sec` and `timeout_sec` outside their documented range fail with a tool
  error instead of being coerced to 0 or overflowing.
- The remote selftest command is shell-quoted, so a wrapper path containing
  spaces still runs.
- `-Port` now writes `Port` into `sshd_config`, restarts sshd and updates the
  firewall rule.
- The answer file uses a random suffix, `initialize` echoes only protocol
  revisions the server speaks, and the job output schema documents
  `non_json_lines` and `cancelled`.

## [0.1.0] - 2026-12-11

### Added

- MCP bridge (`bridge/core.mjs`, `bridge/server.mjs`) exposing
  `codex_probe`, `codex_task`, `codex_job` and `codex_cancel` over stdio.
- Job model with a four-job cap, one-hour default deadline, two-megabyte tails
  and process-tree cancellation on both POSIX and Windows.
- `install/linux.sh` for the dsh side: key generation, profile registration
  through `install/patch-config.mjs`, verification via `dsh --dump-config`.
- `install/windows.ps1` for the Codex side: OpenSSH server, key authorization
  for administrators, bridge deployment and a self-test.
- Protocol and config tests (`test/mcp.mjs`, `test/install-config.sh`).

### Changed

- Prompts travel over stdin, so Windows shims cannot mangle quoting.
- `codex_task` accepts `model` and `reasoning_effort` and reports the defaults
  discovered in the Codex config.

### Fixed

- Tool errors surface as `isError` results instead of protocol failures.
- Job errors stop the whole child process tree, not only the direct child.
- A POSIX or missing `cwd` is rejected before spawning, where Windows would
  otherwise fail with an opaque `ENOENT` for `cmd.exe`.
- The installer no longer relies on GNU `dirname --`, so the same script works
  with the BSD tools shipped by macOS.
