// Minimal MCP stdio server + job runner. Node >= 20, no dependencies.
//
// Protocol: newline-delimited JSON-RPC 2.0 on stdin/stdout. Nothing else may be
// written to stdout — diagnostics go to stderr. That is the whole reason this
// file replaces the official SDK: it must start instantly under ssh and stay
// alive for hours while child processes run.

import { spawn, spawnSync } from "node:child_process";
import process from "node:process";

const positiveInt = (raw, fallback) => {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};
const MAX_JOBS = positiveInt(process.env.BRIDGE_MAX_JOBS, 4);
const DEFAULT_TIMEOUT_MS = positiveInt(process.env.BRIDGE_TIMEOUT_MS, 3_600_000);
const MAX_FINISHED = positiveInt(process.env.BRIDGE_MAX_FINISHED, 20);
const LATEST_PROTOCOL = "2025-06-18";
const KNOWN_PROTOCOLS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];

// Windows installs CLI tools as .cmd shims, and cmd.exe re-parses every byte of
// its command line. Each argument is quoted here and rejected if it carries a
// character the quoting cannot neutralise, so a model name cannot become a
// second command.
export function quoteWindowsArg(value) {
  const text = String(value);
  // %VAR% and !VAR! are expanded by cmd.exe even inside double quotes, so no
  // amount of quoting keeps them literal: reject instead of corrupting values.
  if (/[\r\n"\0%!]/.test(text)) {
    throw new Error("argument contains a character cmd.exe cannot carry: " + JSON.stringify(text));
  }
  if (text === "") return '""';
  if (!/[\s&|<>^();,]/.test(text)) return text;
  // MSVCRT keeps the quote state open when the argument ends in a backslash:
  // "C:\dir\" would swallow the closing quote, so double the trailing ones.
  return '"' + text.replace(/\\+$/, (run) => run + run) + '"';
}

function spawnable(cmd, args) {
  if (process.platform !== "win32") return { cmd, args, options: { shell: false } };
  const line = [cmd, ...args].map(quoteWindowsArg).join(" ");
  return {
    cmd: process.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", line],
    // The command line is already quoted for cmd.exe; Node must pass it
    // through untouched instead of quoting it a second time.
    options: { shell: false, windowsVerbatimArguments: true },
  };
}

export function log(...parts) {
  try {
    process.stderr.write(`[mcp-bridge] ${parts.join(" ")}\n`);
  } catch {
    // A full or closed stderr must not take the bridge down with it.
  }
}

const MAX_BUFFER = 4 * 1024 * 1024;

function appendTail(previous, chunk, limit) {
  const next = previous + chunk;
  // Trim only when the overshoot is worth a copy, not on every chunk.
  if (next.length <= limit + 64_000) return next;
  return "…" + next.slice(next.length - limit);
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

  start({ label, cmd, args = [], cwd, env, stdin, onLine, onExit, onStarted, timeoutMs = DEFAULT_TIMEOUT_MS }) {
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

    const target = spawnable(cmd, args);
    const child = spawn(target.cmd, target.args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
      // Own process group on POSIX so cancel can kill wrappers and their children.
      detached: process.platform !== "win32",
      windowsHide: true,
      ...target.options,
    });
    job.child = child;
    job.pid = child.pid ?? null;
    // Callers map a JSON-RPC request to the job here, before wait_sec can block,
    // so notifications/cancelled sent during the wait still find the process.
    try {
      onStarted?.(job.id);
    } catch (caught) {
      log("onStarted failed:", caught.message);
    }

    // The prompt travels over stdin (the CLI takes `-` for that), so no user text
    // ever lands in an argv string that cmd.exe or sh could re-parse.
    child.stdin.on("error", () => {});
    child.stdin.end(stdin ?? "");

    const timer = setTimeout(() => void this.cancel(job, "timeout"), timeoutMs);
    timer.unref?.();

    let buffer = "";
    // A single stdout line above MAX_BUFFER is dropped whole rather than
    // sliced mid-JSON: a tail that starts after the opening brace would be
    // counted as a non-JSON line and hide the real event. The JSON events
    // Codex emits are small; the tail is still kept in job.stdout.
    let skippingLine = false;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      job.stdout = appendTail(job.stdout, chunk, this.maxBytes);
      if (skippingLine) {
        const newline = chunk.indexOf("\n");
        if (newline < 0) return;
        skippingLine = false;
        chunk = chunk.slice(newline + 1);
      }
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        if (index > MAX_BUFFER) {
          buffer = buffer.slice(index + 1);
          continue;
        }
        const line = buffer.slice(0, index).trimEnd();
        buffer = buffer.slice(index + 1);
        if (line) this.#emit(job, line, onLine);
      }
      if (buffer.length > MAX_BUFFER) {
        buffer = "";
        skippingLine = true;
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      job.stderr = appendTail(job.stderr, chunk, this.maxBytes);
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
      job.state = job.cancelRequested
        ? "cancelled"
        : code === 0 && !job.error && !job.result?.turn_error
          ? "completed"
          : "failed";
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
    // "close" follows both "exit" and the last pipe chunk. A grandchild may
    // keep the pipes open forever, so exit only records the code and a fallback
    // drains whatever is buffered before giving up on the tail.
    child.on("exit", (code, signal) => {
      setTimeout(() => {
        const rest = child.stdout.readableLength > 0 ? String(child.stdout.read() ?? "") : "";
        if (rest) {
          buffer += rest;
          const line = buffer.trim();
          if (line) this.#emit(job, line, onLine);
        }
        finish(code, signal, null);
        child.stdout.destroy();
        child.stderr.destroy();
      }, 1_500).unref();
    });
    // Reading a closed pipe must not throw an unhandled error.
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});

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

  async cancel(job, reason = "cancelled") {
    if (!job || job.state !== "running") return false;
    // Mark before the kill: the child can close while taskkill is still running,
    // and finish() must see the cancel, not a plain exit 1.
    // One caller owns a running job's kill: a second concurrent cancel sees
    // that a kill is already in flight and reports false instead of claiming
    // it stopped the process too.
    if (job.cancelRequested) return false;
    job.cancelRequested = true;
    job.cancelReason = job.cancelReason ?? reason;
    let killed = false;
    try {
      if (process.platform === "win32" && job.pid) {
        // taskkill must finish before the snapshot is built, otherwise the
        // caller sees state=running right after a successful cancel.
        // taskkill exits non-zero when the process is already gone; the pid
        // may also have been reused, so only a clean kill counts as success.
        killed = await new Promise((resolve) => {
          const killer = spawn("taskkill", ["/PID", String(job.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
          const timer = setTimeout(() => {
            killer.kill("SIGKILL");
            resolve(false);
          }, 15_000);
          killer.on("error", (error) => {
            clearTimeout(timer);
            log("cancel failed:", error.message);
            resolve(false);
          });
          killer.on("close", (code) => {
            clearTimeout(timer);
            // taskkill reports 1 when the process was already gone; the cancel
            // still stands as long as the job is not running.
            resolve(code === 0 || job.state !== "running");
          });
        });
      } else if (job.pid) {
        try {
          process.kill(-job.pid, "SIGKILL");
          killed = true;
        } catch (caught) {
          if (caught.code !== "ESRCH") throw caught;
        }
      }
    } catch (caught) {
      log("cancel failed:", caught.message);
    }
    if (!killed) {
      job.cancelRequested = false;
      job.cancelReason = null;
      return false;
    }
    return true;
  }

  async wait(job, waitMs) {
    if (job.state === "running" && waitMs > 0) {
      let timer;
      // Clear the timer in finally: a fast job would otherwise leave one timer
      // per poll alive until its full waitMs elapses.
      try {
        await Promise.race([
          job.promise,
          new Promise((resolve) => {
            timer = setTimeout(resolve, waitMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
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
      // Only a job that actually ended cancelled carries a reason; a run that
      // finished on its own is never described as cancelled.
      cancel_reason: job.state === "cancelled" ? job.cancelReason : null,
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

function validateArguments(schema, value) {
  if (!schema || schema.type !== "object") return null;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "arguments must be an object";
  const props = schema.properties ?? {};
  for (const name of schema.required ?? []) {
    if (!(name in value)) return `missing required argument: ${name}`;
  }
  for (const [name, item] of Object.entries(value)) {
    if (!(name in props)) {
      if (schema.additionalProperties === false) return `unknown argument: ${name}`;
      continue;
    }
    const type = props[name]?.type;
    if (type === "string" && typeof item !== "string") return `argument ${name} must be a string`;
    if (type === "boolean" && typeof item !== "boolean") return `argument ${name} must be a boolean`;
    if (type === "number" && typeof item !== "number") return `argument ${name} must be a number`;
    if (type === "integer" && !Number.isInteger(item)) return `argument ${name} must be an integer`;
    if (type === "array" && !Array.isArray(item)) return `argument ${name} must be an array`;
    if (type === "array" && Array.isArray(item) && item.some((entry) => typeof entry !== "string")) return `argument ${name} must contain strings`;
  }
  return null;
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
    // Handlers register their job the moment the process starts: a
    // notifications/cancelled sent during wait_sec must find the mapping.
    const registerJob = (jobId) => {
      sweepPending();
      pending.set(id, jobId);
    };
    // undefined means "no arguments"; null/array is a malformed request and
    // must not silently become {}.
    const callArgs = params?.arguments === undefined ? {} : params.arguments;
    const invalid = validateArguments(tool.inputSchema, callArgs);
    try {
      if (invalid) throw new Error(invalid);
      const output = await tool.handler(callArgs, { registerJob });
      const isObject = output !== null && typeof output === "object";
      const text = typeof output === "string" ? output : JSON.stringify(output, null, 2);
      // Fallback for a handler that started a job without calling back.
      if (tool.startsJob && isObject && typeof output.job_id === "string") {
        registerJob(output.job_id);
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

  const handleNotification = async (method, params) => {
    if (method !== "notifications/cancelled") return;
    const requestId = params?.requestId;
    const jobId = pending.get(requestId);
    if (!jobId) return;
    pending.delete(requestId);
    const job = runner.jobs.get(jobId);
    if (!job) return;
    await runner.cancel(job, typeof params?.reason === "string" && params.reason ? params.reason : "cancelled by client");
  };

  const handle = async (raw) => {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      return;
    }
    // A non-object body has no fields to read: answer -32600 instead of
    // letting the destructure throw and take the server down.
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request: expected an object" } });
      return;
    }
    const { id, method, params } = message;
    if (id === undefined) {
      handleNotification(method, params).catch((error) => log(`notification ${method} failed: ${error?.message ?? error}`));
      return;
    }

    if (typeof method !== "string") {
      send({ jsonrpc: "2.0", id, error: { code: -32600, message: "invalid request: method must be a string" } });
      return;
    }
    // Remember how long this call may legitimately take: the stdin-EOF
    // deadline must outlive wait_sec, not cut the answer it promised.
    const budget = params?.arguments && typeof params.arguments === "object" ? params.arguments : params;
    const waitSec = typeof budget?.wait_sec === "number" ? budget.wait_sec : 25;
    const timeoutSec = typeof budget?.timeout_sec === "number" ? budget.timeout_sec : 0;
    pendingIds.set(id, Date.now() + Math.max(waitSec, timeoutSec) * 1_000 + 10_000);
    try {
      switch (method) {
        case "initialize": {
          const asked = typeof params?.protocolVersion === "string" ? params.protocolVersion : LATEST_PROTOCOL;
          // Echo the client's revision only when this server speaks it;
          // otherwise announce the newest one it does.
          const protocolVersion = KNOWN_PROTOCOLS.includes(asked) ? asked : LATEST_PROTOCOL;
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
    } finally {
      pendingIds.delete(id);
    }
  };

  let buffer = "";
  let inflight = 0;
  let ending = false;
  let shuttingDown = false;
  const exitWhenDrained = () => process.stdout.write("", () => process.exit(0));
  const pendingIds = new Map();
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Jobs started with wait_sec 0 are not in-flight calls: only an explicit
    // cancel stops codex, and there is no client left to send one.
    for (const job of runner.jobs.values()) if (job.state === "running") await runner.cancel(job, "stdin closed");
    exitWhenDrained();
  };
  const finishOnEnd = () => {
    if (ending && inflight === 0) void shutdown();
  };
  // A signal is a client death: cancel the work and leave, never orphan a
  // detached codex child that would outlive the bridge.
  const onSignal = async (signal) => {
    for (const job of runner.jobs.values()) if (job.state === "running") await runner.cancel(job, `bridge received ${signal}`);
    setTimeout(() => process.exit(0), 2_000).unref();
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => onSignal(signal));
  // The client is gone: nothing can be answered, so stop the work it started.
  // A destroyed pipe fires "close"; a failed write fires "error". Both mean the
  // same thing, and without this the server idles until someone kills it.
  let clientGone = false;
  const disconnect = async () => {
    if (clientGone) return;
    clientGone = true;
    for (const job of runner.jobs.values()) if (job.state === "running") await runner.cancel(job, "client disconnected");
    process.exit(0);
  };
  process.stdout.on("error", disconnect);
  process.stdout.on("close", disconnect);
  process.stderr.on("error", () => {});
  // On some platforms the reader closing looks like a stdin "end" without a
  // stdout error; a write that nobody reads is the only probe left.
  process.on("exit", () => {});
  process.stdin.setEncoding("utf8");
  let skippingLine = false;
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    if (skippingLine) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        buffer = "";
        return;
      }
      buffer = buffer.slice(newline + 1);
      skippingLine = false;
    }
    const oversize = (() => {
      const newline = buffer.indexOf("\n");
      // The limit applies to the line, not to everything buffered behind it.
      if (newline < 0) return buffer.length > MAX_BUFFER;
      return newline > MAX_BUFFER;
    })();
    if (oversize) {
      // One line with no newline must not grow without bound: refuse it and
      // resync at the next newline. A newline already in the buffer ends this
      // line, so the request after it is parsed, not swallowed.
      const idMatch = /"id"\s*:\s*(\d+)/.exec(buffer);
      send({ jsonrpc: "2.0", id: idMatch ? Number(idMatch[1]) : null, error: { code: -32600, message: `request line exceeded ${MAX_BUFFER} bytes` } });
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        skippingLine = true;
        buffer = "";
        return;
      }
      buffer = buffer.slice(newline + 1);
    }
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) {
        inflight += 1;
        Promise.resolve(handle(line)).finally(() => {
          inflight -= 1;
          finishOnEnd();
        });
      }
    }
  });
  process.stdin.on("end", () => {
    // A half-close is a normal one-shot client: answer what it asked and only
    // then leave. The deadline bounds handlers that never settle.
    if (buffer.trim()) {
      // A last request without a newline is still a request.
      const line = buffer;
      buffer = "";
      inflight += 1;
      Promise.resolve(handle(line)).finally(() => {
        inflight -= 1;
        finishOnEnd();
      });
    }
    ending = true;
    // Every in-flight call promised an answer within its own budget. Wait for
    // the longest of those budgets, then answer whatever is still pending so
    // a one-shot client never sees a silent exit 0.
    const longest = Math.max(0, ...[...pendingIds.values()].map((at) => at - Date.now()));
    const timer = setTimeout(() => {
      for (const [pendingId] of pendingIds) {
        send({
          jsonrpc: "2.0",
          id: pendingId,
          error: { code: -32000, message: "bridge is shutting down before the call finished" },
        });
      }
      pendingIds.clear();
      void shutdown();
    }, longest + 5_000);
    timer.unref?.();
    finishOnEnd();
  });

  log(`${name} ${version} ready (${process.platform}/${process.arch})`);
}
