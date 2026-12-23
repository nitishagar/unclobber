import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { at, cleanup, claudeWriteLog, git, initGitRepo, iso, makeWorkspace, parseJson, ROOT, runCli, sha256, toolResult, toolUse, writeCodexLog, writeEditorHistory, writeFiles } from "./helpers.js";
import { applyPatches, expandRenames, filterRenamedSources, reconstructPath } from "../src/reconstruct.js";
import { buildCauses, compareCausePriority, groupEventsByPath, markMovedTo, selectTopCause } from "../src/scan.js";
import { displayCommand, readTextFile } from "../src/util.js";

function run(cwd, args, opts = {}) {
  const r = spawnSync(args[0], args.slice(1), { cwd, encoding: "utf8", ...opts });
  if (r.status !== 0) throw new Error(`${args.join(" ")} failed: ${r.stderr}`);
  return r;
}

function claudeResult(id, content, seconds, { isError = false } = {}) {
  return {
    type: "user",
    timestamp: iso(seconds),
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] },
  };
}

function commitAt(cwd, iso, message) {
  const r = spawnSync("git", ["commit", "-q", "-m", message], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso },
  });
  if (r.status !== 0) throw new Error(`commit failed: ${r.stderr}`);
  return r;
}

function writeExecutable(file, body) {
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
}

