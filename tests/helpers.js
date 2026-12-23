import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const BIN = path.join(ROOT, "bin", "unclobber.js");
export const BASE_TIME = Date.parse("2026-12-23T10:00:00.000Z");

export function at(seconds) {
  return BASE_TIME + seconds * 1000;
}
export function iso(seconds) {
  return new Date(at(seconds)).toISOString();
}
export function sha256(s) {
  return crypto.createHash("sha256").update(s).digest("hex");
}

export function makeWorkspace() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "unclobber-test-"));
  const home = path.join(base, "home");
  const project = path.join(base, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    CODEX_HOME: path.join(home, ".codex"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    HISTFILE: path.join(home, ".bash_history"),
    GIT_CONFIG_GLOBAL: path.join(base, "gitconfig-none"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  return { base, home, project, env };
}

export function cleanup(ws) {
  fs.rmSync(ws.base, { recursive: true, force: true });
}

export function runCli(ws, args = [], { cwd = ws.project, env = {} } = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env: { ...ws.env, ...env },
    encoding: "utf8",
    timeout: 30000,
  });
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}

export function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

export function claudeProjectDir(ws, target = ws.project, sessionId = "sess-1") {
  const slug = target.replace(/\//g, "-");
  const dir = path.join(ws.env.CLAUDE_CONFIG_DIR, "projects", slug);
  fs.mkdirSync(dir, { recursive: true });
  return { dir, file: path.join(dir, `${sessionId}.jsonl`) };
}

export function claudeWriteLog(ws, lines, { sessionId = "sess-1", target = ws.project } = {}) {
  const { file } = claudeProjectDir(ws, target, sessionId);
  const out = lines.map((l) => JSON.stringify({ sessionId, cwd: target, ...l })).join("\n") + "\n";
  fs.writeFileSync(file, out);
  return file;
}

export function toolUse(id, name, input, ts, cwd) {
  return {
    type: "assistant",
    timestamp: iso(ts),
    cwd,
    message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
  };
}

export function toolResult(id, content, ts, cwd) {
  return {
    type: "user",
    timestamp: iso(ts),
    cwd,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] },
  };
}

export function writeClaudeSnapshot(ws, {
  sessionId = "sess-1",
  timestamp,
  files,
  target = ws.project,
}) {
  const dir = path.join(ws.env.CLAUDE_CONFIG_DIR, "file-history", sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const backups = {};
  let n = 1;
  for (const f of files) {
    const backupFileName = f.backupFileName || `backup${n++}@v1`;
    fs.writeFileSync(path.join(dir, backupFileName), f.content);
    const abs = path.isAbsolute(f.path) ? f.path : path.join(target, f.path);
    const realParentDir = f.realParentDir || path.dirname(abs);
    backups[f.key || path.basename(abs)] = {
      backupFileName,
      version: 1,
      backupTime: iso(f.backupTime ?? timestamp),
      realParentDir,
    };
  }
  return {
    type: "file-history-snapshot",
    timestamp: iso(timestamp),
    cwd: target,
    snapshot: { trackedFileBackups: backups, timestamp: iso(timestamp) },
  };
}

export function writeCodexLog(ws, lines, { sessionId = "codex-1", date = "2026/12/23" } = {}) {
  const dir = path.join(ws.env.CODEX_HOME, "sessions", date);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-12-23T10-00-00-${sessionId}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return file;
}

export function writeEditorHistory(ws, {
  editor = "Code",
  resourcePath,
  entries,
}) {
  const root = path.join(ws.env.XDG_CONFIG_HOME, editor, "User", "History", "entry-" + entries.length + "-" + Math.random().toString(16).slice(2, 8));
  fs.mkdirSync(root, { recursive: true });
  const record = {
    version: 1,
    resource: pathToFileURL(resourcePath).href,
    entries: entries.map((e) => ({ id: e.id, timestamp: e.timestamp, ...(e.source ? { source: e.source } : {}) })),
  };
  fs.writeFileSync(path.join(root, "entries.json"), JSON.stringify(record));
  for (const e of entries) fs.writeFileSync(path.join(root, e.id), e.content);
  return root;
}

export function snapshotTree(root) {
  const out = {};
  if (!fs.existsSync(root)) return out;
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(root, full);
      if (ent.isSymbolicLink()) out[rel] = "symlink:" + fs.readlinkSync(full);
      else if (ent.isDirectory()) {
        out[rel + "/"] = "dir";
        walk(full);
      } else if (ent.isFile()) {
        const st = fs.statSync(full);
        out[rel] = `${st.mode & 0o777}:${sha256(fs.readFileSync(full))}`;
      }
    }
  };
  walk(root);
  return out;
}

export function git(cwd, args, { allowFail = false } = {}) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
  if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r;
}

export function initGitRepo(dir) {
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
}

export function parseJson(stdout) {
  return JSON.parse(stdout);
}
