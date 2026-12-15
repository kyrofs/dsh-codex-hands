#!/usr/bin/env node
// dsh-codex-hands — MCP server that gives a dsh agent hands on the Windows box
// where Codex lives. Runs on the Windows side (node server.mjs) and is spawned
// by dsh on the Linux side through ssh.
//
// Tools: codex_probe, codex_task, codex_job, codex_cancel.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import process from "node:process";
import { JobRunner, log, serve } from "./core.mjs";

const NAME = "dsh-codex-hands";
const VERSION = "0.1.12";
const MAX_MESSAGE = 200_000;
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh"];
const SANDBOXES = ["read-only", "workspace-write", "danger-full-access"];

const PROBE_SCHEMA = {
  type: "object",
  properties: {
    ok: { type: "boolean", description: "Whether codex answered --version on this host." },
    codex_version: { type: ["string", "null"] },
    error: { type: ["string", "null"] },
    platform: { type: "string" },
    arch: { type: "string" },
    node: { type: "string" },
    pid: { type: "integer" },
    cwd: { type: "string" },
    default_workspace: { type: "string" },
    config_path: { type: "string" },
    default_model: { type: ["string", "null"] },
    default_reasoning_effort: { type: ["string", "null"] },
    profile: { type: ["string", "null"] },
    probe_ms: { type: "integer" },
  },
  required: ["ok"],
};

const JOB_SCHEMA = {
  type: "object",
  properties: {
    job_id: { type: "string", description: "Identifier to poll with codex_job or stop with codex_cancel." },
    state: { type: "string", enum: ["running", "completed", "failed", "cancelled"] },
    label: { type: "string" },
    exit_code: { type: ["integer", "null"] },
    duration_ms: { type: "integer" },
    error: { type: ["string", "null"] },
    cancel_reason: { type: ["string", "null"] },
    answer: { type: "string", description: "Codex's final message for the turn." },
    thread_id: { type: "string", description: "Pass to resume_thread to continue the same Codex thread." },
    last_command: { type: "string", description: "Last shell command Codex ran, when it reported one." },
    stderr_tail: { type: "string" },
    non_json_lines: { type: "integer", description: "stdout lines that were not JSON events." },
    cancelled: { type: "boolean", description: "True only when codex_cancel stopped a running job." },
  },
  required: ["job_id", "state"],
};

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const RUNS_TASK = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const CANCELS = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

const runner = new JobRunner();

function defaultWorkspace() {
  return process.env.CODEX_HANDS_WORKSPACE || process.cwd();
}

function codexConfigPath() {
  const home = process.env.CODEX_HOME || path.join(process.env.USERPROFILE || os.homedir(), ".codex");
  return path.join(home, "config.toml");
}

