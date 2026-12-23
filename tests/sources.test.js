import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  at,
  cleanup,
  claudeWriteLog,
  git,
  initGitRepo,
  makeWorkspace,
  parseJson,
  runCli,
  sha256,
  toolResult,
  toolUse,
  writeEditorHistory,
  writeFiles,
} from "./helpers.js";

test("VS Code history: latest saved version recovers a deleted file; Cursor uses same format", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/editor.js");
    writeEditorHistory(ws, {
      editor: "Code",
      resourcePath: abs,
      entries: [
        { id: "old.js", content: "const version = 1;\n", timestamp: at(0) },
        { id: "new.js", content: "const version = 2;\n", timestamp: at(60) },
      ],
    });
    const scan = runCli(ws, ["--json", ws.project]);
    assert.equal(scan.status, 0, scan.stderr);
    const j = parseJson(scan.stdout);
    assert.equal(j.files.length, 1);
    assert.equal(j.files[0].path, "src/editor.js");
    assert.equal(j.files[0].status, "Full");
    assert.equal(j.files[0].sha256, sha256("const version = 2;\n"));
    assert.equal(j.files[0].evidence.some((e) => e.source === "vscode-history" && e.file.endsWith("entries.json") && e.line === 2), true);
    const out = path.join(ws.base, "out-editor");
    const res = runCli(ws, ["restore", "--out", out]);
    assert.equal(res.status, 0);
    assert.equal(fs.readFileSync(path.join(out, "src/editor.js"), "utf8"), "const version = 2;\n");

    const cursorAbs = path.join(ws.project, "src/cursor.ts");
    writeEditorHistory(ws, {
      editor: "Cursor",
      resourcePath: cursorAbs,
      entries: [{ id: "c1.ts", content: "export const cursor = 1;\n", timestamp: at(10), source: "Workspace Edit" }],
    });
    const scan2 = runCli(ws, ["--json", ws.project]);
    const j2 = parseJson(scan2.stdout);
    const cf = j2.files.find((f) => f.path === "src/cursor.ts");
    assert.ok(cf);
    assert.equal(cf.evidence.some((e) => e.source === "cursor-history"), true);
  } finally {
    cleanup(ws);
  }
});

test("Git: a tracked file missing from the working tree is recovered from HEAD", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    writeFiles(ws.project, { "src/tracked.txt": "committed content\n", "README.md": "hi\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "initial"]);
    fs.unlinkSync(path.join(ws.project, "src/tracked.txt"));
    const scan = runCli(ws, ["--json", ws.project]);
    assert.equal(scan.status, 0, scan.stderr);
    const j = parseJson(scan.stdout);
    assert.equal(j.files.length, 1);
    assert.equal(j.files[0].path, "src/tracked.txt");
    assert.equal(j.files[0].status, "Full");
    assert.equal(j.files[0].sha256, sha256("committed content\n"));
    assert.equal(j.files[0].evidence.some((e) => e.source === "git-head" && e.gitObject), true);
    const out = path.join(ws.base, "out-git");
    const res = runCli(ws, ["restore", "--out", out]);
    assert.equal(res.status, 0);
    assert.equal(fs.readFileSync(path.join(out, "src/tracked.txt"), "utf8"), "committed content\n");
  } finally {
    cleanup(ws);
  }
});

test("Git: a sibling worktree copy is offered for a file missing in the target", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    writeFiles(ws.project, { "README.md": "base\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "initial"]);
    const sibling = path.join(ws.base, "sibling-wt");
    git(ws.project, ["worktree", "add", "-q", "-b", "side", sibling]);
    writeFiles(sibling, { "src/untracked-in-wt.ts": "export const sibling = true;\n" });
    // A worktree copy alone does not prove the path ever existed here.
    const alone = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.equal(alone.files.some((x) => x.path === "src/untracked-in-wt.ts"), false, JSON.stringify(alone.files));
    // With log evidence that the path existed, the worktree copy supplies the content.
    claudeWriteLog(ws, [
      toolUse("b1", "Bash", { command: "ls src" }, 10, ws.project),
      toolResult("b1", "untracked-in-wt.ts\n", 11, ws.project),
    ]);
    const scan = runCli(ws, ["--json", ws.project]);
    const j = parseJson(scan.stdout);
    const f = j.files.find((x) => x.path === "src/untracked-in-wt.ts");
    assert.ok(f, JSON.stringify(j.files));
    assert.equal(f.status, "Full");
    assert.equal(f.sha256, sha256("export const sibling = true;\n"));
    assert.equal(f.evidence.some((e) => e.source === "git-worktree"), true);
    const out = path.join(ws.base, "out-wt");
    const res = runCli(ws, ["restore", "--out", out]);
    assert.equal(res.status, 0);
    assert.equal(fs.readFileSync(path.join(out, "src/untracked-in-wt.ts"), "utf8"), "export const sibling = true;\n");
  } finally {
    cleanup(ws);
  }
});

