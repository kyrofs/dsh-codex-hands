#!/usr/bin/env node
// Managed-block editor for dsh profile patch files (cordis.patch.yml).
//
//   node patch-config.mjs <file> install|uninstall [<yaml-file>]
//
// install   replaces the managed block with the YAML from <yaml-file>.
// uninstall removes the managed block.
//
// The file is a top-level YAML array of loader patch entries. A file that is
// only `[]` (the pristine profile default) is replaced cleanly instead of being
// appended to, which would produce invalid YAML.
//
// Exit codes: 0 changed, 10 unchanged, 1 usage/IO error, 2 corrupt managed block.

import fs from "node:fs";
import path from "node:path";

const BEGIN = "# >>> dsh-codex-hands:managed >>>";
const END = "# <<< dsh-codex-hands:managed <<<";

const [file, action, yamlFile] = process.argv.slice(2);
if (!file || !["install", "uninstall"].includes(action) || (action === "install" && !yamlFile)) {
  console.error("usage: patch-config.mjs <file> install|uninstall [<yaml-file>]");
  process.exit(1);
}

const exists = fs.existsSync(file);
const original = exists ? fs.readFileSync(file, "utf8") : "";
const backup = exists ? `${file}.bak.${Date.now()}` : null;

// Structure, not presence: two BEGIN markers with one END would make
// stripBlock delete every line to EOF. Count and order must be consistent.
// Any line that merely starts with a marker is corruption: stripBlock would
// treat it as the block boundary and delete the user text after it.
const lines = original.split("\n");
// Count and strip must use one predicate. An indented marker would be counted
// by trim() and missed by startsWith(), which is how a first run corrupted the
// file; refuse it before touching anything.
const prefixed = lines.filter((line) => {
  const body = line.replace(/\r$/, "");
  const stripped = body.trim();
  const isMarker = stripped === BEGIN || stripped === END;
  return isMarker && body !== stripped;
});
if (prefixed.length > 0) {
  console.error(`error: ${file} has a prefixed managed marker; refusing to edit it`);
  process.exit(2);
}
const beginCount = lines.filter((line) => line.trim() === BEGIN).length;
const endCount = lines.filter((line) => line.trim() === END).length;
const beginAt = original.indexOf(BEGIN);
const endAt = original.indexOf(END);
if (beginCount > 1 || endCount > 1 || beginCount !== endCount || (beginAt >= 0 && endAt >= 0 && endAt < beginAt)) {
  console.error(`error: ${file} has a malformed managed block; refusing to edit it`);
  process.exit(2);
}

function stripBlock(text) {
  const lines = text.split("\n");
  const out = [];
  let inside = false;
  for (const line of lines) {
    if (line.trim() === BEGIN) {
      inside = true;
      continue;
    }
    if (line.trim() === END) {
      inside = false;
      continue;
    }
    if (!inside) out.push(line);
  }
  return out.join("\n");
}

function trimTrailing(text) {
  // Only collapse blank lines at the end: a user block scalar may keep
  // significant trailing spaces on its lines.
  return text.replace(/\n{3,}$/g, "\n\n");
}

let body = stripBlock(original);
// A pristine profile file is `[]`, optionally with a trailing comment; drop it
// so the managed block can take over instead of becoming a second root node.
const trimmed = body.trim();
if (/^\[\](?:\s*#[^\n]*)*\s*$/.test(trimmed)) body = "";
body = trimTrailing(body);
if (body.trim()) body = body.replace(/\n*$/, "\n");

let next;
if (action === "uninstall") {
  next = body;
  // Without a file there is nothing to unwrap; do not create one.
  if (!next.trim()) next = exists ? "[]\n" : "";
} else {
  const yaml = fs.readFileSync(yamlFile, "utf8").replace(/\n*$/, "\n");
  next = `${body}${BEGIN}\n${yaml}${END}\n`;
}

if (next === original) {
  console.log(`unchanged: ${file}`);
  process.exit(10);
}

// An uninstall that leaves nothing and had nothing to touch is a no-op.
if (action === "uninstall" && !exists && !next) {
  console.log(`nothing to remove: ${file}`);
  process.exit(10);
}

// Write through the real file: renaming over the symlink would replace the
// link with a plain file and leave the actual profile untouched.
const target = exists ? fs.realpathSync(file) : file;
const mode = exists ? fs.statSync(target).mode : 0o644;
if (backup) fs.copyFileSync(target, backup);
fs.mkdirSync(path.dirname(target), { recursive: true });
const staging = `${target}.tmp-${process.pid}`;
fs.writeFileSync(staging, next, { mode });
fs.chmodSync(staging, mode);
fs.renameSync(staging, target);
// A backup inside the profile would grow without bound across installs.
if (backup) fs.rmSync(backup, { force: true });
console.log(`${action === "install" ? "updated" : "cleaned"}: ${file}`);