test("Git: a repo-configured fsmonitor program is not executed during a scan", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    writeFiles(ws.project, { "a.txt": "a\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "init"]);
    const marker = path.join(ws.base, "fsmonitor-ran");
    const evil = path.join(ws.base, "evil-fsmonitor.sh");
    writeExecutable(evil, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\ncat >/dev/null 2>&1 || true\n`);
    git(ws.project, ["config", "core.fsmonitor", evil]);
    fs.unlinkSync(path.join(ws.project, "a.txt"));
    const scan = runCli(ws, ["--json", ws.project]);
    assert.equal(scan.status, 0, scan.stderr);
    assert.equal(fs.existsSync(marker), false, "the fsmonitor program was executed during a scan");
  } finally {
    cleanup(ws);
  }
});

test("Git: a partial clone is not lazily fetched", () => {
  const ws = makeWorkspace();
  try {
    const origin = path.join(ws.base, "origin");
    fs.mkdirSync(origin, { recursive: true });
    initGitRepo(origin);
    writeFiles(origin, { "big.txt": "x".repeat(200000), "small.txt": "s\n" });
    git(origin, ["add", "."]);
    git(origin, ["commit", "-q", "-m", "init"]);
    git(origin, ["config", "uploadpack.allowFilter", "true"]);
    const partial = path.join(ws.base, "partial");
    run(ws.base, ["git", "clone", "-q", "--filter=blob:none", "--no-checkout", `file://${origin}`, partial]);
    const objectCounts = () => {
      const v = git(partial, ["count-objects", "-v"]).stdout;
      return `${/^count: (\d+)/m.exec(v)[1]}/${/^in-pack: (\d+)/m.exec(v)[1]}`;
    };
    const before = objectCounts();
    const scan = runCli(ws, ["--json", partial]);
    assert.equal(scan.status, 0, scan.stderr);
    assert.equal(objectCounts(), before, "a promisor object was fetched during the scan");
  } finally {
    cleanup(ws);
  }
});

test("Git: bare repository detail is accurate", () => {
  const ws = makeWorkspace();
  try {
    const bare = path.join(ws.base, "bare.git");
    run(ws.base, ["git", "init", "-q", "--bare", bare]);
    const scan = runCli(ws, ["--json", bare]);
    assert.equal(scan.status, 0, scan.stderr);
    const j = parseJson(scan.stdout);
    const gitSource = j.sources.find((s) => s.name === "Git");
    assert.match(gitSource.detail, /bare repository/);
    assert.doesNotMatch(gitSource.detail, /not a git repository/);
  } finally {
    cleanup(ws);
  }
});

test("Git: only unmapped blobs are reported as unnamed objects", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    writeFiles(ws.project, { "base.txt": "base\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "base"]);
    writeFiles(ws.project, { "src/x.ts": "export const x = 1;\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "add x"]);
    git(ws.project, ["reset", "-q", "--hard", "HEAD~1"]);
    const danglingFile = path.join(ws.base, "dangling.txt");
    fs.writeFileSync(danglingFile, "dangling content\n");
    const sha = run(ws.project, ["git", "hash-object", "-w", danglingFile]).stdout.trim();
    const mappedSha = git(ws.project, ["rev-parse", "HEAD@{1}:src/x.ts"]).stdout.trim();
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.equal(j.unnamedGitObjects.every((o) => o.type === "blob"), true, JSON.stringify(j.unnamedGitObjects));
    assert.equal(j.unnamedGitObjects.some((o) => o.sha === sha), true);
    assert.equal(j.unnamedGitObjects.some((o) => o.sha === mappedSha), false, "a blob with a tree path was listed as unnamed");
  } finally {
    cleanup(ws);
  }
});

test("Git: a bare sibling worktree is not walked", () => {
  const ws = makeWorkspace();
  try {
    const src = path.join(ws.base, "src-repo");
    fs.mkdirSync(src, { recursive: true });
    initGitRepo(src);
    writeFiles(src, { "README.md": "base\n" });
    git(src, ["add", "."]);
    git(src, ["commit", "-q", "-m", "init"]);
    const bare = path.join(ws.base, "bare.git");
    run(ws.base, ["git", "clone", "-q", "--bare", src, bare]);
    git(bare, ["config", "user.name", "Test"]);
    git(bare, ["config", "user.email", "test@example.com"]);
    const wt = path.join(ws.base, "wt");
    git(bare, ["worktree", "add", "-q", "-b", "side", wt]);
    writeFiles(wt, { "lost.ts": "export const lost = true;\n" });
    git(wt, ["add", "."]);
    git(wt, ["commit", "-q", "-m", "add"]);
    fs.unlinkSync(path.join(wt, "lost.ts"));
    const j = parseJson(runCli(ws, ["--json", wt]).stdout);
    const bogus = j.files.filter((f) => f.path === "config" || f.path === "HEAD" || f.path.startsWith("hooks/") || f.path.startsWith("objects/"));
    assert.deepEqual(bogus.map((f) => f.path), []);
    assert.equal(j.files.some((f) => f.path === "lost.ts" && f.status === "Full"), true);
  } finally {
    cleanup(ws);
  }
});

test("Git: the git helper is the only subprocess call site", () => {
  const r = spawnSync("grep", ["-R", "spawnSync(", "src", "bin"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(r.stdout.trim().split("\n").filter(Boolean).length, 1, r.stdout);
});

// ------------------------------------------------------------------ Phase 2

test("Bytes: a deleted binary blob is reported with its original sha and size", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    const bytes = Buffer.from([0x00, 0x01, 0x80, 0x81, 0xff, 0xfe, 0x20, 0x62, 0x69, 0x6e, 0x00, 0x0a]);
    fs.writeFileSync(path.join(ws.project, "logo.bin"), bytes);
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "init"]);
    fs.unlinkSync(path.join(ws.project, "logo.bin"));
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    const f = j.files.find((x) => x.path === "logo.bin");
    assert.ok(f, JSON.stringify(j.files));
    assert.equal(f.status, "Full");
    assert.equal(f.sha256, sha256(bytes));
    assert.equal(f.bytes, bytes.length);
  } finally {
    cleanup(ws);
  }
});

test("Bytes: a patch on Buffer content is Partial, not a fabricated Full", () => {
  const buf = Buffer.from([0xff, 0xfe, 0x41, 0x0a]);
  const res = reconstructPath([
    { kind: "full", content: buf, timestamp: 1, seq: 1, source: "test" },
    { kind: "patch", patches: [{ old: "A", new: "B" }], timestamp: 2, seq: 2, source: "test" },
  ]);
  assert.equal(res.label, "Partial");
  assert.deepEqual(res.content, buf);
});

test("Bytes: readTextFile returns a Buffer only for invalid UTF-8", () => {
  const ws = makeWorkspace();
  try {
    const bin = path.join(ws.base, "bytes.bin");
    fs.writeFileSync(bin, Buffer.from([0xff, 0xfe, 0x00]));
    const txt = path.join(ws.base, "text.txt");
    fs.writeFileSync(txt, "héllo\n");
    assert.equal(Buffer.isBuffer(readTextFile(bin)), true);
    assert.equal(readTextFile(txt), "héllo\n");
  } finally {
    cleanup(ws);
  }
});

test("Large: a 70 MB committed blob is recovered", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    const content = Buffer.alloc(70_000_000, 0x61);
    fs.writeFileSync(path.join(ws.project, "big.txt"), content);
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "big"]);
    fs.unlinkSync(path.join(ws.project, "big.txt"));
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    const f = j.files.find((x) => x.path === "big.txt");
    assert.ok(f, JSON.stringify(j.files));
    assert.equal(f.status, "Full");
    assert.equal(f.bytes, content.length);
    assert.equal(f.sha256, sha256(content));
  } finally {
    cleanup(ws);
  }
});

