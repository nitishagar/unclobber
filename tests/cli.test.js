import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  at,
  cleanup,
  claudeWriteLog,
  git,
  initGitRepo,
  iso,
  makeWorkspace,
  parseJson,
  ROOT,
  runCli,
  sha256,
  snapshotTree,
  toolResult,
  toolUse,
  writeFiles,
} from "./helpers.js";
import { restoreFromResult } from "../src/restore.js";
import { formatReport, formatShow } from "../src/report.js";

function numberedRead(lines = 20) {
  return Array.from({ length: lines }, (_, i) => `${String(i + 1).padStart(5)}→line ${i + 1}`).join("\n");
}

// ---- Phase 1: restore containment, planning, byte-exact content -------------

test("restore: refuses an --out reached through a symlink into the project", () => {
  const ws = makeWorkspace();
  try {
    const lost = path.join(ws.project, "src", "lost.ts");
    claudeWriteLog(ws, [toolUse("w1", "Write", { file_path: lost, content: "recovered\n" }, 0, ws.project)]);
    writeFiles(ws.project, { "keep.txt": "keep\n" });
    const before = snapshotTree(ws.project);
    const link = path.join(ws.base, "link-into-project");
    fs.symlinkSync(ws.project, link);
    const r = runCli(ws, ["restore", "--out", path.join(link, "recovered")]);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /inside the project/);
    assert.deepEqual(snapshotTree(ws.project), before);
  } finally {
    cleanup(ws);
  }
});

test("restore: a file vs directory collision skips one file and writes the manifest", () => {
  const ws = makeWorkspace();
  try {
    const file = path.join(ws.project, "dup");
    const nested = path.join(ws.project, "dup", "inner.ts");
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: file, content: "I am a file\n" }, 0, ws.project),
      toolUse("w2", "Write", { file_path: nested, content: "I am nested\n" }, 1, ws.project),
    ]);
    const out = path.join(ws.base, "out");
    const r = runCli(ws, ["restore", "--out", out]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /NOT RESTORED dup\/inner\.ts/);
    assert.equal(fs.readFileSync(path.join(out, "dup"), "utf8"), "I am a file\n");
    assert.match(fs.readFileSync(path.join(out, "RECOVERY.md"), "utf8"), /^# unclobber recovery/);
  } finally {
    cleanup(ws);
  }
});

test("restore: a .partial destination collision skips one file and writes the manifest", () => {
  const ws = makeWorkspace();
  try {
    const x = path.join(ws.project, "x");
    const xp = path.join(ws.project, "x.partial");
    claudeWriteLog(ws, [
      toolUse("r1", "Read", { file_path: x }, 0, ws.project),
      toolResult("r1", numberedRead(), 1, ws.project),
      toolUse("w1", "Write", { file_path: xp, content: "real x.partial\n" }, 2, ws.project),
    ]);
    const out = path.join(ws.base, "out");
    const r = runCli(ws, ["restore", "--include-partial", "--out", out]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /NOT RESTORED x/);
    assert.equal(fs.readFileSync(path.join(out, "x.partial"), "utf8"), "real x.partial\n");
    assert.match(fs.readFileSync(path.join(out, "RECOVERY.md"), "utf8"), /^# unclobber recovery/);
  } finally {
    cleanup(ws);
  }
});

test("restore: a lost file named RECOVERY.md is restored and the manifest gets a free name", () => {
  const ws = makeWorkspace();
  try {
    const rm = path.join(ws.project, "RECOVERY.md");
    const ok = path.join(ws.project, "src", "ok.ts");
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: rm, content: "user's own RECOVERY.md\n" }, 0, ws.project),
      toolUse("w2", "Write", { file_path: ok, content: "ok\n" }, 1, ws.project),
    ]);
    const out = path.join(ws.base, "out");
    const r = runCli(ws, ["restore", "--out", out]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.readFileSync(path.join(out, "RECOVERY.md"), "utf8"), "user's own RECOVERY.md\n");
    const manifestPath = path.join(out, "RECOVERY.unclobber.md");
    assert.match(fs.readFileSync(manifestPath, "utf8"), /^# unclobber recovery/);
    assert.ok(r.stdout.includes(`Recovery notes: ${manifestPath}`), r.stdout);
    assert.equal(fs.readFileSync(path.join(out, "src", "ok.ts"), "utf8"), "ok\n");
  } finally {
    cleanup(ws);
  }
});

