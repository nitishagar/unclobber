// One test per claim the README makes, run against the PACKED package (the
// tarball `npm pack` produces), not the repository bin. A claim that fails must
// be recorded with its repro and marked todo in the report; never deleted.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  ROOT,
  at,
  claudeWriteLog,
  cleanup,
  git,
  initGitRepo,
  iso,
  makeWorkspace,
  parseJson,
  sha256,
  snapshotTree,
  toolResult,
  toolUse,
  writeClaudeSnapshot,
  writeCodexLog,
  writeEditorHistory,
  writeFiles,
} from "./helpers.js";

let PACKED_BIN = null;
let packDir = null;

before(() => {
  packDir = fs.mkdtempSync(path.join(os.tmpdir(), "unclobber-packed-"));
  const pack = spawnSync("npm", ["pack", "--pack-destination", packDir], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, npm_config_cache: path.join(packDir, "npm-cache") },
  });
  assert.equal(pack.status, 0, pack.stderr);
  const tgz = fs.readdirSync(packDir).find((f) => f.endsWith(".tgz"));
  assert.ok(tgz, "npm pack produced no tarball");
  const install = spawnSync("npm", ["install", "--no-audit", "--no-fund", "--prefix", packDir, path.join(packDir, tgz)], {
    encoding: "utf8",
    timeout: 180_000,
  });
  assert.equal(install.status, 0, install.stderr);
  PACKED_BIN = path.join(packDir, "node_modules", "unclobber", "bin", "unclobber.js");
  assert.equal(fs.existsSync(PACKED_BIN), true, "packed bin is missing");
});

after(() => {
  if (packDir) fs.rmSync(packDir, { recursive: true, force: true });
});

function runPacked(ws, args = [], { cwd = ws.project, env = {} } = {}) {
  const r = spawnSync(process.execPath, [PACKED_BIN, ...args], {
    cwd,
    env: { ...ws.env, ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}

function sideFolder(ws) {
  const name = fs.readdirSync(ws.base).find((n) => n.startsWith(path.basename(ws.project) + ".unclobber-"));
  assert.ok(name, "no side folder was created");
  return path.join(ws.base, name);
}

// ---- What it reads: one test per README row --------------------------------

test("What it reads: Claude Code logs (Write/Edit/MultiEdit, Read, Bash)", () => {
  const ws = makeWorkspace();
  try {
    const written = path.join(ws.project, "src/written.ts");
    const read = path.join(ws.project, "src/read.ts");
    const gone = path.join(ws.project, "src/gone.ts");
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: written, content: "one\n" }, 0, ws.project),
      toolResult("w1", "File created successfully", 1, ws.project),
      toolUse("e1", "Edit", { file_path: written, old_string: "one", new_string: "ONE" }, 2, ws.project),
      toolResult("e1", "Edit applied", 3, ws.project),
      toolUse("m1", "MultiEdit", { file_path: written, edits: [{ old_string: "ONE", new_string: "one!" }] }, 4, ws.project),
      toolResult("m1", "Edits applied", 5, ws.project),
      toolUse("r1", "Read", { file_path: read }, 6, ws.project),
      toolResult("r1", "1\tread line\n2\tmore\n", 7, ws.project),
      toolUse("b1", "Bash", { command: `ls ${path.join(ws.project, "src")}` }, 8, ws.project),
      toolResult("b1", "gone.ts\n", 9, ws.project),
      toolUse("b2", "Bash", { command: `rm -rf ${path.join(ws.project, "src")}` }, 10, ws.project),
      toolResult("b2", "", 11, ws.project),
    ]);
    const scan = runPacked(ws, ["--json", ws.project]);
    assert.equal(scan.status, 1, scan.stderr);
    const j = parseJson(scan.stdout);
    const byPath = Object.fromEntries(j.files.map((f) => [f.path, f]));
    assert.equal(byPath["src/written.ts"].status, "Full");
    assert.equal(byPath["src/written.ts"].sha256, sha256("one!\n"));
    assert.match(byPath["src/written.ts"].description, /Claude Write \+ 2 edits/);
    assert.equal(byPath["src/read.ts"].status, "Partial");
    assert.match(byPath["src/read.ts"].description, /Read lines 1-2 only/);
    assert.equal(byPath["src/gone.ts"].status, "Gone");
    assert.match(byPath["src/gone.ts"].description, /ls output/);
    assert.ok(byPath["src/gone.ts"].evidence.some((e) => e.kind === "seen"));
    assert.match(byPath["src/gone.ts"].cause.command, /rm -rf/);
  } finally {
    cleanup(ws);
  }
});