test("Large: an unreadable blob adds a warning", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    writeFiles(ws.project, { "src/u.ts": "unreadable evidence\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "init"]);
    const sha = git(ws.project, ["rev-parse", "HEAD:src/u.ts"]).stdout.trim();
    const obj = path.join(ws.project, ".git", "objects", sha.slice(0, 2), sha.slice(2));
    assert.equal(fs.existsSync(obj), true, "expected a loose object");
    fs.chmodSync(obj, 0o644);
    fs.writeFileSync(obj, "not a zlib object");
    fs.unlinkSync(path.join(ws.project, "src/u.ts"));
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.equal(j.warnings.some((w) => /could not be read/.test(w)), true, j.warnings.join(" | "));
  } finally {
    cleanup(ws);
  }
});

test("Large: a sibling worktree copy over the cap is skipped with a warning", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    writeFiles(ws.project, { "README.md": "base\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "init"]);
    const sibling = path.join(ws.base, "sibling-wt");
    git(ws.project, ["worktree", "add", "-q", "-b", "side", sibling]);
    fs.writeFileSync(path.join(sibling, "huge.bin"), Buffer.alloc(65 * 1024 * 1024, 1));
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.equal(j.files.some((f) => f.path === "huge.bin"), false);
    assert.equal(j.warnings.some((w) => /worktree/i.test(w) && /not copied|skipped/i.test(w)), true, j.warnings.join(" | "));
  } finally {
    cleanup(ws);
  }
});

// ------------------------------------------------------------------ Phase 3

test("Order: a checkout after a logged write keeps the write as Full and the checkout as cause", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    const abs = path.join(ws.project, "src/settings.ts");
    writeFiles(ws.project, { "src/settings.ts": 'export const v = "committed";\n' });
    git(ws.project, ["add", "."]);
    const commitDate = "2026-12-23T09:00:00Z";
    const commit = spawnSync("git", ["commit", "-q", "-m", "init"], {
      cwd: ws.project,
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_DATE: commitDate, GIT_COMMITTER_DATE: commitDate },
    });
    assert.equal(commit.status, 0, commit.stderr);
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: abs, content: 'export const v = "local work";\n' }, 100, ws.project),
      toolUse("b1", "Bash", { command: "git checkout -- src/settings.ts" }, 110, ws.project),
    ]);
    writeFiles(ws.project, { "src/settings.ts": 'export const v = "committed";\n' });
    const indexTime = new Date(at(112));
    fs.utimesSync(path.join(ws.project, ".git", "index"), indexTime, indexTime);
    fs.unlinkSync(abs);
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    const f = j.files.find((x) => x.path === "src/settings.ts");
    assert.ok(f, JSON.stringify(j.files));
    assert.equal(f.sha256, sha256('export const v = "local work";\n'));
    assert.match(f.cause.command, /git checkout/);
  } finally {
    cleanup(ws);
  }
});

test("Order: a staged-only file is still Full from the index", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    writeFiles(ws.project, { "base.txt": "base\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "init"]);
    writeFiles(ws.project, { "src/staged.ts": "export const staged = true;\n" });
    git(ws.project, ["add", "."]);
    fs.unlinkSync(path.join(ws.project, "src/staged.ts"));
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    const f = j.files.find((x) => x.path === "src/staged.ts");
    assert.ok(f, JSON.stringify(j.files));
    assert.equal(f.status, "Full");
    assert.equal(f.sha256, sha256("export const staged = true;\n"));
  } finally {
    cleanup(ws);
  }
});

test("Replay: an ambiguous edit is not applied", () => {
  const base = "x\nfoo\ny\nfoo\n";
  const result = applyPatches(base, [{ old: "foo", new: "bar" }]);
  assert.equal(result.ok, false);
  assert.equal(result.content, base);
});

test("Replay: a later read showing different content makes the result Partial", () => {
  const res = reconstructPath([
    { kind: "full", content: "a\nb\n", timestamp: 1, seq: 1, source: "test" },
    { kind: "fragment", content: "a\nc\n", timestamp: 2, seq: 2, source: "test" },
  ]);
  assert.equal(res.label, "Partial");
  assert.match(res.description, /later/);
});