// The model and reasoning effort actually in force come from config.toml, not
// from the CLI defaults, so report them instead of guessing.
function configDefaults() {
  let text = "";
  try {
    text = fs.readFileSync(codexConfigPath(), "utf8");
  } catch {
    return { model: null, reasoning_effort: null };
  }
  // Only the top-level table describes the defaults, plus the profile that
  // profile = "..." selects: its [profiles.<name>] table wins for the keys
  // it sets.
  const lines = text.split(/\r?\n/);
  const top = [];
  let profile = null;
  for (const line of lines) {
    if (/^\s*\[/.test(line)) break;
    const match = /^\s*profile\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(line);
    if (match) profile = match[1] ?? match[2];
    top.push(line);
  }
  const profileLines = [];
  let inTable = false;
  if (profile) {
    const escaped = profile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const table = new RegExp("^\\s*\\[profiles\\." + escaped + "\\]\\s*$");
    for (const line of lines) {
      if (/^\s*\[/.test(line)) { inTable = table.test(line); continue; }
      if (inTable) profileLines.push(line);
    }
  }
  // TOML accepts basic ("...") and literal ('...') strings; both are values.
  const pick = (key) => {
    const match = top.join("\n").match(new RegExp(`^\\s*${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "m"));
    return match ? (match[1] ?? match[2]) : null;
  };
  const fromProfile = (key) => {
    const match = profileLines.join("\n").match(new RegExp("^\\s*" + key + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')", "m"));
    return match ? (match[1] ?? match[2]) : null;
  };
  return {
    model: fromProfile("model") ?? pick("model"),
    reasoning_effort: fromProfile("model_reasoning_effort") ?? pick("model_reasoning_effort"),
    profile,
  };
}

function codexVersion() {
  return new Promise((resolve) => {
    const child = spawn(process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : "codex",
      process.platform === "win32" ? ["/d", "/s", "/c", "codex --version"] : ["--version"], {
      windowsHide: true,
      windowsVerbatimArguments: process.platform === "win32",
      // A codex shim may leave a grandchild holding stdout; the group kill needs
      // its own group to reach it.
      detached: process.platform !== "win32",
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const settle = (status, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, stdout, stderr, error });
    };
    const kill = () => {
      if (process.platform === "win32") {
        child.kill();
        return;
      }
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    // A shim that never exits must not grow the probe without bound.
    const PROBE_CAP = 64 * 1024;
    child.stdout.on("data", (chunk) => {
      stdout = (stdout + chunk).slice(-PROBE_CAP);
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-PROBE_CAP);
    });
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});
    const timer = setTimeout(() => {
      kill();
      // Do not wait for pipes a grandchild may hold: the probe has a deadline.
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        settle(null, new Error("codex --version timed out after 20000 ms"));
      }, 500).unref();
    }, 20_000);
    child.on("error", (error) => settle(null, error));
    child.on("close", (status) => settle(status, null));
    child.on("exit", (status) => {
      // A grandchild holding the pipes would keep "close" away forever.
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        settle(status, null);
      }, 1_500).unref();
    });
  });
}

async function probe() {
  const started = Date.now();
  const version = await codexVersion();
  const defaults = configDefaults();
  return {
    ok: version.status === 0,
    codex_version: (version.stdout || version.stderr || "").trim() || null,
    error: version.error?.message ?? (version.status === 0 ? null : `exit ${version.status}`),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    pid: process.pid,
    cwd: process.cwd(),
    default_workspace: defaultWorkspace(),
    config_path: codexConfigPath(),
    default_model: defaults.model,
    default_reasoning_effort: defaults.reasoning_effort,
    profile: defaults.profile ?? null,
    probe_ms: Date.now() - started,
  };
}

function buildArgs({ cwd, sandbox, bypass, resumeThread, answerFile, model, effort }) {
  // Order matters: options of `exec` come before the `resume` subcommand.
  const args = ["exec", "--json", "--skip-git-repo-check", "-C", cwd, "--output-last-message", answerFile];
  if (model) args.push("--model", model);
  if (effort) args.push("-c", `model_reasoning_effort=${effort}`);
  if (!bypass) args.push("--sandbox", sandbox);
  if (bypass) args.push("--dangerously-bypass-approvals-and-sandbox");
  if (resumeThread) args.push("resume", resumeThread);
  // `-` makes Codex read the prompt from stdin: no user text in argv, so Windows
  // cmd.exe shims cannot mangle it.
  args.push("-");
  return args;
}

function codexOnLine(line, job) {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    // codex may print a banner or a stray line; keep the job readable but say so,
    // because silence here hides a broken JSON contract.
    job.result.non_json_lines = (job.result.non_json_lines ?? 0) + 1;
    if (job.result.non_json_lines <= 5) log("codex printed a non-JSON stdout line:", line.slice(0, 200));
    return;
  }
  switch (event.type) {
    case "thread.started":
      job.result.thread_id = event.thread_id;
      break;
    case "item.completed": {
      const item = event.item ?? {};
      if (item.type === "agent_message" && typeof item.text === "string") {
        job.result.last_message =
          item.text.length > MAX_MESSAGE ? item.text.slice(0, MAX_MESSAGE) + "\n…[truncated]" : item.text;
      } else if (item.type === "command_execution") {
        job.result.last_command = item.command ?? job.result.last_command;
      }
      break;
    }
    case "turn.failed":
      job.result.turn_error = event.error?.message ?? "turn failed";
      break;
    case "error":
      job.result.turn_error = event.message ?? "error event";
      break;
    default:
      break;
  }
}

function codexOnExit(job, answerFile) {
  try {
    const answer = fs.readFileSync(answerFile, "utf8").trim();
    if (answer) job.result.answer = answer;
  } catch {
    // --output-last-message is only written on success; fall back below
  } finally {
    fs.rmSync(answerFile, { force: true });
  }
  if (!job.result.answer && job.result.last_message) job.result.answer = job.result.last_message;
  if (job.result.answer && job.result.answer.length > MAX_MESSAGE) {
    job.result.answer = job.result.answer.slice(0, MAX_MESSAGE) + "\n…[truncated]";
  }
  if (job.result.turn_error && !job.result.answer) job.result.answer = `codex turn failed: ${job.result.turn_error}`;
}

function seconds(value, fallback, { min = 0, max } = {}) {
  if (value === undefined) return fallback;
  if (value === null) throw new Error(`seconds value must be a number, not null (expected an integer ${min}..${max})`);
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`seconds value out of range: ${JSON.stringify(value)} (expected an integer ${min}..${max})`);
  }
  return value;
}

function assertCwd(cwd) {
  // path.isAbsolute("/tmp") is true on Windows too, while CreateProcess fails
  // with ENOENT when a job's cwd is a POSIX path or does not exist.
  if (process.platform === "win32" && !/^([A-Za-z]:[\\/]|\\\\)/.test(cwd)) {
    throw new Error(`cwd must be a Windows path like C:\\work\\repo, got: ${cwd}`);
  }
  let stat;
  try {
    stat = fs.statSync(cwd);
  } catch {
    throw new Error(`cwd does not exist: ${cwd}`);
  }
  if (!stat.isDirectory()) throw new Error(`cwd is not a directory: ${cwd}`);
}

async function codexTask(args, context) {
  const prompt = String(args.prompt ?? "").trim();
  if (!prompt) throw new Error("prompt is required");
  const cwd = String(args.cwd ?? defaultWorkspace());
  assertCwd(cwd);
  const sandbox = String(args.sandbox ?? "workspace-write");
  if (!SANDBOXES.includes(sandbox)) throw new Error(`sandbox must be one of ${SANDBOXES.join(", ")}`);
  const bypass = args.bypass === true;
  // These three end up on the Codex command line, so validate them here rather
  // than trusting the schema and the ssh quoting chain.
  const resumeThread = args.resume_thread ? String(args.resume_thread).trim() : null;
  if (resumeThread && !/^[A-Za-z0-9-]{8,64}$/.test(resumeThread)) {
    throw new Error("resume_thread is not a Codex thread id");
  }
  const model = args.model ? String(args.model).trim() : "";
  if (model && !/^[A-Za-z0-9._:\/-]{1,80}$/.test(model)) {
    throw new Error("model contains characters Codex does not accept");
  }
  const effort = args.reasoning_effort ? String(args.reasoning_effort).trim() : "";
  if (effort && !EFFORTS.includes(effort)) {
    throw new Error(`reasoning_effort must be one of ${EFFORTS.join(", ")}`);
  }
  const waitMs = seconds(args.wait_sec, 25, { max: 600 }) * 1000;
  const timeoutMs = seconds(args.timeout_sec, 3600, { min: 10, max: 21_600 }) * 1000;

  const answerFile = path.join(os.tmpdir(), `codex-hands-${process.pid}-${randomUUID()}.txt`);
  const argv = buildArgs({ cwd, sandbox, bypass, resumeThread, answerFile, model, effort });

  const job = runner.start({
    onStarted: (jobId) => context?.registerJob?.(jobId),
    label: resumeThread ? `codex exec resume ${resumeThread}` : "codex exec",
    cmd: "codex",
    args: argv,
    cwd,
    stdin: prompt,
    timeoutMs,
    onLine: codexOnLine,
    onExit: (finished) => codexOnExit(finished, answerFile),
  });
  await runner.wait(job, waitMs);
  return runner.snapshot(job);
}

async function codexJob(args) {
  const jobId = String(args.job_id ?? "");
  const job = runner.jobs.get(jobId);
  if (!job) throw new Error(`unknown job_id: ${jobId}`);
  await runner.wait(job, seconds(args.wait_sec, 25, { max: 600 }) * 1000);
  return runner.snapshot(job);
}

async function codexCancel(args) {
  const jobId = String(args.job_id ?? "");
  const job = runner.jobs.get(jobId);
  if (!job) throw new Error(`unknown job_id: ${jobId}`);
  const wasRunning = await runner.cancel(job, "cancelled by caller");
  if (wasRunning) await runner.wait(job, 2_000);
  // cancelled is true only when the kill worked and the state really moved.
  return runner.snapshot(job, { cancelled: wasRunning && job.state === "cancelled" });
}

const tools = [
  {
    name: "codex_probe",
    description:
      "Health check of the Windows side: codex version, node version, platform, default working directory. Call before codex_task when unsure whether the bridge is alive.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: PROBE_SCHEMA,
    annotations: READ_ONLY,
    handler: async () => probe(),
  },
  {
    name: "codex_task",
    description:
      "Run a Codex task on the Windows machine and return its final answer. Long tasks can outlive wait_sec: the response then has state=running and a job_id for codex_job. Pass resume_thread with the returned thread_id to continue the same Codex conversation. cwd must be an absolute Windows path.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Task for Codex." },
        cwd: { type: "string", description: "Absolute working directory on Windows, e.g. C:\\\\work\\\\repo. Defaults to CODEX_HANDS_WORKSPACE." },
        sandbox: { type: "string", enum: SANDBOXES, description: "Codex sandbox level. Default workspace-write." },
        model: { type: "string", description: "Model for this run (--model), e.g. the string your Codex account accepts. Omit to use config.toml." },
        reasoning_effort: { type: "string", description: "Reasoning effort override (model_reasoning_effort), e.g. minimal, low, medium, high, xhigh. Omit to use config.toml." },
        bypass: { type: "boolean", description: "Skip sandbox and approvals entirely (--dangerously-bypass-approvals-and-sandbox). Turns sandbox into no-op." },
        resume_thread: { type: "string", description: "thread_id from a previous codex_task to continue." },
        wait_sec: { type: "integer", minimum: 0, maximum: 600, description: "How long to block before returning state=running. Default 25." },
        timeout_sec: { type: "integer", minimum: 10, maximum: 21600, description: "Hard kill after this many seconds. Default 3600." },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    outputSchema: JOB_SCHEMA,
    annotations: RUNS_TASK,
    startsJob: true,
    handler: codexTask,
  },
  {
    name: "codex_job",
    description: "Poll a running Codex job by job_id. Same payload shape as codex_task.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "job_id returned by codex_task (or a previous codex_job)." },
        wait_sec: { type: "integer", minimum: 0, maximum: 600, description: "Block up to this long. Default 25." },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
    outputSchema: JOB_SCHEMA,
    annotations: READ_ONLY,
    handler: codexJob,
  },
  {
    name: "codex_cancel",
    description: "Kill a running Codex job (process tree) by job_id.",
    inputSchema: {
      type: "object",
      properties: { job_id: { type: "string", description: "job_id of the running job to kill." } },
      required: ["job_id"],
      additionalProperties: false,
    },
    outputSchema: JOB_SCHEMA,
    annotations: CANCELS,
    handler: async (args) => codexCancel(args),
  },
];

if (process.argv.includes("--selftest")) {
  const info = await probe();
  process.stdout.write(JSON.stringify(info, null, 2) + "\n");
  process.exit(info.ok ? 0 : 1);
} else {
  serve({
    name: NAME,
    version: VERSION,
    tools,
    runner,
    instructions:
      "Hands on the Windows machine where the Codex CLI lives. codex_probe checks the bridge; " +
      "codex_task runs Codex there (long tasks return state=running with a job_id: poll codex_job, " +
      "stop with codex_cancel, continue a conversation with resume_thread). Paths are Windows paths; " +
      "Codex needs its own login, and nothing from this conversation reaches the Codex UI.",
  });
}
