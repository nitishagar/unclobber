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
  ROOT,
  runCli,
  sha256,
  snapshotTree,
  toolResult,
  toolUse,
  writeFiles,
} from "./helpers.js";

test("CLI basics: help, version, empty scan, unknown flags and bad directories", () => {
  const ws = makeWorkspace();
  try {
    const help = runCli(ws, ["--help"]);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /unclobber/);
    assert.match(help.stdout, /Exit codes/);
    const version = runCli(ws, ["--version"]);
    assert.equal(version.status, 0);
    assert.match(version.stdout, /^unclobber \d+\.\d+\.\d+/);

    const empty = runCli(ws, [ws.project]);
    assert.equal(empty.status, 0);
    assert.match(empty.stdout, /No lost files found/);
    assert.match(empty.stdout, /Not scanned: .*Codex/);

    const missing = runCli(ws, [path.join(ws.base, "nope")]);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /does not exist/);

    const badFlag = runCli(ws, ["--wat"]);
    assert.equal(badFlag.status, 2);
    assert.match(badFlag.stderr, /unknown option/);

    const badSince = runCli(ws, ["--since", "yesterday"]);
    assert.equal(badSince.status, 2);
    assert.match(badSince.stderr, /invalid --since/);

    const showMissing = runCli(ws, ["show", "src/nope.js"]);
    assert.equal(showMissing.status, 1);
    assert.match(showMissing.stdout, /No lost versions found/);

    const restoreMissing = runCli(ws, ["restore", "src/nope.js"]);
    assert.equal(restoreMissing.status, 2);
    assert.match(restoreMissing.stderr, /not a lost file/);

    const extra = runCli(ws, [ws.project, ws.project]);
    assert.equal(extra.status, 2);
  } finally {
    cleanup(ws);
  }
});

test("--session and --since narrow the scan", () => {
  const ws = makeWorkspace();
  try {
    const f1 = path.join(ws.project, "src/one.ts");
    const f2 = path.join(ws.project, "src/two.ts");
    claudeWriteLog(ws, [toolUse("w1", "Write", { file_path: f1, content: "one\n" }, 0, ws.project)], { sessionId: "sess-one" });
    claudeWriteLog(ws, [toolUse("w2", "Write", { file_path: f2, content: "two\n" }, 50, ws.project)], { sessionId: "sess-two" });
    const bySession = parseJson(runCli(ws, ["--json", "--session", "sess-two", ws.project]).stdout);
    assert.deepEqual(bySession.files.map((f) => f.path), ["src/two.ts"]);
    const since = parseJson(runCli(ws, ["--json", "--since", new Date(at(30)).toISOString(), ws.project]).stdout);
    assert.deepEqual(since.files.map((f) => f.path), ["src/two.ts"]);
    const relative = parseJson(runCli(ws, ["--json", "--since", "48h", ws.project]).stdout);
    assert.equal(relative.files.length, 2);
  } finally {
    cleanup(ws);
  }
});

test("report redacts secrets and escapes control characters; content never appears", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/secret.ts");
    const weird = path.join(ws.project, `src/bad\x1bname.ts`);
    const secret = "supersecretABC123456";
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: abs, content: "SECRET_CONTENT_DO_NOT_PRINT\n" }, 0, ws.project),
      toolUse("w2", "Write", { file_path: weird, content: "weird\n" }, 1, ws.project),
      toolUse("b1", "Bash", { command: `rm -rf src; echo token=${secret} \x1b[31mred\x1b[0m` }, 30, ws.project),
      toolResult("b1", "", 31, ws.project),
    ]);
    const human = runCli(ws, [ws.project], { cwd: ws.base });
    assert.equal(human.status, 0);
    assert.ok(!human.stdout.includes("SECRET_CONTENT_DO_NOT_PRINT"));
    assert.ok(!human.stdout.includes(secret));
    assert.ok(!human.stdout.includes("\x1b"));
    assert.match(human.stdout, /\[redacted\]/);
    assert.match(human.stdout, /\\x1b/);

    const json = runCli(ws, ["--json", ws.project]);
    assert.ok(!json.stdout.includes("SECRET_CONTENT_DO_NOT_PRINT"));
    assert.ok(!json.stdout.includes(secret));
    assert.ok(!json.stdout.includes("\x1b"));
    const j = parseJson(json.stdout);
    assert.equal(j.files.length, 2);

    const show = runCli(ws, ["show", "src/secret.ts"]);
    assert.ok(!show.stdout.includes("SECRET_CONTENT_DO_NOT_PRINT"));
    assert.ok(!show.stdout.includes(secret));
    assert.match(show.stdout, /\[redacted\]/);

    const out = path.join(ws.base, "recover");
    const restore = runCli(ws, ["restore", "--json", "--out", out]);
    assert.equal(restore.status, 0, restore.stderr);
    assert.ok(!restore.stdout.includes("SECRET_CONTENT_DO_NOT_PRINT"));
    const rj = parseJson(restore.stdout);
    assert.equal(rj.restored.length, 2);
    // Restored file content is intact (recovery works even when reports hide it).
    assert.equal(fs.readFileSync(path.join(out, "src/secret.ts"), "utf8"), "SECRET_CONTENT_DO_NOT_PRINT\n");
  } finally {
    cleanup(ws);
  }
});