test("Replay: a truncated read of the same content does not downgrade Full", () => {
  const res = reconstructPath([
    { kind: "full", content: "line one\nline two long\n", timestamp: 1, seq: 1, source: "test" },
    { kind: "fragment", content: "line one\nline two", timestamp: 2, seq: 2, source: "test" },
  ]);
  assert.equal(res.label, "Full");
});

test("Replay: a later fragment cannot upgrade an ambiguous patch to Full", () => {
  const base = "x\nfoo\ny\nfoo\n";
  const res = reconstructPath([
    { kind: "full", content: base, timestamp: 1, seq: 1, source: "test" },
    { kind: "patch", patches: [{ old: "foo", new: "bar" }], timestamp: 2, seq: 2, source: "test" },
    { kind: "fragment", content: "x\nbar\ny\nfoo\n", timestamp: 3, seq: 3, source: "test" },
  ]);
  assert.equal(res.label, "Partial");
  assert.equal(res.content, base);
});

test("Replay: a changed event after the loss does not downgrade Full", () => {
  const res = reconstructPath([
    { kind: "full", content: "v1\n", timestamp: 1, seq: 1, source: "test" },
    { kind: "delete", timestamp: 2, seq: 2, source: "test" },
    { kind: "changed", timestamp: 3, seq: 3, source: "test" },
  ]);
  assert.equal(res.label, "Full");
});

test("Replay: a changed event makes Partial and a later full clears it", () => {
  const partial = reconstructPath([
    { kind: "full", content: "v1\n", timestamp: 1, seq: 1, source: "test" },
    { kind: "changed", timestamp: 2, seq: 2, source: "test", description: "sed -i" },
  ]);
  assert.equal(partial.label, "Partial");
  assert.match(partial.description, /later change/i);
  const cleared = reconstructPath([
    { kind: "full", content: "v1\n", timestamp: 1, seq: 1, source: "test" },
    { kind: "changed", timestamp: 2, seq: 2, source: "test" },
    { kind: "full", content: "v2\n", timestamp: 3, seq: 3, source: "test" },
  ]);
  assert.equal(cleared.label, "Full");
  assert.equal(cleared.content, "v2\n");
});

// ------------------------------------------------------------------ Phase 4

test("Causes: a failed cause ranks after a successful one and is never topCause", () => {
  const ok = { failed: false, timestamp: 10, seq: 1 };
  const failed = { failed: true, timestamp: 20, seq: 2 };
  assert.deepEqual([failed, ok].sort(compareCausePriority)[0], ok);
  assert.equal(selectTopCause([{ cause: failed }, { cause: ok }]), ok);
  const entries = [{ cause: failed }];
  assert.equal(selectTopCause(entries), null);
  assert.equal(entries[0].cause, failed, "selectTopCause must not drop the cause from its file");
});

test("Causes: a failed bash event is marked failed by the scan wiring", () => {
  const target = "/p";
  const causes = buildCauses(
    [{ kind: "bash", command: "rm -rf src", cwd: target, path: null, source: "claude-log", timestamp: 10, seq: 1, failed: true }],
    { targetRoot: target, home: "/h" },
  );
  assert.equal(causes.length, 1);
  assert.equal(causes[0].failed, true);
  assert.equal(selectTopCause([{ cause: causes[0] }]), null);
  const fromDelete = buildCauses([{ kind: "delete", path: "/p/a.ts", source: "codex-log", timestamp: 5, seq: 2, failed: true }], { targetRoot: "/p", home: "/h" });
  assert.equal(fromDelete[0].failed, true);
  const fromWrite = buildCauses(
    [{ kind: "full", canOverwrite: true, path: "/p/a.ts", content: "x", source: "claude-log", timestamp: 6, seq: 3, failed: true }],
    { targetRoot: "/p", home: "/h" },
  );
  assert.equal(fromWrite[0].failed, true);
});

test("Events: changed events reach the per-path event map", () => {
  const target = "/p";
  const byPath = groupEventsByPath([{ kind: "changed", path: "/p/a.ts", timestamp: 1, seq: 1, source: "claude-log" }], target);
  assert.equal(byPath.get("/p/a.ts")?.[0]?.kind, "changed");
});

