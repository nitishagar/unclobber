import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  at,
  cleanup,
  claudeWriteLog,
  makeWorkspace,
  parseJson,
  runCli,
  sha256,
  snapshotTree,
  toolResult,
  toolUse,
  writeClaudeSnapshot,
  writeFiles,
} from "./helpers.js";

test("Claude Code: Write + Edit + snapshot, rm cause, scan/restore/show/exit codes", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/app.js");
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: abs, content: "line1\nline2\n" }, 0, ws.project),
      toolResult("w1", "File created successfully", 1, ws.project),
      toolUse("e1", "Edit", { file_path: abs, old_string: "line2", new_string: "changed" }, 30, ws.project),
      toolResult("e1", "Edit applied", 31, ws.project),
      toolUse("e2", "Edit", { file_path: abs, old_string: "line1", new_string: "LINE1" }, 40, ws.project),
      toolResult("e2", "Edit applied", 41, ws.project),
      writeClaudeSnapshot(ws, { sessionId: "sess-1", timestamp: 35, files: [{ path: abs, content: "line1\nchanged\n", backupFileName: "snap@v2" }] }),
      toolUse("b1", "Bash", { command: `rm -rf ${path.join(ws.project, "src")}` }, 120, ws.project),
      toolResult("b1", "", 121, ws.project),
    ]);
    const beforeTree = snapshotTree(ws.base);

    const scan = runCli(ws, ["--json", ws.project]);
    assert.equal(scan.status, 0);
    const j = parseJson(scan.stdout);
    assert.equal(j.counts.lost, 1);
    assert.equal(j.counts.full, 1);
    assert.equal(j.files[0].path, "src/app.js");
    assert.equal(j.files[0].status, "Full");
    assert.match(j.files[0].description, /Claude Write \+ 2 edits|Claude file history/);
    assert.equal(j.files[0].sha256, sha256("LINE1\nchanged\n"));
    assert.match(j.files[0].cause.command, /rm -rf/);
    assert.equal(j.files[0].cause.sourceLabel, "Claude Code");
    assert.equal(j.files[0].cause.session, "sess-1");
    assert.equal(j.files[0].evidence.some((e) => e.file && e.line > 0 && e.timestamp), true);
    assert.ok(!scan.stdout.includes("LINE1"), "report must not include file content");
    assert.ok(!scan.stdout.includes("line1"), "report must not include file content");

    const human = runCli(ws, [ws.project]);
    assert.equal(human.status, 0);
    assert.match(human.stdout, /1 file lost\. 1 recoverable, 0 partial, 0 gone\./);
    assert.match(human.stdout, /FULL\s+src\/app\.js/);
    assert.match(human.stdout, /Likely cause: rm -rf/);
    assert.match(human.stdout, /Nothing was changed\./);
    assert.ok(!human.stdout.includes("LINE1"));
    assert.deepEqual(snapshotTree(ws.base), beforeTree, "scan must not modify files, logs or history");

    const show = runCli(ws, ["show", "src/app.js"]);
    assert.equal(show.status, 0);
    assert.match(show.stdout, /src\/app\.js — Full/);
    assert.match(show.stdout, /Claude file history|Claude Edit/);
    assert.match(show.stdout, /Evidence:/);
    assert.ok(!show.stdout.includes("LINE1"));

    const out = path.join(ws.base, "recovered");
    const restore = runCli(ws, ["restore", "--out", out]);
    assert.equal(restore.status, 0, restore.stderr);
    const restoredPath = path.join(out, "src/app.js");
    assert.equal(fs.readFileSync(restoredPath, "utf8"), "LINE1\nchanged\n");
    assert.equal(fs.statSync(restoredPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(out).mode & 0o777, 0o700);
    const notes = fs.readFileSync(path.join(out, "RECOVERY.md"), "utf8");
    assert.match(notes, /src\/app\.js/);
    assert.match(notes, new RegExp(sha256("LINE1\nchanged\n")));
    assert.ok(!notes.includes("LINE1"));
    assert.equal(fs.existsSync(abs), false, "project must stay untouched");
    assert.match(restore.stdout, /Restored 1 file/);

    const second = runCli(ws, ["restore", "--out", out]);
    assert.equal(second.status, 2);
    assert.match(second.stderr, /existing output directory|already exists/);

    const inside = runCli(ws, ["restore", "--out", path.join(ws.project, "out")]);
    assert.equal(inside.status, 2);
    assert.match(inside.stderr, /inside the project/);
    assert.equal(fs.existsSync(path.join(ws.project, "out")), false);
  } finally {
    cleanup(ws);
  }
});

test("Claude Code: file-history snapshot alone recovers a deleted file", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/from-snapshot.ts");
    claudeWriteLog(ws, [
      writeClaudeSnapshot(ws, { sessionId: "sess-snap", timestamp: 10, files: [{ path: abs, content: "export const snap = true;\n", backupFileName: "abc@v1" }] }),
    ], { sessionId: "sess-snap" });
    const scan = runCli(ws, ["--json", ws.project]);
    assert.equal(scan.status, 0);
    const j = parseJson(scan.stdout);
    assert.equal(j.files.length, 1);
    assert.equal(j.files[0].path, "src/from-snapshot.ts");
    assert.equal(j.files[0].status, "Full");
    assert.equal(j.files[0].sha256, sha256("export const snap = true;\n"));
    assert.equal(j.files[0].evidence.some((e) => e.source === "claude-file-history"), true);

    const out = path.join(ws.base, "out-snap");
    const res = runCli(ws, ["restore", "--out", out]);
    assert.equal(res.status, 0);
    assert.equal(fs.readFileSync(path.join(out, "src/from-snapshot.ts"), "utf8"), "export const snap = true;\n");
  } finally {
    cleanup(ws);
  }
});