test("restore: control characters are escaped in restore output", () => {
  const ws = makeWorkspace();
  try {
    const project = path.join(ws.base, "proj\u001b[31mred");
    fs.mkdirSync(project, { recursive: true });
    claudeWriteLog(ws, [toolUse("w1", "Write", { file_path: path.join(project, "lost.ts"), content: "c\n" }, 0, project)], {
      target: project,
    });
    const r = runCli(ws, ["restore"], { cwd: project });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(!r.stdout.includes("\u001b"), "raw ESC in restore output");
    assert.match(r.stdout, /\\x1b/);
  } finally {
    cleanup(ws);
  }
});

test("restore: the suggested diff command in RECOVERY.md is shell-quoted", () => {
  const ws = makeWorkspace();
  try {
    const project = path.join(ws.base, "proj$(touch pwned)");
    fs.mkdirSync(project, { recursive: true });
    claudeWriteLog(ws, [toolUse("w1", "Write", { file_path: path.join(project, "lost.ts"), content: "c\n" }, 0, project)], {
      target: project,
    });
    const r = runCli(ws, ["restore"], { cwd: project });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const outDir = fs.readdirSync(ws.base).find((d) => d.startsWith("proj$(touch pwned).unclobber-"));
    const manifest = fs.readFileSync(path.join(ws.base, outDir, "RECOVERY.md"), "utf8");
    const diffLine = manifest.split("\n").find((l) => l.startsWith("diff -r"));
    assert.ok(diffLine, "no diff line in RECOVERY.md");
    const demo = path.join(ws.base, "demo");
    fs.mkdirSync(demo);
    spawnSync("bash", ["-c", diffLine], { cwd: demo, encoding: "utf8" });
    assert.equal(fs.existsSync(path.join(demo, "pwned")), false, `command substitution ran: ${diffLine}`);
  } finally {
    cleanup(ws);
  }
});

test("restore: a backslash in a filename restores on POSIX", { skip: process.platform === "win32" }, () => {
  const ws = makeWorkspace();
  try {
    const weird = path.join(ws.project, "src", "a\\b.ts");
    claudeWriteLog(ws, [toolUse("w1", "Write", { file_path: weird, content: "weird\n" }, 0, ws.project)]);
    const out = path.join(ws.base, "out");
    const r = runCli(ws, ["restore", "--out", out]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.readFileSync(path.join(out, "src", "a\\b.ts"), "utf8"), "weird\n");
  } finally {
    cleanup(ws);
  }
});

test("restore: Buffer content is written byte-exact (K1)", () => {
  const ws = makeWorkspace();
  try {
    const bytes = Buffer.from([0x66, 0x80, 0xff, 0x00, 0x0a]);
    const absPath = path.join(ws.project, "src", "bin.dat");
    const result = {
      root: ws.project,
      realRoot: ws.project,
      counts: { lost: 1, full: 1, partial: 0, gone: 0 },
      topCause: null,
      warnings: [],
      unnamedGitObjects: [],
      files: [
        {
          path: "src/bin.dat",
          absPath,
          status: "Full",
          lostKind: "missing",
          description: "synthetic",
          content: bytes,
          contentHash: sha256(bytes),
          bytes: bytes.length,
          lastTimestamp: at(1),
          cause: null,
          events: [],
          reconstruct: null,
        },
      ],
    };
    const out = path.join(ws.base, "out");
    const res = restoreFromResult(result, { out, now: at(2) });
    assert.equal(res.exitCode, 0);
    assert.deepEqual(fs.readFileSync(path.join(out, "src", "bin.dat")), bytes);
    assert.match(fs.readFileSync(path.join(out, "RECOVERY.md"), "utf8"), new RegExp(sha256(bytes)));
  } finally {
    cleanup(ws);
  }
});

// ---- Phase 2: report and JSON -----------------------------------------------

