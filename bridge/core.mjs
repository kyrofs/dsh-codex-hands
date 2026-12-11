// Minimal MCP stdio server + job runner. Node >= 20, no dependencies.
//
// Protocol: newline-delimited JSON-RPC 2.0 on stdin/stdout. Nothing else may be
// written to stdout — diagnostics go to stderr. That is the whole reason this
// file replaces the official SDK: it must start instantly under ssh and stay
// alive for hours while child processes run.

import { spawn } from "node:child_process";
import process from "node:process";

const MAX_JOBS = Number(process.env.BRIDGE_MAX_JOBS ?? 4);
const DEFAULT_TIMEOUT_MS = Number(process.env.BRIDGE_TIMEOUT_MS ?? 3_600_000);
const MAX_FINISHED = Number(process.env.BRIDGE_MAX_FINISHED ?? 20);
const LATEST_PROTOCOL = "2025-06-18";

export function log(...parts) {
  process.stderr.write(`[mcp-bridge] ${parts.join(" ")}\n`);
}

function tail(previous, chunk, limit) {
  const next = previous + chunk;
  return next.length <= limit ? next : "…" + next.slice(next.length - limit);
}

export class JobRunner {
  constructor({ maxBytes = 2_000_000, maxJobs = MAX_JOBS, maxFinished = MAX_FINISHED } = {}) {
    this.maxBytes = maxBytes;
    this.maxJobs = maxJobs;
    // Finished jobs are kept for polling, but not forever: a long-lived server
    // would otherwise grow without bound.
    this.maxFinished = Math.max(1, maxFinished);
    this.jobs = new Map();
    this.seq = 0;
  }

  running() {
    let count = 0;
    for (const job of this.jobs.values()) if (job.state === "running") count += 1;
    return count;
  }

