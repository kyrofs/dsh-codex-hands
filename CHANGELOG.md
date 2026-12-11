# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[semantic versioning](https://semver.org/spec/v2.0.0.html).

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