function failedCause(overrides = {}) {
  return {
    type: "bash",
    source: "claude-log",
    sourceLabel: "Claude Code",
    session: "sess-1",
    timestamp: at(5),
    file: "/home/fixture/.claude/projects/p/sess-1.jsonl",
    line: 12,
    command: "rm -rf src/lost.ts",
    commandDisplay: "rm -rf src/lost.ts",
    failed: true,
    targets: [],
    ...overrides,
  };
}

test("report: a failed cause is shown as a possible cause that reported an error", () => {
  const failed = failedCause();
  const other = failedCause({ command: "git clean -fd", commandDisplay: "git clean -fd", failed: false, timestamp: at(6) });
  const file = {
    path: "src/lost.ts",
    absPath: "/tmp/project/src/lost.ts",
    status: "Full",
    lostKind: "missing",
    description: "Claude Write",
    lastTimestamp: at(4),
    cause: failed,
    events: [],
  };
  const base = {
    root: "/tmp/project",
    counts: { lost: 1, full: 1, partial: 0, gone: 0 },
    files: [file],
    warnings: [],
    unnamedGitObjects: [],
    generatedAt: at(10),
    session: null,
    since: null,
  };
  const withTop = formatReport({ ...base, topCause: other });
  assert.match(withTop, /Possible cause \(command reported an error\): rm -rf src\/lost\.ts/);
  assert.doesNotMatch(withTop, /Likely cause: rm -rf src\/lost\.ts/);

  const noTop = formatReport({ ...base, topCause: null });
  assert.match(noTop, /Possible cause \(command reported an error\): rm -rf src\/lost\.ts/);

  const show = formatShow({ root: "/tmp/project" }, file);
  assert.match(show, /command reported an error/);
});

test("report: show --json on a missing path stays JSON", () => {
  const ws = makeWorkspace();
  try {
    const r = runCli(ws, ["show", "--json", "src/nope.ts"]);
    assert.equal(r.status, 1);
    const j = parseJson(r.stdout);
    assert.equal(j.tool, "unclobber");
    assert.equal(j.file, null);
    assert.equal(j.error, "not found");
  } finally {
    cleanup(ws);
  }
});

test("report: control characters are escaped in the Next command", () => {
  const ws = makeWorkspace();
  try {
    const project = path.join(ws.base, "proj\u001b[31mred");
    fs.mkdirSync(project, { recursive: true });
    claudeWriteLog(ws, [toolUse("w1", "Write", { file_path: path.join(project, "lost.ts"), content: "c\n" }, 0, project)], {
      target: project,
    });
    const r = runCli(ws, [project], { cwd: ws.base });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(!r.stdout.includes("\u001b"), "raw ESC in report");
    assert.match(r.stdout, /\\x1b/);
  } finally {
    cleanup(ws);
  }
});

// ---- Phase 3: version, packaging, docs, site and Node 20 helpers ------------