  start({ label, cmd, args = [], cwd, env, stdin, onLine, onExit, timeoutMs = DEFAULT_TIMEOUT_MS }) {
    if (this.running() >= this.maxJobs) {
      throw new Error(`too many running jobs (max ${this.maxJobs}); cancel one first`);
    }
    const job = {
      id: `job-${Date.now().toString(36)}-${++this.seq}`,
      label,
      cmd,
      args,
      cwd,
      state: "running",
      startedAt: Date.now(),
      endedAt: null,
      exitCode: null,
      signal: null,
      error: null,
      cancelReason: null,
      pid: null,
      stdout: "",
      stderr: "",
      result: {},
      finished: false,
    };
    job.promise = new Promise((resolve) => {
      job.resolve = resolve;
    });

    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
      // npm installs the CLI as a .cmd shim on Windows, which Node refuses to
      // spawn without a shell; the prompt is on stdin, so nothing user-typed
      // reaches cmd.exe parsing.
      shell: process.platform === "win32",
      // Own process group on POSIX so cancel can kill wrappers and their children.
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    job.child = child;
    job.pid = child.pid ?? null;

    // The prompt travels over stdin (the CLI takes `-` for that), so no user text
    // ever lands in an argv string that cmd.exe or sh could re-parse.
    child.stdin.on("error", () => {});
    child.stdin.end(stdin ?? "");

    const timer = setTimeout(() => this.cancel(job, "timeout"), timeoutMs);
    timer.unref?.();

    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      job.stdout = tail(job.stdout, chunk, this.maxBytes);
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trimEnd();
        buffer = buffer.slice(index + 1);
        if (line) this.#emit(job, line, onLine);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      job.stderr = tail(job.stderr, chunk, this.maxBytes);
    });

    const finish = (code, signal, error) => {
      if (job.finished) return;
      job.finished = true;
      clearTimeout(timer);
      if (buffer.trim()) this.#emit(job, buffer.trim(), onLine);
      job.exitCode = code;
      job.signal = signal;
      if (error) job.error = error.message;
      job.endedAt = Date.now();
      job.state = job.cancelReason ? "cancelled" : code === 0 && !job.error ? "completed" : "failed";
      try {
        onExit?.(job);
      } catch (caught) {
        log("onExit failed:", caught.message);
      }
      job.resolve(job);
      this.#pruneFinished();
    };
    child.on("error", (error) => finish(null, null, error));
    child.on("close", (code, signal) => finish(code, signal, null));

    this.jobs.set(job.id, job);
    return job;
  }

  #pruneFinished() {
    const finished = [];
    for (const job of this.jobs.values()) if (job.state !== "running") finished.push(job.id);
    for (let i = 0; i < finished.length - this.maxFinished; i += 1) this.jobs.delete(finished[i]);
  }

  #emit(job, line, onLine) {
    try {
      onLine?.(line, job);
    } catch (caught) {
      log("onLine failed:", caught.message);
    }
  }

  cancel(job, reason = "cancelled") {
    if (!job || job.state !== "running") return;
    job.cancelReason = job.cancelReason ?? reason;
    try {
      if (process.platform === "win32" && job.pid) {
        spawn("taskkill", ["/PID", String(job.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      } else if (job.pid) {
        process.kill(-job.pid, "SIGKILL");
      }
    } catch (caught) {
      log("cancel failed:", caught.message);
    }
  }

  async wait(job, waitMs) {
    if (job.state === "running" && waitMs > 0) {
      await Promise.race([
        job.promise,
        new Promise((resolve) => {
          const timer = setTimeout(resolve, waitMs);
          timer.unref?.();
        }),
      ]);
    }
    return job;
  }

  snapshot(job, extra = {}) {
    const clip = (value, limit = 4000) =>
      typeof value === "string" && value.length > limit ? "…" + value.slice(-limit) : value ?? "";
    return {
      job_id: job.id,
      state: job.state,
      label: job.label,
      exit_code: job.exitCode,
      duration_ms: (job.endedAt ?? Date.now()) - job.startedAt,
      error: job.error,
      cancel_reason: job.cancelReason,
      ...job.result,
      ...extra,
      stderr_tail: clip(job.stderr),
    };
  }
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function rpcError(code, message) {
  const error = new Error(message);
  error.rpc = code;
  return error;
}

export function serve({ name, version, instructions, tools, runner }) {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  // MCP cancellation names a JSON-RPC request id, not a job id, so calls that
  // start a job record the mapping; everything else is left alone.
  const pending = new Map();

  const sweepPending = () => {
    for (const [requestId, jobId] of pending) {
      if (runner.jobs.get(jobId)?.state !== "running") pending.delete(requestId);
    }
  };

  const callTool = async (id, params) => {
    const tool = byName.get(params?.name);
    if (!tool) throw rpcError(-32602, `unknown tool: ${params?.name}`);
    try {
      const output = await tool.handler(params?.arguments ?? {});
      const isObject = output !== null && typeof output === "object";
      const text = typeof output === "string" ? output : JSON.stringify(output, null, 2);
      if (tool.startsJob && isObject && typeof output.job_id === "string") {
        sweepPending();
        pending.set(id, output.job_id);
      }
      const result = { content: [{ type: "text", text }] };
      if (isObject) result.structuredContent = output;
      send({ jsonrpc: "2.0", id, result });
    } catch (error) {
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: `error: ${error.message}` }], isError: true },
      });
    }
  };

  const handleNotification = (method, params) => {
    if (method !== "notifications/cancelled") return;
    const requestId = params?.requestId;
    const jobId = pending.get(requestId);
    if (!jobId) return;
    pending.delete(requestId);
    const job = runner.jobs.get(jobId);
    if (!job) return;
    runner.cancel(job, typeof params?.reason === "string" && params.reason ? params.reason : "cancelled by client");
  };

  const handle = async (raw) => {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      return;
    }
    const { id, method, params } = message;
    if (id === undefined) {
      handleNotification(method, params);
      return;
    }

    try {
      switch (method) {
        case "initialize": {
          const asked = typeof params?.protocolVersion === "string" ? params.protocolVersion : LATEST_PROTOCOL;
          const protocolVersion = /^\d{4}-\d{2}-\d{2}$/.test(asked) ? asked : LATEST_PROTOCOL;
          return send({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name, version },
              ...(instructions ? { instructions } : {}),
            },
          });
        }
        case "ping":
          return send({ jsonrpc: "2.0", id, result: {} });
        case "tools/list":
          return send({
            jsonrpc: "2.0",
            id,
            result: {
              tools: tools.map(({ name: toolName, description, inputSchema, outputSchema, annotations }) => ({
                name: toolName,
                description,
                inputSchema,
                ...(outputSchema ? { outputSchema } : {}),
                ...(annotations ? { annotations } : {}),
              })),
            },
          });
        case "tools/call":
          return void (await callTool(id, params));
        default:
          throw rpcError(-32601, `method not found: ${method}`);
      }
    } catch (error) {
      if (error.rpc) {
        send({ jsonrpc: "2.0", id, error: { code: error.rpc, message: error.message } });
      } else {
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `error: ${error.message}` }], isError: true } });
      }
    }
  };

  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) void handle(line);
    }
  });
  process.stdin.on("end", () => {
    for (const job of runner.jobs.values()) if (job.state === "running") runner.cancel(job, "stdin closed");
    const timer = setTimeout(() => process.exit(0), 25);
    timer.unref?.();
  });

  log(`${name} ${version} ready (${process.platform}/${process.arch})`);
}