test("What it reads: Claude file-history snapshots", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/history.ts");
    const snap = writeClaudeSnapshot(ws, {
      sessionId: "sess-1",
      timestamp: 20,
      files: [{ path: abs, content: "from history\n", backupFileName: "hist@v1" }],
    });
    claudeWriteLog(ws, [snap]);
    const j = parseJson(runPacked(ws, ["--json", ws.project]).stdout);
    assert.equal(j.counts.full, 1);
    assert.equal(j.files[0].path, "src/history.ts");
    assert.equal(j.files[0].sha256, sha256("from history\n"));
    assert.match(j.files[0].description, /Claude file history/);
    assert.ok(j.files[0].evidence.some((e) => e.source === "claude-file-history" && e.backupFile));
  } finally {
    cleanup(ws);
  }
});

test("What it reads: Codex sessions (apply_patch and shell output)", () => {
  const ws = makeWorkspace();
  try {
    writeCodexLog(ws, [
      { timestamp: iso(0), type: "session_meta", payload: { id: "codex-1", cwd: ws.project } },
      {
        timestamp: iso(1),
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "apply_patch",
          call_id: "c1",
          input: "*** Begin Patch\n*** Add File: src/codex.ts\n+codex line\n*** End Patch\n",
        },
      },
      {
        timestamp: iso(2),
        type: "response_item",
        payload: { type: "function_call", name: "shell", call_id: "c2", arguments: JSON.stringify({ command: "cat src/codex2.ts" }) },
      },
      { timestamp: iso(3), type: "response_item", payload: { type: "function_call_output", call_id: "c2", output: "codex2 line\n" } },
    ]);
    const j = parseJson(runPacked(ws, ["--json", ws.project]).stdout);
    const byPath = Object.fromEntries(j.files.map((f) => [f.path, f]));
    assert.equal(byPath["src/codex.ts"].status, "Full");
    assert.equal(byPath["src/codex.ts"].sha256, sha256("codex line\n"));
    assert.equal(byPath["src/codex2.ts"].status, "Partial");
    assert.match(byPath["src/codex2.ts"].description, /cat output/);
  } finally {
    cleanup(ws);
  }
});

test("What it reads: Git (HEAD, index, reflog reset, stash, worktree)", () => {
  const ws = makeWorkspace();
  try {
    // The path is also named by the agent's ls output: a sibling-worktree copy
    // counts only with other evidence that the path existed in this project.
    claudeWriteLog(ws, [
      toolUse("l1", "Bash", { command: "ls" }, 0, ws.project),
      toolResult("l1", "worktree-copy.txt\n", 1, ws.project),
    ]);
    initGitRepo(ws.project);
    writeFiles(ws.project, { "head.txt": "from head\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-qm", "one"]);
    writeFiles(ws.project, { "resetme.txt": "from reset\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-qm", "two"]);
    git(ws.project, ["reset", "-q", "--hard", "HEAD~1"]); // drops resetme.txt; the reflog reset names it

    fs.rmSync(path.join(ws.project, "head.txt"));

    writeFiles(ws.project, { "indexed.txt": "from index\n" });
    git(ws.project, ["add", "indexed.txt"]);
    fs.rmSync(path.join(ws.project, "indexed.txt"));

    writeFiles(ws.project, { "stashed.txt": "from stash\n" });
    git(ws.project, ["add", "stashed.txt"]);
    git(ws.project, ["stash", "push", "-q", "--", "stashed.txt"]);

    const wt = path.join(ws.base, "sibling-worktree");
    git(ws.project, ["worktree", "add", "-q", wt, "-b", "wt-branch"]);
    writeFiles(wt, { "worktree-copy.txt": "from worktree\n", "worktree-only.txt": "no evidence in the project\n" });

    const j = parseJson(runPacked(ws, ["--json", ws.project]).stdout);
    const byPath = Object.fromEntries(j.files.map((f) => [f.path, f]));
    const sources = (p) => (byPath[p]?.evidence || []).map((e) => e.source);
    assert.ok(sources("head.txt").includes("git-head"), "HEAD");
    assert.ok(sources("indexed.txt").includes("git-index"), "index");
    assert.ok(sources("resetme.txt").includes("git-reflog"), "reflog reset");
    assert.match(byPath["resetme.txt"].description, /reflog reset/);
    assert.ok(sources("stashed.txt").includes("git-stash"), "stash");
    assert.equal(byPath["worktree-copy.txt"].status, "Full");
    assert.ok(sources("worktree-copy.txt").includes("git-worktree"), "worktree");
    assert.equal(byPath["worktree-only.txt"], undefined, "a sibling copy alone is not evidence the path existed here");
  } finally {
    cleanup(ws);
  }
});