test("Git + Claude: git checkout overwrote uncommitted work, recovered with useful cause", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    const abs = path.join(ws.project, "src/settings.ts");
    writeFiles(ws.project, { "src/settings.ts": "export const v = 'committed';\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "initial"]);
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: abs, content: "export const v = 'local work';\n" }, 10, ws.project),
      toolUse("b1", "Bash", { command: "git checkout -- src/settings.ts" }, 20, ws.project),
    ]);
    // Simulate the destructive checkout leaving the committed version on disk.
    writeFiles(ws.project, { "src/settings.ts": "export const v = 'committed';\n" });
    const scan = runCli(ws, ["--json", ws.project]);
    const j = parseJson(scan.stdout);
    const f = j.files.find((x) => x.path === "src/settings.ts");
    assert.ok(f, JSON.stringify(j.files));
    assert.equal(f.lostKind, "overwritten");
    assert.equal(f.status, "Full");
    assert.equal(f.sha256, sha256("export const v = 'local work';\n"));
    assert.match(f.cause.command, /git checkout/);
    const out = path.join(ws.base, "out-checkout");
    const res = runCli(ws, ["restore", "--out", out]);
    assert.equal(res.status, 0);
    assert.equal(fs.readFileSync(path.join(out, "src/settings.ts"), "utf8"), "export const v = 'local work';\n");
    assert.equal(fs.readFileSync(abs, "utf8"), "export const v = 'committed';\n");
  } finally {
    cleanup(ws);
  }
});

test("Shell history supplies an undated possible cause when no timed cause exists", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/data.json");
    writeEditorHistory(ws, {
      editor: "Code",
      resourcePath: abs,
      entries: [{ id: "v1.json", content: "{\"a\":1}\n", timestamp: at(0) }],
    });
    fs.writeFileSync(path.join(ws.home, ".bash_history"), `rm -rf ${ws.project}/src\n`);
    fs.writeFileSync(path.join(ws.home, ".zsh_history"), `rm -rf ${ws.project}/src\n`);
    const scan = runCli(ws, ["--json", ws.project]);
    const j = parseJson(scan.stdout);
    const f = j.files.find((x) => x.path === "src/data.json");
    assert.ok(f);
    assert.equal(f.status, "Full");
    assert.ok(f.cause);
    assert.match(f.cause.command, /rm -rf/);
    assert.equal(f.cause.timestamp, null);
    assert.match(f.cause.sourceLabel, /shell history|Claude/);
    const human = runCli(ws, [ws.project]);
    assert.match(human.stdout, /Possible cause: rm -rf/);
  } finally {
    cleanup(ws);
  }
});

test("Git: an untracked file saved only in a stash is recovered", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    writeFiles(ws.project, { "README.md": "base\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "initial"]);
    writeFiles(ws.project, { "src/stashed.ts": "export const stashed = true;\n" });
    git(ws.project, ["stash", "push", "-q", "-u", "-m", "save work"]);
    assert.equal(fs.existsSync(path.join(ws.project, "src/stashed.ts")), false);
    const scan = runCli(ws, ["--json", ws.project]);
    const j = parseJson(scan.stdout);
    const f = j.files.find((x) => x.path === "src/stashed.ts");
    assert.ok(f, JSON.stringify(j.files));
    assert.equal(f.status, "Full");
    assert.equal(f.sha256, sha256("export const stashed = true;\n"));
    assert.equal(f.evidence.some((e) => e.source === "git-stash"), true);
  } finally {
    cleanup(ws);
  }
});
