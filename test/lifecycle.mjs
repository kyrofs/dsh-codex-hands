#!/usr/bin/env node
// Lifecycle tests: signals, a dead client, EOF with a long call, hostile input.
// They need their own servers because each one ends by killing the process.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const fixtures = path.join(here, "fixtures");
const checks = [];

function check(name, ok, detail = "") {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "ok" : "FAIL"} ${name}${ok || !detail ? "" : ` — ${detail}`}`);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function start(extraEnv = {}) {
  const server = spawn(process.execPath, [path.join(repo, "bridge", "server.mjs")], {
    cwd: repo,
    env: { ...process.env, PATH: `${fixtures}${path.delimiter}${process.env.PATH}`, ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });
  server.stderr.setEncoding("utf8");
  let stderr = "";
  server.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  let buffer = "";
  const waiting = new Map();
  let nextId = 1;
  server.stdout.setEncoding("utf8");
  server.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      if (message.id !== undefined && waiting.has(message.id)) {
        waiting.get(message.id)(message);
        waiting.delete(message.id);
      }
    }
  });
  const exited = new Promise((resolve) => server.on("exit", (code, signal) => resolve({ code, signal })));
  const send = (message) => server.stdin.write(`${JSON.stringify(message)}\n`);
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`no answer to ${method} in 8 s`)), 8_000);
      waiting.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      send({ jsonrpc: "2.0", id, method, params });
    });
  const payload = (message) => message.result ?? message.error;
  return { server, stderr: () => stderr, exited, send, request, payload };
}

const server = start();
await server.request("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "lifecycle-test", version: "0.0.0" },
});

// A non-object body must be an error, not a crash.
server.send("null");
const nullAnswer = await new Promise((resolve) => {
  const timer = setTimeout(() => resolve(null), 2_000);
  server.server.stdout.once("data", () => {
    clearTimeout(timer);
    resolve(true);
  });
});
check("null line is rejected without a crash", nullAnswer === true);
const afterNull = await server.request("ping", {});
check("server survives a null line", typeof server.payload(afterNull) === "object" && server.payload(afterNull) !== null, JSON.stringify(server.payload(afterNull)));

// EOF while a long call is in flight: the answer must arrive, not a silent exit.
const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dch-life-")), "codex.pid");
const eofServer = start();
await eofServer.request("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "lifecycle-test", version: "0.0.0" },
});
const eofStarted = Date.now();
const longCall = eofServer.request("tools/call", {
  name: "codex_task",
  arguments: { prompt: `__pidfile__:${pidFile} __sleep__:4000`, cwd: os.tmpdir(), wait_sec: 6 },
});
eofServer.server.stdin.end();
const eofAnswer = await longCall;
const task = eofServer.payload(eofAnswer);
const eofExit = await eofServer.exited;
check("EOF keeps the in-flight answer", task.structuredContent?.state === "completed", JSON.stringify(task));
check("EOF waits for the call budget", Date.now() - eofStarted >= 3_000, `${Date.now() - eofStarted} ms`);
check("EOF exits cleanly", eofExit.code === 0, JSON.stringify(eofExit));

// SIGTERM must take the detached codex child with it.
const sigServer = start();
await sigServer.request("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "lifecycle-test", version: "0.0.0" },
});
const sigPid = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dch-sig-")), "codex.pid");
const started = sigServer.payload(
  await sigServer.request("tools/call", {
    name: "codex_task",
    arguments: { prompt: `__pidfile__:${sigPid} __sleep__:30000`, cwd: os.tmpdir(), wait_sec: 0 },
  }),
);
await new Promise((resolve) => setTimeout(resolve, 500));
const codexPid = Number(fs.readFileSync(sigPid, "utf8"));
sigServer.server.kill("SIGTERM");
const sigExit = await sigServer.exited;
await new Promise((resolve) => setTimeout(resolve, 2_500));
// Windows has no way to deliver SIGTERM to a Node process (kill() is a hard
// terminate), so the bridge cannot run its shutdown path there.
const sigSkip = process.platform === "win32" ? "skipped: win32 has no POSIX signals" : null;
check("SIGTERM stops the bridge", sigSkip !== null || sigExit.code !== null || sigExit.signal === "SIGTERM", sigSkip ?? JSON.stringify(sigExit));
check("SIGTERM takes the codex child", sigSkip !== null || (started.structuredContent?.state === "running" && !alive(codexPid)), sigSkip ?? `codex pid ${codexPid} alive=${alive(codexPid)}`);

// EOF with a detached job: nothing is in flight, so only an explicit cancel
// stops codex. The bridge must cancel before it exits.
const eofJobServer = start();
await eofJobServer.request("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "lifecycle-test", version: "0.0.0" },
});
const eofJobPid = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dch-eofjob-")), "codex.pid");
const eofJob = eofJobServer.payload(
  await eofJobServer.request("tools/call", {
    name: "codex_task",
    arguments: { prompt: `__pidfile__:${eofJobPid} __sleep__:30000`, cwd: os.tmpdir(), wait_sec: 0 },
  }),
);
await new Promise((resolve) => setTimeout(resolve, 500));
const eofCodexPid = Number(fs.readFileSync(eofJobPid, "utf8"));
eofJobServer.server.stdin.end();
const eofJobExit = await eofJobServer.exited;
await new Promise((resolve) => setTimeout(resolve, 500));
check("EOF cancels a detached job", eofJob.structuredContent?.state === "running" && !alive(eofCodexPid), `codex pid ${eofCodexPid} alive=${alive(eofCodexPid)}`);
check("EOF after a detached job exits cleanly", eofJobExit.code === 0, JSON.stringify(eofJobExit));

// SIGINT follows the same path as SIGTERM.
const intServer = start();
await intServer.request("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "lifecycle-test", version: "0.0.0" },
});
const intPid = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dch-int-")), "codex.pid");
intServer.payload(
  await intServer.request("tools/call", {
    name: "codex_task",
    arguments: { prompt: `__pidfile__:${intPid} __sleep__:30000`, cwd: os.tmpdir(), wait_sec: 0 },
  }),
);
await new Promise((resolve) => setTimeout(resolve, 500));
const intCodexPid = Number(fs.readFileSync(intPid, "utf8"));
intServer.server.kill("SIGINT");
const intExit = await intServer.exited;
await new Promise((resolve) => setTimeout(resolve, 2_500));
check("SIGINT takes the codex child", process.platform === "win32" || (intExit.code !== null && !alive(intCodexPid)), process.platform === "win32" ? "skipped: win32 has no POSIX signals" : `exit ${JSON.stringify(intExit)} codex alive=${alive(intCodexPid)}`);

// A notification that fails must not take the bridge down.
const noteServer = start();
await noteServer.request("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "lifecycle-test", version: "0.0.0" },
});
noteServer.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "no-such-job" } });
const afterNote = await noteServer.request("ping", {});
check("a failing notification keeps the bridge alive", noteServer.payload(afterNote)?.result !== undefined || noteServer.payload(afterNote) !== null);
noteServer.server.stdin.end();
await noteServer.exited;
const failed = checks.filter((entry) => !entry.ok);
console.log(`${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