test("What it reads: Git unnamed loose objects outside totals", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    writeFiles(ws.project, { "kept.txt": "kept\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-qm", "one"]);
    const loose = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: ws.project, input: "loose object\n", encoding: "utf8" });
    assert.equal(loose.status, 0);
    const j = parseJson(runPacked(ws, ["--json", ws.project]).stdout);
    assert.equal(j.unnamedGitObjects.length, 1);
    assert.equal(j.unnamedGitObjects[0].sha, loose.stdout.trim());
    assert.equal(j.unnamedGitObjects[0].type, "blob");
  } finally {
    cleanup(ws);
  }
});

test("What it reads: VS Code / Cursor local history", () => {
  const ws = makeWorkspace();
  try {
    const code = path.join(ws.project, "src/code.ts");
    const cursor = path.join(ws.project, "src/cursor.ts");
    writeEditorHistory(ws, { editor: "Code", resourcePath: code, entries: [{ id: "a1", timestamp: at(5), content: "vscode v1\n" }] });
    writeEditorHistory(ws, { editor: "Cursor", resourcePath: cursor, entries: [{ id: "c1", timestamp: at(6), content: "cursor v1\n" }] });
    const j = parseJson(runPacked(ws, ["--json", ws.project]).stdout);
    const byPath = Object.fromEntries(j.files.map((f) => [f.path, f]));
    assert.equal(byPath["src/code.ts"].sha256, sha256("vscode v1\n"));
    assert.ok(byPath["src/code.ts"].evidence.some((e) => e.source === "vscode-history"));
    assert.equal(byPath["src/cursor.ts"].sha256, sha256("cursor v1\n"));
    assert.ok(byPath["src/cursor.ts"].evidence.some((e) => e.source === "cursor-history"));
  } finally {
    cleanup(ws);
  }
});

test("What it reads: Shell history gives a possible cause only, never content", () => {
  const ws = makeWorkspace();
  try {
    claudeWriteLog(ws, [
      toolUse("b1", "Bash", { command: "ls src" }, 0, ws.project),
      toolResult("b1", "gone.ts\n", 1, ws.project),
    ]);
    fs.writeFileSync(ws.env.HISTFILE, `rm -rf ${path.join(ws.project, "src")}\n`);
    const human = runPacked(ws, [ws.project]);
    assert.equal(human.status, 1);
    assert.match(human.stdout, /Possible cause: rm -rf/);
    const j = parseJson(runPacked(ws, ["--json", ws.project]).stdout);
    assert.equal(j.topCause.source, "shell-history");
    assert.match(j.topCause.command, /rm -rf/);
    for (const f of j.files) {
      for (const e of f.evidence) {
        if (e.source === "shell-history") assert.equal(e.sha256, null, "shell history must never supply content");
      }
    }
  } finally {
    cleanup(ws);
  }
});

// ---- New README statements -------------------------------------------------

test("A rename is not a loss: mv reports the destination with the source content", () => {
  const ws = makeWorkspace();
  try {
    const oldPath = path.join(ws.project, "src/old.ts");
    const newPath = path.join(ws.project, "src/new.ts");
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: oldPath, content: "renamed content\n" }, 0, ws.project),
      toolResult("w1", "ok", 1, ws.project),
      toolUse("b1", "Bash", { command: `mv ${oldPath} ${newPath}` }, 2, ws.project),
      toolResult("b1", "", 3, ws.project),
    ]);
    writeFiles(ws.project, { "src/new.ts": "renamed content\n" });
    const existing = parseJson(runPacked(ws, ["--json", ws.project]).stdout);
    assert.equal(existing.counts.lost, 0, "the source is not listed when the destination exists");

    fs.rmSync(newPath);
    const missing = parseJson(runPacked(ws, ["--json", ws.project]).stdout);
    assert.deepEqual(missing.files.map((f) => f.path), ["src/new.ts"]);
    assert.equal(missing.files[0].sha256, sha256("renamed content\n"));
    assert.match(missing.files[0].description, /rename from .*src\/old\.ts/);
  } finally {
    cleanup(ws);
  }
});