test("scan is read-only, including git metadata", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    writeFiles(ws.project, { "README.md": "base\n", "src/keep.txt": "keep\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "initial"]);
    fs.unlinkSync(path.join(ws.project, "src/keep.txt"));
    const beforeProject = snapshotTree(ws.project);
    const beforeHome = snapshotTree(ws.home);
    const scan = runCli(ws, ["--json", ws.project]);
    assert.equal(scan.status, 0, scan.stderr);
    assert.deepEqual(snapshotTree(ws.project), beforeProject);
    assert.deepEqual(snapshotTree(ws.home), beforeHome);
  } finally {
    cleanup(ws);
  }
});

test("paths outside the project are ignored and a restore cannot escape its new folder", () => {
  const ws = makeWorkspace();
  try {
    const victim = path.join(ws.base, "victim.txt");
    writeFiles(ws.base, { "victim.txt": "untouched\n" });
    const inside = path.join(ws.project, "src/ok.txt");
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: path.join(ws.project, "../victim.txt"), content: "pwned\n" }, 0, ws.project),
      toolUse("w2", "Write", { file_path: inside, content: "safe\n" }, 1, ws.project),
    ]);
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.deepEqual(j.files.map((f) => f.path), ["src/ok.txt"]);

    const existing = path.join(ws.base, "already");
    fs.mkdirSync(existing);
    const refuse = runCli(ws, ["restore", "--out", existing]);
    assert.equal(refuse.status, 2);
    assert.match(refuse.stderr, /existing output directory/);
    assert.deepEqual(fs.readdirSync(existing), []);

    const link = path.join(ws.base, "link-out");
    fs.symlinkSync(existing, link);
    const refuseLink = runCli(ws, ["restore", "--out", link]);
    assert.equal(refuseLink.status, 2);
    assert.deepEqual(fs.readdirSync(existing), []);
    assert.equal(fs.readFileSync(victim, "utf8"), "untouched\n");
  } finally {
    cleanup(ws);
  }
});

test("tool is offline and uses only non-mutating git commands", () => {
  const files = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith(".js")) files.push(full);
    }
  };
  walk(path.join(ROOT, "bin"));
  walk(path.join(ROOT, "src"));
  let childProcessFiles = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    assert.ok(!/from\s+["']node:(http|https|net|dgram|tls)["']/.test(text), `${file} imports a network module`);
    assert.ok(!/\bfetch\s*\(/.test(text), `${file} calls fetch`);
    assert.ok(!/XMLHttpRequest/.test(text), `${file} uses XMLHttpRequest`);
    assert.ok(!/--lost-found/.test(text), `${file} uses forbidden git fsck flag`);
    if (/from\s+["']node:child_process["']/.test(text)) childProcessFiles.push(path.relative(ROOT, file));
  }
  assert.deepEqual(childProcessFiles, ["src/sources/git.js"]);
  const gitText = fs.readFileSync(path.join(ROOT, "src/sources/git.js"), "utf8");
  assert.ok(!/git\s*\(\s*repoRoot\s*,\s*\["gc"/.test(gitText));
  assert.ok(!/\[\s*["'](?:push|gc|clean|reset|checkout)["']/.test(gitText));
  assert.match(gitText, /GIT_OPTIONAL_LOCKS:\s*"0"/);
});

test("UX regressions: heredoc bodies are stripped and next command keeps dir and flags", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/app.js");
    claudeWriteLog(
      ws,
      [
        toolUse("w1", "Write", { file_path: abs, content: "body\n" }, 0, ws.project),
        toolUse("b1", "Bash", { command: "rm -rf src <<'EOF'\nSECRET_HEREDOC_BODY\nEOF" }, 30, ws.project),
        toolResult("b1", "", 31, ws.project),
      ],
      { sessionId: "sess-ux" },
    );
    const human = runCli(ws, [ws.project], { cwd: ws.base });
    assert.equal(human.status, 0);
    assert.ok(!human.stdout.includes("SECRET_HEREDOC_BODY"));
    assert.match(human.stdout, /deleted/);
    assert.match(human.stdout, new RegExp(`Next: cd ${ws.project.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} && npx unclobber restore`));

    const json = runCli(ws, ["--json", ws.project]);
    assert.ok(!json.stdout.includes("SECRET_HEREDOC_BODY"));
    const withFlags = runCli(ws, ["--session", "sess-ux", "--since", "100000h", ws.project], { cwd: ws.base });
    assert.match(withFlags.stdout, /Next: .*npx unclobber restore --session sess-ux --since /);
  } finally {
    cleanup(ws);
  }
});
