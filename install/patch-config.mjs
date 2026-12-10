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
// Exit codes: 0 changed, 10 unchanged, 1 usage/IO error.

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

function stripBlock(text) {
  const lines = text.split("\n");
  const out = [];
  let inside = false;
  for (const line of lines) {
    if (line.startsWith(BEGIN)) {
      inside = true;
      continue;
    }
    if (line.startsWith(END)) {
      inside = false;
      continue;
    }
    if (!inside) out.push(line);
  }
  return out.join("\n");
}

function trimTrailing(text) {
  return text.replace(/[ \t]+$/gm, "").replace(/\n{3,}$/g, "\n\n");
}

let body = stripBlock(original);
// A pristine profile file is exactly `[]`; drop it so the block can take over.
if (body.trim() === "[]") body = "";
body = trimTrailing(body);
if (body.trim()) body = body.replace(/\n*$/, "\n");

let next;
if (action === "uninstall") {
  next = body;
  if (!next.trim()) next = "[]\n";
} else {
  const yaml = fs.readFileSync(yamlFile, "utf8").replace(/\n*$/, "\n");
  next = `${body}${BEGIN}\n${yaml}${END}\n`;
}

if (next === original) {
  console.log(`unchanged: ${file}`);
  process.exit(10);
}

if (backup) fs.copyFileSync(file, backup);
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, next);
console.log(`${action === "install" ? "updated" : "cleaned"}: ${file}${backup ? ` (backup: ${backup})` : ""}`);