test("A later change that was not captured is Partial", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/changed.ts");
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: abs, content: "a\nb\n" }, 0, ws.project),
      toolResult("w1", "ok", 1, ws.project),
      toolUse("b1", "Bash", { command: `sed -i 's/a/A/' ${abs}` }, 2, ws.project),
      toolResult("b1", "", 3, ws.project),
    ]);
    const j = parseJson(runPacked(ws, ["--json", ws.project]).stdout);
    assert.equal(j.files[0].status, "Partial");
    assert.match(j.files[0].description, /later change was not captured/);
  } finally {
    cleanup(ws);
  }
});

test("Git binary copies are restored byte-exact", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    const original = Buffer.from([0, 1, 2, 3, 255, 254, 10, 13, 0, 128, 200, 7]);
    fs.writeFileSync(path.join(ws.project, "binary.bin"), original);
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-qm", "binary"]);
    fs.rmSync(path.join(ws.project, "binary.bin"));
    const j = parseJson(runPacked(ws, ["--json", ws.project]).stdout);
    assert.equal(j.files[0].status, "Full");
    const out = path.join(ws.base, "binary-out");
    const r = runPacked(ws, ["restore", "--out", out]);
    assert.equal(r.status, 0, r.stderr);
    const restored = fs.readFileSync(path.join(out, "binary.bin"));
    assert.deepEqual(restored, original);
    assert.equal(sha256(restored), sha256(original));
  } finally {
    cleanup(ws);
  }
});

test("A recovered file named RECOVERY.md gets the manifest a free name", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "RECOVERY.md");
    claudeWriteLog(ws, [toolUse("w1", "Write", { file_path: abs, content: "recovered file\n" }, 0, ws.project)]);
    const out = path.join(ws.base, "manifest-out");
    const r = runPacked(ws, ["restore", "--out", out]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(path.join(out, "RECOVERY.md"), "utf8"), "recovered file\n");
    assert.match(r.stdout, /Recovery notes: .*RECOVERY\.unclobber\.md/);
    assert.match(fs.readFileSync(path.join(out, "RECOVERY.unclobber.md"), "utf8"), /RECOVERY\.md \| Full/);
  } finally {
    cleanup(ws);
  }
});

test("Git copies are restored as stored, without autocrlf conversion", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    git(ws.project, ["config", "core.autocrlf", "true"]);
    writeFiles(ws.project, { "crlf.txt": "a\nb\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-qm", "one"]);
    fs.rmSync(path.join(ws.project, "crlf.txt"));
    git(ws.project, ["checkout", "--", "crlf.txt"]);
    assert.equal(fs.readFileSync(path.join(ws.project, "crlf.txt"), "utf8"), "a\r\nb\r\n", "worktree is converted");
    fs.rmSync(path.join(ws.project, "crlf.txt"));
    const out = path.join(ws.base, "autocrlf-out");
    assert.equal(runPacked(ws, ["restore", "--out", out]).status, 0);
    assert.equal(fs.readFileSync(path.join(out, "crlf.txt"), "utf8"), "a\nb\n", "stored blob bytes are restored");
  } finally {
    cleanup(ws);
  }
});

// ---- Quick start commands --------------------------------------------------