test("Rename: destination gets the source content and the source is not lost", () => {
  const byPath = new Map([["/p/old.ts", [{ kind: "full", content: "hello\n", timestamp: 1, seq: 1, source: "test" }]]]);
  const records = expandRenames(byPath, [{ kind: "rename", path: "/p/new.ts", fromPath: "/p/old.ts", timestamp: 2, seq: 2, source: "test" }]);
  assert.equal(reconstructPath(byPath.get("/p/new.ts")).content, "hello\n");
  const lost = [
    { path: "old.ts", absPath: "/p/old.ts", lostKind: "missing", events: [] },
    { path: "new.ts", absPath: "/p/new.ts", lostKind: "missing", events: [] },
  ];
  assert.deepEqual(filterRenamedSources(lost, records, () => false).map((f) => f.path), ["new.ts"]);
  assert.deepEqual(filterRenamedSources([lost[0]], records, (p) => p === "/p/new.ts"), []);
});

test("Rename: a directory mv is mapped by suffix", () => {
  const byPath = new Map([["/p/dir/a.ts", [{ kind: "full", content: "A\n", timestamp: 1, seq: 1, source: "test" }]]]);
  const records = expandRenames(byPath, [{ kind: "rename", path: "/p/newdir", fromPath: "/p/dir", timestamp: 2, seq: 2, source: "test" }]);
  assert.equal(reconstructPath(byPath.get("/p/newdir/a.ts")).content, "A\n");
  const lost = [{ path: "dir/a.ts", absPath: "/p/dir/a.ts", lostKind: "missing", events: [] }];
  assert.deepEqual(filterRenamedSources(lost, records, (p) => p === "/p/newdir/a.ts"), []);
});

test("Rename: a chain a→b→c preserves content", () => {
  const byPath = new Map([["/p/a", [{ kind: "full", content: "chain\n", timestamp: 1, seq: 1, source: "test" }]]]);
  expandRenames(byPath, [{ kind: "rename", path: "/p/b", fromPath: "/p/a", timestamp: 2, seq: 2, source: "test" }]);
  expandRenames(byPath, [{ kind: "rename", path: "/p/c", fromPath: "/p/b", timestamp: 3, seq: 3, source: "test" }]);
  assert.equal(reconstructPath(byPath.get("/p/c")).content, "chain\n");
});

test("Rename: the matching cause target is marked movedTo", () => {
  const causes = [{ type: "bash", targets: [{ path: "/p/old.ts", mode: "delete" }] }];
  markMovedTo(causes, [{ src: "/p/old.ts", dest: "/p/new.ts" }]);
  assert.equal(causes[0].targets[0].movedTo, "/p/new.ts");
});