test("Claude Code: partial Read and Gone from ls output, partial restore flag and exit codes", () => {
  const ws = makeWorkspace();
  try {
    const readPath = path.join(ws.project, "src/readme.md");
    const gonePath = path.join(ws.project, "src/lost.ts");
    claudeWriteLog(ws, [
      toolUse("r1", "Read", { file_path: readPath }, 0, ws.project),
      toolResult("r1", "1\thello\n2\tworld\n", 1, ws.project),
      toolUse("b1", "Bash", { command: "ls -la src" }, 20, ws.project),
      toolResult("b1", "-rw-r--r-- 1 nitish nitish 10 Dec 23 10:00 lost.ts\n", 21, ws.project),
    ]);
    const scan = runCli(ws, ["--json", ws.project]);
    assert.equal(scan.status, 1);
    const j = parseJson(scan.stdout);
    assert.equal(j.counts.lost, 2);
    assert.equal(j.counts.partial, 1);
    assert.equal(j.counts.gone, 1);
    const partial = j.files.find((f) => f.path === "src/readme.md");
    const gone = j.files.find((f) => f.path === "src/lost.ts");
    assert.equal(partial.status, "Partial");
    assert.match(partial.description, /Read lines 1-2 only/);
    assert.equal(partial.sha256, sha256("hello\nworld"));
    assert.equal(gone.status, "Gone");
    assert.equal(gone.sha256, null);
    assert.match(gone.description, /seen in ls output only/);

    const noPartial = runCli(ws, ["restore", "--out", path.join(ws.base, "only-full")]);
    assert.equal(noPartial.status, 1);
    assert.match(noPartial.stdout, /Nothing to restore/);
    assert.match(noPartial.stdout, /SKIPPED src\/readme\.md: partial/);
    assert.equal(fs.existsSync(path.join(ws.base, "only-full")), false);

    const out = path.join(ws.base, "partial-out");
    const partialRestore = runCli(ws, ["restore", "--include-partial", "--out", out]);
    assert.equal(partialRestore.status, 1);
    assert.match(partialRestore.stdout, /Restored 1 of 2 lost files/);
    assert.match(partialRestore.stdout, /NOT RESTORED src\/lost\.ts: gone/);
    assert.equal(fs.readFileSync(path.join(out, "src/readme.md.partial"), "utf8"), "hello\nworld");
    assert.equal(fs.existsSync(path.join(out, "src/lost.ts")), false);
    const notes = fs.readFileSync(path.join(out, "RECOVERY.md"), "utf8");
    assert.match(notes, /src\/readme\.md\.partial \| Partial/);

    const showGone = runCli(ws, ["show", "src/lost.ts"]);
    assert.equal(showGone.status, 1);
    assert.match(showGone.stdout, /Gone/);
  } finally {
    cleanup(ws);
  }
});

test("Claude Code: an existing file overwritten by a later Write is reported and restored without touching disk", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/config.ts");
    writeFiles(ws.project, { "src/config.ts": "new value\n" });
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: abs, content: "old value\n" }, 0, ws.project),
      toolUse("w2", "Write", { file_path: abs, content: "new value\n" }, 30, ws.project),
    ]);
    const scan = runCli(ws, ["--json", ws.project]);
    assert.equal(scan.status, 0);
    const j = parseJson(scan.stdout);
    assert.equal(j.files.length, 1);
    assert.equal(j.files[0].path, "src/config.ts");
    assert.equal(j.files[0].lostKind, "overwritten");
    assert.equal(j.files[0].status, "Full");
    assert.equal(j.files[0].sha256, sha256("old value\n"));
    assert.equal(j.files[0].cause.type, "write");
    assert.match(j.files[0].cause.command, /Write src\/config\.ts/);
    const out = path.join(ws.base, "overwrite-out");
    const res = runCli(ws, ["restore", "--out", out]);
    assert.equal(res.status, 0);
    assert.equal(fs.readFileSync(path.join(out, "src/config.ts"), "utf8"), "old value\n");
    assert.equal(fs.readFileSync(abs, "utf8"), "new value\n");
  } finally {
    cleanup(ws);
  }
});

test("Claude Code: a normal Write + Edit on an existing file is not reported as lost", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/app.ts");
    writeFiles(ws.project, { "src/app.ts": "const x = 2;\n" });
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: abs, content: "const x = 1;\n" }, 0, ws.project),
      toolUse("e1", "Edit", { file_path: abs, old_string: "1", new_string: "2" }, 30, ws.project),
    ]);
    const scan = runCli(ws, ["--json", ws.project]);
    assert.equal(scan.status, 0);
    const j = parseJson(scan.stdout);
    assert.equal(j.counts.lost, 0);
  } finally {
    cleanup(ws);
  }
});