test("Quick start: every CLI form shown in README, --help, SKILL.md and the site runs", () => {
  const ws = makeWorkspace();
  try {
    const auth = path.join(ws.project, "src/auth.ts");
    const db = path.join(ws.project, "src/db.ts");
    const notes = path.join(ws.project, "src/notes.ts");
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: auth, content: "auth v1\n" }, 0, ws.project),
      toolResult("w1", "ok", 1, ws.project),
      toolUse("w2", "Write", { file_path: db, content: "db v1\n" }, 2, ws.project),
      toolResult("w2", "ok", 3, ws.project),
      toolUse("r1", "Read", { file_path: notes }, 4, ws.project),
      toolResult("r1", "1\tnotes fragment\n", 5, ws.project),
    ]);
    const help = runPacked(ws, ["--help"]);
    assert.equal(help.status, 0);
    for (const form of ["unclobber [dir]", "unclobber show <path>", "unclobber restore [path...]", "--out <new-dir>", "--include-partial", "--since", "--session", "--json", "-h, --help", "-v, --version"]) {
      assert.ok(help.stdout.includes(form), `--help must document ${form}`);
    }
    assert.equal(runPacked(ws, ["-h"]).status, 0);
    assert.equal(runPacked(ws, ["-v"]).status, 0);
    assert.match(runPacked(ws, ["--version"]).stdout, /^unclobber \d+\.\d+\.\d+$/m);

    const bare = runPacked(ws, [], { cwd: ws.project }); // README: npx unclobber
    assert.equal(bare.status, 1);
    assert.match(bare.stdout, /3 files lost\. 2 recoverable, 1 partial, 0 gone\./);
    const withDir = runPacked(ws, [ws.project]); // README: npx unclobber [dir]
    assert.equal(withDir.status, 1);

    const json = runPacked(ws, ["--json"]); // README/--help/SKILL: npx unclobber --json
    assert.equal(json.status, 1);
    assert.equal(parseJson(json.stdout).counts.lost, 3);
    const since = runPacked(ws, ["--json", "--since", iso(-1)]);
    assert.equal(since.status, 1, "a past --since keeps every event");
    const session = runPacked(ws, ["--json", "--session", "sess-1"]);
    assert.equal(session.status, 1);

    const show = runPacked(ws, ["show", "src/auth.ts"]); // README/SKILL/site
    assert.equal(show.status, 0);
    assert.match(show.stdout, /src\/auth\.ts — Full/);

    const restore = runPacked(ws, ["restore"]); // README/SKILL/site
    assert.equal(restore.status, 1, "the Partial file is reported, not silently dropped");
    assert.match(restore.stdout, /NOT RESTORED src\/notes\.ts: partial \(use --include-partial\)/);
    const side = sideFolder(ws);
    assert.equal(fs.existsSync(path.join(side, "src/auth.ts")), true);
    assert.equal(fs.existsSync(path.join(side, "src/notes.ts")), false);

    const partialOut = path.join(ws.base, "partial-out");
    const partial = runPacked(ws, ["restore", "--include-partial", "--out", partialOut]); // README: --include-partial / --out
    assert.equal(partial.status, 0);
    assert.equal(fs.existsSync(path.join(partialOut, "src/notes.ts.partial")), true);

    const relOut = runPacked(ws, ["restore", "--out", "../recovered"]); // site: restore --out ../recovered
    assert.equal(relOut.status, 1);
    assert.equal(fs.existsSync(path.join(ws.base, "recovered", "src/auth.ts")), true);

    const diff = spawnSync("diff", ["-r", ws.project, side], { encoding: "utf8" });
    assert.equal(diff.error, undefined, "diff must be installed for this check");
    assert.notEqual(diff.status, 2, "diff -r (README/site) must run"); // 0 = same, 1 = differences
  } finally {
    cleanup(ws);
  }
});

// ---- Labels and commands ---------------------------------------------------

function threeLabelWorkspace() {
  const ws = makeWorkspace();
  const full = path.join(ws.project, "src/full.ts");
  const partial = path.join(ws.project, "src/partial.ts");
  claudeWriteLog(ws, [
    toolUse("w1", "Write", { file_path: full, content: "full content\n" }, 0, ws.project),
    toolResult("w1", "ok", 1, ws.project),
    toolUse("r1", "Read", { file_path: partial }, 2, ws.project),
    toolResult("r1", "1\tread only\n", 3, ws.project),
    toolUse("b1", "Bash", { command: "ls src" }, 4, ws.project),
    toolResult("b1", "gone.ts\n", 5, ws.project),
  ]);
  return ws;
}

test("Labels: FULL, PARTIAL and GONE are reported as documented", () => {
  const ws = threeLabelWorkspace();
  try {
    const human = runPacked(ws, [ws.project]);
    assert.equal(human.status, 1);
    assert.match(human.stdout, /3 files lost\. 1 recoverable, 1 partial, 1 gone\./);
    assert.match(human.stdout, /FULL\s+src\/full\.ts/);
    assert.match(human.stdout, /PARTIAL\s+src\/partial\.ts/);
    assert.match(human.stdout, /GONE\s+src\/gone\.ts/);
    const j = parseJson(runPacked(ws, ["--json", ws.project]).stdout);
    assert.deepEqual(j.counts, { lost: 3, full: 1, partial: 1, gone: 1 });
  } finally {
    cleanup(ws);
  }
});