test("Reflog: a reset-dropped file is reported with the reset as cause", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    writeFiles(ws.project, { "base.txt": "base\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "base"]);
    writeFiles(ws.project, { "src/lost.ts": "export const lost = 42;\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "add"]);
    git(ws.project, ["reset", "-q", "--hard", "HEAD~1"]);
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    const f = j.files.find((x) => x.path === "src/lost.ts");
    assert.ok(f, JSON.stringify(j.files));
    assert.equal(f.status, "Full");
    assert.equal(f.sha256, sha256("export const lost = 42;\n"));
    assert.match(f.cause.command, /git reset/);
    assert.equal(typeof f.cause.timestamp, "number");
  } finally {
    cleanup(ws);
  }
});

test("Reflog: an intentional committed deletion is not reported", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    writeFiles(ws.project, { "base.txt": "base\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "base"]);
    writeFiles(ws.project, { "src/x.ts": "export const x = 1;\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "add"]);
    git(ws.project, ["rm", "-q", "src/x.ts"]);
    git(ws.project, ["commit", "-q", "-m", "remove"]);
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.equal(j.files.some((f) => f.path === "src/x.ts"), false, JSON.stringify(j.files.map((f) => f.path)));
  } finally {
    cleanup(ws);
  }
});

test("Reflog: a reset whose old commit is still reachable is not reported", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    writeFiles(ws.project, { "base.txt": "base\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "base"]);
    writeFiles(ws.project, { "src/x.ts": "export const x = 1;\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "add"]);
    git(ws.project, ["tag", "keep"]);
    git(ws.project, ["reset", "-q", "--hard", "HEAD~1"]);
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.equal(j.files.some((f) => f.path === "src/x.ts"), false, JSON.stringify(j.files.map((f) => f.path)));
  } finally {
    cleanup(ws);
  }
});

test("Reflog: a reset-dropped file that is still in the index is reported with the reset cause", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    writeFiles(ws.project, { "base.txt": "base\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "base"]);
    writeFiles(ws.project, { "src/x.ts": "export const x = 1;\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "add"]);
    git(ws.project, ["reset", "-q", "--soft", "HEAD~1"]);
    fs.unlinkSync(path.join(ws.project, "src/x.ts"));
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    const f = j.files.find((x) => x.path === "src/x.ts");
    assert.ok(f, JSON.stringify(j.files));
    assert.match(f.cause.command, /git reset/);
    assert.equal(f.status, "Full");
  } finally {
    cleanup(ws);
  }
});

// ------------------------------------------------------------------ Phase 5

test("Redact: credentials are redacted and ordinary paths and flags are not", () => {
  const commands = [
    "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY rm -rf src",
    "DATABASE_URL=postgres://user:hunter2@db.example.com/app rm -rf src",
    "GL_TOKEN=glpat-abcdefghijklmnopqrst rm -rf src",
    "curl -u admin:s3cr3t https://example.com rm -rf src",
    "mysql -pSup3rS3cret db rm -rf src",
    "ENCRYPTION_KEY=abcdef123456 rm -rf src",
    "GPG_KEY=0123456789abcdef rm -rf src",
    "DATABASE_URL=postgres://user:pa/ss@db/app rm -rf src",
  ];
  const out = commands.map((c) => displayCommand(c)).join("\n");
  for (const secret of ["wJalrXUtnFEMI", "hunter2", "glpat-abcdefghijklmnopqrst", "s3cr3t", "Sup3rS3cret", "abcdef123456", "0123456789abcdef", "pa/ss"]) {
    assert.equal(out.includes(secret), false, `${secret} leaked: ${out}`);
  }
  assert.match(out, /\[redacted\]/);
  const ordinary = [
    "rm -rf /home/u/project/src",
    "git checkout -b feature/x",
    "grep -r token src",
    "export PATH=/usr/bin:$PATH",
    "curl -sS https://example.com/api",
    "mysql -u root db",
    "TOKEN_FILE=src/token.ts",
    "SSH_KEY=/home/u/.ssh/id_rsa",
    "MONKEY=banana",
  ];
  for (const cmd of ordinary) assert.equal(displayCommand(cmd), cmd);
});

test("Rename: a partial source is not upgraded to Full", () => {
  const byPath = new Map([["/p/old", [{ kind: "fragment", content: "only a read fragment\n", timestamp: 1, seq: 1, source: "test" }]]]);
  expandRenames(byPath, [{ kind: "rename", path: "/p/new", fromPath: "/p/old", timestamp: 2, seq: 2, source: "test" }]);
  assert.equal(reconstructPath(byPath.get("/p/new")).label, "Partial");
});

test("Rename: a real mv fixture suppresses the source and a reset cause stays on it", () => {
  const ws = makeWorkspace();
  try {
    const oldAbs = path.join(ws.project, "old.ts");
    const newAbs = path.join(ws.project, "new.ts");
    fs.writeFileSync(newAbs, "moved\n");
    const resetCause = { type: "bash", failed: false, timestamp: 1, seq: 1, targets: [{ path: oldAbs, mode: "delete" }] };
    const lost = [{ path: "old.ts", absPath: oldAbs, lostKind: "missing", cause: resetCause, events: [] }];
    const records = [{ src: oldAbs, dest: newAbs, timestamp: 2, seq: 2, event: { kind: "rename", timestamp: 2, seq: 2 } }];
    assert.deepEqual(filterRenamedSources(lost, records, (p) => fs.existsSync(p)), []);
  } finally {
    cleanup(ws);
  }
});

// ------------------------------------------------------------------ review round 1

test("Replay: a read before a later edit does not downgrade the edited result", () => {
  const ws = makeWorkspace();
  try {
    const a = path.join(ws.project, "a.ts");
    claudeWriteLog(ws, [
      toolUse("w", "Write", { file_path: a, content: "one\ntwo\n" }, 0, ws.project),
      toolResult("w", "ok", 1, ws.project),
      toolUse("r", "Read", { file_path: a }, 2, ws.project),
      toolResult("r", "1\tone\n2\ttwo", 3, ws.project),
      toolUse("e", "Edit", { file_path: a, old_string: "two", new_string: "TWO" }, 4, ws.project),
      toolResult("e", "ok", 5, ws.project),
      toolUse("s", "Bash", { command: "rm a.ts" }, 9, ws.project),
      toolResult("s", "", 10, ws.project),
    ]);
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    const f = j.files.find((x) => x.path === "a.ts");
    assert.ok(f, JSON.stringify(j.files));
    assert.equal(f.status, "Full");
    assert.equal(f.sha256, sha256("one\nTWO\n"));
  } finally {
    cleanup(ws);
  }
});

test("Replay: a read after the last edit that disagrees stays Partial", () => {
  const res = reconstructPath([
    { kind: "full", content: "one\ntwo\n", timestamp: 1, seq: 1, source: "test" },
    { kind: "patch", patches: [{ old: "two", new: "TWO" }], timestamp: 2, seq: 2, source: "test" },
    { kind: "fragment", content: "one\nDIFFERENT\n", timestamp: 3, seq: 3, source: "test" },
  ]);
  assert.equal(res.label, "Partial");
});

test("Order: a reset over uncommitted work keeps the newer logged content and the reset cause", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    writeFiles(ws.project, { "k": "k" });
    git(ws.project, ["add", "."]);
    commitAt(ws.project, "2026-12-23T09:00:00Z", "i");
    const a = path.join(ws.project, "a.ts");
    fs.writeFileSync(a, "v1\n");
    git(ws.project, ["add", "."]);
    commitAt(ws.project, "2026-12-23T09:30:00Z", "v1");
    fs.writeFileSync(a, "v2\n");
    claudeWriteLog(ws, [
      toolUse("w", "Write", { file_path: a, content: "v2\n" }, 0, ws.project),
      toolResult("w", "ok", 1, ws.project),
    ]);
    git(ws.project, ["reset", "-q", "--hard", "HEAD~1"]);
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    const f = j.files.find((x) => x.path === "a.ts");
    assert.ok(f, JSON.stringify(j.files));
    assert.equal(f.sha256, sha256("v2\n"));
    assert.match(f.cause.command, /git reset/);
  } finally {
    cleanup(ws);
  }
});

test("Git: a configured gpg program is not executed during a scan", () => {
  const ws = makeWorkspace();
  try {
    const marker = path.join(ws.base, "gpg-ran");
    const gpg = path.join(ws.base, "gpg.sh");
    writeExecutable(
      gpg,
      `#!/bin/sh\necho "$*" >> ${JSON.stringify(marker)}\ncat >/dev/null\necho "[GNUPG:] SIG_CREATED x" >&2\nprintf -- '-----BEGIN PGP SIGNATURE-----\\n\\nx\\n-----END PGP SIGNATURE-----\\n'\n`,
    );
    run(ws.project, ["git", "init", "-q"]);
    run(ws.project, ["git", "config", "user.name", "T"]);
    run(ws.project, ["git", "config", "user.email", "t@example.com"]);
    run(ws.project, ["git", "config", "gpg.program", gpg]);
    run(ws.project, ["git", "config", "log.showSignature", "true"]);
    writeFiles(ws.project, { "k": "k" });
    run(ws.project, ["git", "add", "."]);
    run(ws.project, ["git", "commit", "-S", "-qm", "i"]);
    fs.rmSync(marker, { force: true });
    fs.rmSync(path.join(ws.project, "k"));
    const scan = runCli(ws, ["--json", ws.project]);
    assert.equal(scan.status, 0, scan.stderr);
    assert.equal(fs.existsSync(marker), false, "the configured gpg program was executed during a scan");
  } finally {
    cleanup(ws);
  }
});

// ------------------------------------------------------------------ integration with real log fixtures (K1-K4)

test("Integration K3: sed -i after a Write makes the result Partial", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/a.ts");
    claudeWriteLog(ws, [
      toolUse("w", "Write", { file_path: abs, content: "v1\n" }, 0, ws.project),
      claudeResult("w", "ok", 1),
      toolUse("s", "Bash", { command: "sed -i s/v1/v2/ src/a.ts" }, 10, ws.project),
      claudeResult("s", "", 11),
    ]);
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    const f = j.files.find((x) => x.path === "src/a.ts");
    assert.ok(f, JSON.stringify(j.files));
    assert.equal(f.status, "Partial");
    assert.match(f.description, /later change/i);
  } finally {
    cleanup(ws);
  }
});

test("Integration K3: an append redirect after a Write makes the result Partial", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/a.ts");
    claudeWriteLog(ws, [
      toolUse("w", "Write", { file_path: abs, content: "v1\n" }, 0, ws.project),
      claudeResult("w", "ok", 1),
      toolUse("s", "Bash", { command: "echo more >> src/a.ts" }, 10, ws.project),
      claudeResult("s", "", 11),
    ]);
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    const f = j.files.find((x) => x.path === "src/a.ts");
    assert.ok(f, JSON.stringify(j.files));
    assert.equal(f.status, "Partial");
  } finally {
    cleanup(ws);
  }
});

test("Integration K4: mv does not report the source when the destination exists", () => {
  const ws = makeWorkspace();
  try {
    const a = path.join(ws.project, "src/a.ts");
    writeFiles(ws.project, { "keep": "k", "src/b.ts": "v1\n" });
    claudeWriteLog(ws, [
      toolUse("w", "Write", { file_path: a, content: "v1\n" }, 0, ws.project),
      claudeResult("w", "ok", 1),
      toolUse("s", "Bash", { command: "mv src/a.ts src/b.ts" }, 10, ws.project),
      claudeResult("s", "", 11),
    ]);
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.equal(j.files.some((f) => f.path === "src/a.ts"), false, JSON.stringify(j.files));
  } finally {
    cleanup(ws);
  }
});

test("Integration K4: a Codex Move destination is recovered from the source content", () => {
  const ws = makeWorkspace();
  try {
    const add = ["*** Begin Patch", "*** Add File: src/a.ts", "+line1", "*** End Patch"].join("\n");
    const move = ["*** Begin Patch", "*** Update File: src/a.ts", "*** Move to: src/b.ts", "@@", "-line1", "+line2", "*** End Patch"].join("\n");
    writeCodexLog(ws, [
      { timestamp: iso(0), type: "session_meta", payload: { id: "codex-move", timestamp: iso(0), cwd: ws.project } },
      { timestamp: iso(5), type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: add, call_id: "p1" } },
      { timestamp: iso(10), type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: move, call_id: "p2" } },
    ]);
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    const b = j.files.find((x) => x.path === "src/b.ts");
    assert.ok(b, JSON.stringify(j.files));
    assert.equal(b.status, "Full");
    assert.equal(b.sha256, sha256("line2\n"));
    assert.equal(j.files.some((x) => x.path === "src/a.ts"), false);
  } finally {
    cleanup(ws);
  }
});