test("version: --version and --json follow package.json", () => {
  const ws = makeWorkspace();
  try {
    const dir = path.join(ws.base, "pkgcopy");
    fs.mkdirSync(dir);
    for (const rel of ["bin", "src", "package.json"]) {
      fs.cpSync(path.join(ROOT, rel), path.join(dir, rel), { recursive: true });
    }
    const pkgPath = path.join(dir, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    pkg.version = "9.9.9";
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");

    const version = spawnSync(process.execPath, [path.join(dir, "bin", "unclobber.js"), "--version"], {
      env: ws.env,
      encoding: "utf8",
    });
    assert.equal(version.status, 0, version.stderr);
    assert.match(version.stdout, /9\.9\.9/);

    const empty = path.join(ws.base, "empty");
    fs.mkdirSync(empty);
    const json = spawnSync(process.execPath, [path.join(dir, "bin", "unclobber.js"), "--json", empty], {
      env: ws.env,
      encoding: "utf8",
    });
    assert.equal(json.status, 0, json.stderr);
    assert.equal(JSON.parse(json.stdout).version, "9.9.9");
  } finally {
    cleanup(ws);
  }
});

test("package: metadata and README links are npm-ready", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.match(pkg.repository.url, /github\.com\/nitishagar\/unclobber/);
  assert.equal(pkg.homepage, "https://unclobber.applair.in");
  assert.match(pkg.bugs.url, /github\.com\/nitishagar\/unclobber\/issues/);
  assert.equal(pkg.author, "Nitish Agarwal");

  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const targets = [...readme.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]);
  for (const target of targets) {
    assert.match(target, /^(https?:|#)/, `relative link breaks on npmjs.com: ${target}`);
  }
  assert.match(readme, /npx unclobber/);
  assert.match(readme, /\/plugin marketplace add nitishagar\/unclobber/);
  assert.match(readme, /\/plugin install unclobber@unclobber/);
  assert.match(readme, /npx --allow-git=all github:nitishagar\/unclobber/);
  assert.match(readme, /autocrlf/);
});

test("site: aria-labels sit only on elements that allow a name, and install channels are shown", () => {
  const html = fs.readFileSync(path.join(ROOT, "site", "index.html"), "utf8");
  assert.doesNotMatch(html, /<div[^>]*aria-label/);
  assert.doesNotMatch(html, /<pre(?![^>]*role=)[^>]*aria-label/);
  assert.match(html, /\/plugin marketplace add nitishagar\/unclobber/);
  assert.match(html, /npx --allow-git=all github:nitishagar\/unclobber/);
});

test("skill: the restore example never reuses an existing --out", () => {
  const skill = fs.readFileSync(path.join(ROOT, "skills", "unclobber", "SKILL.md"), "utf8");
  assert.doesNotMatch(skill, /--out "\.\.\/<project>\.unclobber-recovered"/);
});

test("helpers: the test suite runs on Node 20.0", () => {
  const helpers = fs.readFileSync(path.join(ROOT, "tests", "helpers.js"), "utf8");
  assert.doesNotMatch(helpers, /import\.meta\.dirname/);
  assert.match(helpers, /fileURLToPath\(import\.meta\.url\)/);
});

test("report: unnamed git objects are shown even when nothing is lost", () => {
  const text = formatReport({
    root: "/tmp/project",
    counts: { lost: 0, full: 0, partial: 0, gone: 0 },
    files: [],
    warnings: [],
    unnamedGitObjects: [{ sha: "34b86cd", type: "blob" }],
    generatedAt: at(1),
    session: null,
    since: null,
    topCause: null,
  });
  assert.match(text, /Unnamed git objects: 1 \(not counted\)/);
});

test("restore: a lost path under RECOVERY.md/ is restored and the manifest gets a free name", () => {
  const ws = makeWorkspace();
  try {
    const nested = path.join(ws.project, "RECOVERY.md", "inner.txt");
    const ok = path.join(ws.project, "src", "ok.ts");
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: nested, content: "nested\n" }, 0, ws.project),
      toolUse("w2", "Write", { file_path: ok, content: "ok\n" }, 1, ws.project),
    ]);
    const out = path.join(ws.base, "out");
    const r = runCli(ws, ["restore", "--out", out]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.readFileSync(path.join(out, "RECOVERY.md", "inner.txt"), "utf8"), "nested\n");
    const manifestPath = path.join(out, "RECOVERY.unclobber.md");
    assert.match(fs.readFileSync(manifestPath, "utf8"), /^# unclobber recovery/);
    assert.ok(r.stdout.includes(`Recovery notes: ${manifestPath}`), r.stdout);
    assert.equal(fs.readFileSync(path.join(out, "src", "ok.ts"), "utf8"), "ok\n");
  } finally {
    cleanup(ws);
  }
});