test("show: versions, sources and evidence for one file", () => {
  const ws = threeLabelWorkspace();
  try {
    const ok = runPacked(ws, ["show", "src/full.ts"]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /src\/full\.ts — Full/);
    assert.match(ok.stdout, /SHA-256: [0-9a-f]{64}/);
    assert.match(ok.stdout, /Evidence:/);
    assert.match(ok.stdout, /Claude Code/);
    assert.doesNotMatch(ok.stdout, /full content/);
    const unknown = runPacked(ws, ["show", "src/nope.ts"]);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stdout, /No lost versions found/);
  } finally {
    cleanup(ws);
  }
});

test("restore: copies Full files into a new side folder and writes RECOVERY.md", () => {
  const ws = threeLabelWorkspace();
  try {
    const before = snapshotTree(ws.project);
    const r = runPacked(ws, ["restore"]);
    assert.equal(r.status, 1, r.stderr); // partial and gone are reported as skipped
    assert.match(r.stdout, /NOT RESTORED src\/partial\.ts: partial \(use --include-partial\)/);
    assert.match(r.stdout, /NOT RESTORED src\/gone\.ts: gone/);
    const out = sideFolder(ws);
    assert.equal(fs.readFileSync(path.join(out, "src/full.ts"), "utf8"), "full content\n");
    assert.equal(fs.existsSync(path.join(out, "src/partial.ts")), false);
    assert.match(fs.readFileSync(path.join(out, "RECOVERY.md"), "utf8"), /src\/full\.ts/);
    assert.deepEqual(snapshotTree(ws.project), before, "restore must not touch the project");
  } finally {
    cleanup(ws);
  }
});

test("--out: chooses the folder, refuses an existing one and a path inside the project", () => {
  const ws = threeLabelWorkspace();
  try {
    const out = path.join(ws.base, "chosen");
    const first = runPacked(ws, ["restore", "src/full.ts", "--out", out]);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(fs.readFileSync(path.join(out, "src/full.ts"), "utf8"), "full content\n");
    const again = runPacked(ws, ["restore", "src/full.ts", "--out", out]);
    assert.equal(again.status, 2);
    assert.match(again.stderr, /refusing to overwrite existing output directory/);
    const inside = runPacked(ws, ["restore", "src/full.ts", "--out", path.join(ws.project, "rec")]);
    assert.equal(inside.status, 2);
    assert.match(inside.stderr, /refusing output directory inside the project/);
    assert.equal(fs.existsSync(path.join(ws.project, "rec")), false);
  } finally {
    cleanup(ws);
  }
});

test("--include-partial: writes Partial files as <file>.partial", () => {
  const ws = threeLabelWorkspace();
  try {
    const out = path.join(ws.base, "with-partial");
    const r = runPacked(ws, ["restore", "--include-partial", "--out", out]);
    assert.equal(r.status, 1, r.stderr); // Gone is still skipped
    assert.equal(fs.readFileSync(path.join(out, "src/partial.ts.partial"), "utf8"), "read only");
    assert.match(fs.readFileSync(path.join(out, "RECOVERY.md"), "utf8"), /partial\.ts\.partial \| Partial/);
  } finally {
    cleanup(ws);
  }
});

test("--since: limits events by ISO time and accepts a relative duration", () => {
  const ws = makeWorkspace();
  try {
    const early = path.join(ws.project, "src/early.ts");
    const late = path.join(ws.project, "src/late.ts");
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: early, content: "early\n" }, 0, ws.project),
      toolUse("w2", "Write", { file_path: late, content: "late\n" }, 100, ws.project),
    ]);
    const filtered = parseJson(runPacked(ws, ["--json", "--since", iso(50), ws.project]).stdout);
    assert.deepEqual(filtered.files.map((f) => f.path), ["src/late.ts"]);
    const relative = runPacked(ws, ["--json", "--since", "100000d", ws.project]);
    assert.equal(relative.status, 0, relative.stderr);
    assert.equal(parseJson(relative.stdout).files.length, 2);
  } finally {
    cleanup(ws);
  }
});