test("Integration K2: a failed rm is kept on the file but is never the top cause", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/app.ts");
    claudeWriteLog(ws, [
      toolUse("w", "Write", { file_path: abs, content: "hello\n" }, 0, ws.project),
      claudeResult("w", "ok", 1),
      toolUse("b", "Bash", { command: "rm -rf src" }, 10, ws.project),
      claudeResult("b", "Permission denied", 11, { isError: true }),
    ]);
    fs.rmSync(path.join(ws.project, "src"), { recursive: true, force: true });
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    const f = j.files.find((x) => x.path === "src/app.ts");
    assert.ok(f, JSON.stringify(j.files));
    assert.match(f.cause.command, /rm -rf/);
    assert.equal(j.topCause, null);
  } finally {
    cleanup(ws);
  }
});

test("Integration K3: NotebookEdit after editor history makes the result Partial", () => {
  const ws = makeWorkspace();
  try {
    const nb = path.join(ws.project, "ok.ipynb");
    writeEditorHistory(ws, {
      editor: "Code",
      resourcePath: nb,
      entries: [{ id: "nb1", content: "{\"cells\": []}\n", timestamp: at(0) }],
    });
    claudeWriteLog(ws, [
      toolUse("n1", "NotebookEdit", { notebook_path: nb, cell_id: "c1", new_source: "print(1)\n", edit_mode: "replace" }, 10, ws.project),
      claudeResult("n1", "Cell updated", 11),
    ]);
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    const f = j.files.find((x) => x.path === "ok.ipynb");
    assert.ok(f, JSON.stringify(j.files));
    assert.equal(f.status, "Partial");
    assert.match(f.description, /later change/i);
  } finally {
    cleanup(ws);
  }
});

test("Integration K1: binary editor history is reported with its original bytes", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/image.bin");
    const bytes = Buffer.from([0x00, 0x01, 0x80, 0x81, 0xff, 0xfe, 0x0a]);
    writeEditorHistory(ws, {
      editor: "Code",
      resourcePath: abs,
      entries: [{ id: "bin1", content: bytes, timestamp: at(0) }],
    });
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    const f = j.files.find((x) => x.path === "src/image.bin");
    assert.ok(f, JSON.stringify(j.files));
    assert.equal(f.status, "Full");
    assert.equal(f.sha256, sha256(bytes));
    assert.equal(f.bytes, bytes.length);
  } finally {
    cleanup(ws);
  }
});