test("restore: a file that cannot be planned is skipped and the manifest is still written", () => {
  const ws = makeWorkspace();
  try {
    const out = path.join(ws.base, "out");
    const result = {
      root: ws.project,
      realRoot: ws.project,
      counts: { lost: 1, full: 1, partial: 0, gone: 0 },
      topCause: null,
      warnings: [],
      unnamedGitObjects: [],
      files: [
        {
          path: "../escape.txt",
          absPath: path.join(ws.base, "escape.txt"),
          status: "Full",
          lostKind: "missing",
          description: "synthetic",
          content: "x\n",
          contentHash: sha256("x\n"),
          bytes: 2,
          lastTimestamp: at(1),
          cause: null,
          events: [],
          reconstruct: null,
        },
      ],
    };
    const res = restoreFromResult(result, { out, now: at(2) });
    assert.equal(res.exitCode, 1);
    assert.equal(res.restored.length, 0);
    assert.match(res.skipped[0].reason, /refusing unsafe path/);
    assert.match(fs.readFileSync(path.join(out, "RECOVERY.md"), "utf8"), /^# unclobber recovery/);
  } finally {
    cleanup(ws);
  }
});

// ---- Integration after merging main (logs + core) ---------------------------

test("restore: a deleted binary file restores byte-exact and verifies", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    const bytes = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x80, 0x0a, 0x7f]);
    const rel = "assets/logo.bin";
    const abs = path.join(ws.project, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, bytes);
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "binary"]);
    fs.unlinkSync(abs);

    const scan = runCli(ws, ["--json", ws.project]);
    assert.equal(scan.status, 0, scan.stderr);
    const found = parseJson(scan.stdout).files.find((f) => f.path === rel);
    assert.ok(found, "binary file was not reported");
    assert.equal(found.status, "Full");

    const out = path.join(ws.base, "out");
    const r = runCli(ws, ["restore", "--out", out]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(fs.readFileSync(path.join(out, rel)), bytes);
  } finally {
    cleanup(ws);
  }
});

test("restore: a file that fails to write is skipped and the manifest is still written", () => {
  const ws = makeWorkspace();
  try {
    const longName = "a".repeat(250);
    const long = path.join(ws.project, "src", longName);
    const ok = path.join(ws.project, "src", "ok.ts");
    claudeWriteLog(ws, [
      toolUse("r1", "Read", { file_path: long }, 0, ws.project),
      toolResult("r1", numberedRead(), 1, ws.project),
      toolUse("w1", "Write", { file_path: ok, content: "ok\n" }, 2, ws.project),
    ]);
    const out = path.join(ws.base, "out");
    const r = runCli(ws, ["restore", "--include-partial", "--out", out]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /NOT RESTORED .*: write failed/);
    assert.equal(fs.readFileSync(path.join(out, "src", "ok.ts"), "utf8"), "ok\n");
    assert.match(fs.readFileSync(path.join(out, "RECOVERY.md"), "utf8"), /^# unclobber recovery/);
    assert.deepEqual(fs.readdirSync(path.join(out, "src")), ["ok.ts"]);
  } finally {
    cleanup(ws);
  }
});

test("report: a failed command is shown as an error and JSON carries failed", () => {
  const ws = makeWorkspace();
  try {
    const lost = path.join(ws.project, "src", "lost.ts");
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: lost, content: "x\n" }, 0, ws.project),
      toolUse("b1", "Bash", { command: "rm -rf src/lost.ts" }, 1, ws.project),
      {
        type: "user",
        timestamp: iso(2),
        cwd: ws.project,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "b1", content: "Permission denied", is_error: true }],
        },
      },
    ]);
    const human = runCli(ws, [ws.project]);
    assert.equal(human.status, 0, human.stdout + human.stderr);
    assert.match(human.stdout, /command reported an error/);

    const json = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    const f = json.files.find((x) => x.path === "src/lost.ts");
    assert.ok(f, "lost file missing from JSON");
    assert.equal(f.cause.failed, true);
  } finally {
    cleanup(ws);
  }
});

test("restore: control characters are escaped in skip reasons", () => {
  const ws = makeWorkspace();
  try {
    const base = path.join(ws.project, "src", "a\u001b[31m");
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: base, content: "file\n" }, 0, ws.project),
      toolUse("w2", "Write", { file_path: path.join(base, "inner.ts"), content: "inner\n" }, 1, ws.project),
    ]);
    const out = path.join(ws.base, "out");
    const r = runCli(ws, ["restore", "--out", out]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /destination collision/);
    assert.ok(!r.stdout.includes("\u001b"), "raw ESC in a skip reason");
    assert.match(r.stdout, /\\x1b/);
  } finally {
    cleanup(ws);
  }
});