test("--session: limits the scan to matching Claude/Codex sessions", () => {
  const ws = makeWorkspace();
  try {
    const one = path.join(ws.project, "src/one.ts");
    const two = path.join(ws.project, "src/two.ts");
    claudeWriteLog(ws, [toolUse("w1", "Write", { file_path: one, content: "one\n" }, 0, ws.project)], { sessionId: "sess-one" });
    claudeWriteLog(ws, [toolUse("w2", "Write", { file_path: two, content: "two\n" }, 10, ws.project)], { sessionId: "sess-two" });
    const j = parseJson(runPacked(ws, ["--json", "--session", "sess-two", ws.project]).stdout);
    assert.deepEqual(j.files.map((f) => f.path), ["src/two.ts"]);
  } finally {
    cleanup(ws);
  }
});

test("--json: machine-readable report that never includes file contents", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/secret.ts");
    claudeWriteLog(ws, [toolUse("w1", "Write", { file_path: abs, content: "SECRET-CONTENT\n" }, 0, ws.project)]);
    const r = runPacked(ws, ["--json", ws.project]);
    assert.equal(r.status, 0);
    const j = parseJson(r.stdout);
    assert.equal(j.tool, "unclobber");
    assert.match(j.version, /^\d+\.\d+\.\d+$/);
    assert.equal(j.counts.full, 1);
    assert.equal(j.files[0].sha256, sha256("SECRET-CONTENT\n"));
    assert.doesNotMatch(r.stdout, /SECRET-CONTENT/);
  } finally {
    cleanup(ws);
  }
});

test("Exit codes: 0 nothing lost or all Full, 1 Partial/Gone, 2 error", () => {
  const ws = makeWorkspace();
  try {
    assert.equal(runPacked(ws, [ws.project]).status, 0);
    const full = path.join(ws.project, "src/full.ts");
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: full, content: "full\n" }, 0, ws.project),
      toolUse("r1", "Read", { file_path: path.join(ws.project, "src/partial.ts") }, 1, ws.project),
      toolResult("r1", "1\tpart\n", 2, ws.project),
    ]);
    assert.equal(runPacked(ws, ["--json", ws.project]).status, 1);
    assert.equal(runPacked(ws, ["--wat"]).status, 2);
    assert.equal(runPacked(ws, [path.join(ws.base, "nope")]).status, 2);
    assert.equal(runPacked(ws, ["show", "src/nope.ts"]).status, 1);
  } finally {
    cleanup(ws);
  }
});

test("Restore modes: directory 0700 and files 0600", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "deep/nested/file.ts");
    claudeWriteLog(ws, [toolUse("w1", "Write", { file_path: abs, content: "nested\n" }, 0, ws.project)]);
    const out = path.join(ws.base, "modes");
    assert.equal(runPacked(ws, ["restore", "--out", out]).status, 0);
    assert.equal(fs.statSync(out).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(out, "deep")).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(out, "deep/nested")).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(out, "deep/nested/file.ts")).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(out, "RECOVERY.md")).mode & 0o777, 0o600);
  } finally {
    cleanup(ws);
  }
});

test("RECOVERY.md: carries the verified SHA-256 of every restored copy", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/hashed.ts");
    claudeWriteLog(ws, [toolUse("w1", "Write", { file_path: abs, content: "hash me\n" }, 0, ws.project)]);
    const out = path.join(ws.base, "hashes");
    assert.equal(runPacked(ws, ["restore", "--out", out]).status, 0);
    const expected = sha256("hash me\n");
    const notes = fs.readFileSync(path.join(out, "RECOVERY.md"), "utf8");
    assert.match(notes, new RegExp(expected));
    assert.equal(sha256(fs.readFileSync(path.join(out, "src/hashed.ts"), "utf8")), expected);
  } finally {
    cleanup(ws);
  }
});

test("The project is unchanged by scan, show and restore", () => {
  const ws = threeLabelWorkspace();
  try {
    const projectBefore = snapshotTree(ws.project);
    const homeBefore = snapshotTree(ws.home);
    runPacked(ws, [ws.project]);
    runPacked(ws, ["show", "src/full.ts"]);
    runPacked(ws, ["restore", "--include-partial", "--out", path.join(ws.base, "untouched-check")]);
    assert.deepEqual(snapshotTree(ws.project), projectBefore);
    assert.deepEqual(snapshotTree(ws.home), homeBefore);
  } finally {
    cleanup(ws);
  }
});
