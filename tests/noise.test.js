import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { cleanup, claudeWriteLog, git, initGitRepo, iso, makeWorkspace, parseJson, runCli, sha256, toolUse, writeFiles } from "./helpers.js";
import { parseCauses, parseShellEffects } from "../src/causes.js";
import { scanGit } from "../src/sources/git.js";

function causesFor(ws, command) {
  return parseCauses({ command, cwd: ws.project, timestamp: 1 }, { home: ws.home });
}

function targetPaths(ws, command) {
  return causesFor(ws, command).flatMap((c) => c.targets.map((t) => t.path));
}

// ------------------------------------------------------------------ Phase 1: shell text is data

test("Path: unresolvable shell text produces no targets", () => {
  const ws = makeWorkspace();
  try {
    for (const cmd of [
      "rm -rf $B",
      "rm -rf $(date +%s)",
      "rm -rf `pwd`",
      "rm -rf <(ls)",
      "rm -rf +%s)",
      "rm -rf $UNKNOWN/src",
      "rm -rf ${UNKNOWN}/src",
      "rm -rf ~user/src",
    ]) {
      assert.deepEqual(targetPaths(ws, cmd), [], cmd);
    }
    assert.deepEqual(targetPaths(ws, "rm -rf 'src dir'"), [path.join(ws.project, "src dir")]);
  } finally {
    cleanup(ws);
  }
});

test("Path: a literal assignment expands and an unknown variable does not", () => {
  const ws = makeWorkspace();
  try {
    assert.deepEqual(targetPaths(ws, "C=/abs/path; rm -rf $C/x"), ["/abs/path/x"]);
    assert.deepEqual(targetPaths(ws, "export D=~/scratch; rm -rf $D/y"), [path.join(ws.home, "scratch/y")]);
    assert.deepEqual(targetPaths(ws, "rm -rf $C/x"), []);
    assert.deepEqual(targetPaths(ws, "C=/abs; rm -rf '$C/x'"), [path.join(ws.project, "$C/x")]);
  } finally {
    cleanup(ws);
  }
});

test("Path: an unresolvable cd blocks relative targets but not absolute ones", () => {
  const ws = makeWorkspace();
  try {
    assert.deepEqual(targetPaths(ws, "cd $UNKNOWN; rm -rf src"), []);
    assert.deepEqual(targetPaths(ws, "cd $UNKNOWN; rm -rf /abs/target"), ["/abs/target"]);
    assert.deepEqual(targetPaths(ws, "cd $UNKNOWN; cd /known; rm -rf src"), ["/known/src"]);
    assert.deepEqual(targetPaths(ws, "( cd /sub; rm -rf a ); rm -rf b"), ["/sub/a", path.join(ws.project, "b")]);
    assert.deepEqual(targetPaths(ws, "cd $UNKNOWN; rm -rf ."), []);
  } finally {
    cleanup(ws);
  }
});

test("Path: quoted text and heredoc bodies are not commands or redirects", () => {
  const ws = makeWorkspace();
  try {
    for (const cmd of [
      'echo "rm -rf src"',
      'git commit -m "rm -rf src"',
      'node -e "require(\'fs\').rmSync(\'src\', {recursive: true})"',
      'python3 -c "import shutil; shutil.rmtree(\'src\')"',
      'tmux send-keys "rm -rf src" Enter',
      'grep -r "rm -rf" src',
      'printf "%s\\n" ">" src/x.ts',
    ]) {
      assert.deepEqual(targetPaths(ws, cmd), [], cmd);
    }
    const heredoc = causesFor(ws, "cat > notes.md <<'EOF'\nrm -rf src\nEOF");
    assert.deepEqual(heredoc.flatMap((c) => c.targets.map((t) => t.path)), [path.join(ws.project, "notes.md")]);
  } finally {
    cleanup(ws);
  }
});

function claudeResult(id, content, seconds, { isError = false } = {}) {
  return {
    type: "user",
    timestamp: iso(seconds),
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] },
  };
}

test("Path: pushd, popd and cd - keep the cwd honest", () => {
  const ws = makeWorkspace();
  try {
    assert.deepEqual(targetPaths(ws, "pushd sub; popd; rm -rf a.txt"), [path.join(ws.project, "a.txt")]);
    assert.deepEqual(targetPaths(ws, "cd -; rm -rf a"), []);
    assert.deepEqual(targetPaths(ws, "cd /sub; cd -; rm -rf a"), [path.join(ws.project, "a")]);
  } finally {
    cleanup(ws);
  }
});

test("Path: quoted filenames keep their literal characters", () => {
  const ws = makeWorkspace();
  try {
    assert.deepEqual(targetPaths(ws, "rm -rf 'file (1).txt'"), [path.join(ws.project, "file (1).txt")]);
    assert.deepEqual(targetPaths(ws, 'rm -rf "a<b>.txt"'), [path.join(ws.project, "a<b>.txt")]);
  } finally {
    cleanup(ws);
  }
});

test("Path: an in-place edit is a change, not an overwrite loss", () => {
  const ws = makeWorkspace();
  try {
    writeFiles(ws.project, { "a.ts": "v2\n" });
    claudeWriteLog(ws, [
      toolUse("w", "Write", { file_path: path.join(ws.project, "a.ts"), content: "v1\n" }, 0, ws.project),
      claudeResult("w", "ok", 1),
      toolUse("s", "Bash", { command: "sed -i s/v1/v2/ a.ts" }, 5, ws.project),
      claudeResult("s", "", 6),
    ]);
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.deepEqual(j.files, []);
  } finally {
    cleanup(ws);
  }
});

test("Path: clustered in-place flags are recognised and scripts are not files", () => {
  const ws = makeWorkspace();
  try {
    const a = path.join(ws.project, "a.ts");
    const changed = (cmd) => parseShellEffects(cmd, ws.project, { home: ws.home }).changed.map((c) => c.path);
    for (const cmd of [
      "sed -Ei s/v1/v2/ a.ts",
      "sed -ni p a.ts",
      "sed -i.bak s/v1/v2/ a.ts",
      "perl -pi -e s/v1/v2/ a.ts",
      "perl -i.bak -pe s/v1/v2/ a.ts",
    ]) {
      assert.deepEqual(changed(cmd), [a], cmd);
    }
    assert.deepEqual(changed("sed -i -e s/v1/v2/ a.ts"), [a]);
  } finally {
    cleanup(ws);
  }
});

test("Path: a redirect that replaces a file is still an overwrite loss", () => {
  const ws = makeWorkspace();
  try {
    writeFiles(ws.project, { "a.ts": "x\n" });
    claudeWriteLog(ws, [
      toolUse("w", "Write", { file_path: path.join(ws.project, "a.ts"), content: "v1\n" }, 0, ws.project),
      claudeResult("w", "ok", 1),
      toolUse("s", "Bash", { command: "echo x > a.ts" }, 5, ws.project),
      claudeResult("s", "", 6),
    ]);
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    const f = j.files.find((x) => x.path === "a.ts");
    assert.ok(f, JSON.stringify(j.files));
    assert.equal(f.lostKind, "overwritten");
    assert.equal(f.sha256, sha256("v1\n"));
  } finally {
    cleanup(ws);
  }
});

test("Evidence: a scratch file removed and recreated in one command is not a loss", () => {
  const ws = makeWorkspace();
  try {
    claudeWriteLog(ws, [
      toolUse("s", "Bash", { command: 'D=sub; rm -rf $D && mkdir -p out && echo hi > "$D/x"' }, 5, ws.project),
      claudeResult("s", "", 6),
    ]);
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.deepEqual(j.files, []);
  } finally {
    cleanup(ws);
  }
});

test("Path: escaped and assigned values are expanded only when certain", () => {
  const ws = makeWorkspace();
  try {
    assert.deepEqual(targetPaths(ws, 'rm -rf "\\$HOME/x"'), [path.join(ws.project, "$HOME/x")]);
    assert.deepEqual(targetPaths(ws, "HOME=/tmp; rm -rf $HOME/x"), ["/tmp/x"]);
    assert.deepEqual(targetPaths(ws, 'rm -rf "unterminated'), []);
  } finally {
    cleanup(ws);
  }
});

// ------------------------------------------------------------------ Phase 2: evidence must prove existence here

test("Evidence: changed alone is not a loss but an explicit delete cause reports it", () => {
  const ws = makeWorkspace();
  const scan = () => parseJson(runCli(ws, ["--json", ws.project]).stdout);
  try {
    claudeWriteLog(ws, [
      toolUse("s", "Bash", { command: "sed -i s/a/b/ src/a.ts" }, 10, ws.project),
      claudeResult("s", "", 11),
    ]);
    assert.equal(scan().files.length, 0, "a changed event alone is not a loss");

    claudeWriteLog(ws, [
      toolUse("s", "Bash", { command: "sed -i s/a/b/ src/a.ts" }, 10, ws.project),
      claudeResult("s", "", 11),
      toolUse("r", "Bash", { command: "rm -rf src" }, 20, ws.project),
      claudeResult("r", "", 21),
    ]);
    const explicit = scan();
    assert.equal(explicit.files.some((f) => f.path === "src/a.ts"), true, JSON.stringify(explicit.files));

    claudeWriteLog(ws, [
      toolUse("s", "Bash", { command: "sed -i s/a/b/ src/a.ts" }, 10, ws.project),
      claudeResult("s", "", 11),
      toolUse("r", "Bash", { command: "rm -rf ." }, 20, ws.project),
      claudeResult("r", "", 21),
    ]);
    assert.equal(scan().files.length, 0, "a project-wide . cause is not explicit");
  } finally {
    cleanup(ws);
  }
});

test("Evidence: a committed deletion is not lost, a missing tracked file is Full", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    writeFiles(ws.project, { "a.txt": "deleted on purpose\n", "b.txt": "still tracked\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "init"]);
    git(ws.project, ["rm", "-q", "a.txt"]);
    git(ws.project, ["commit", "-q", "-m", "remove a"]);
    fs.unlinkSync(path.join(ws.project, "b.txt"));
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.equal(j.files.some((f) => f.path === "a.txt"), false, JSON.stringify(j.files));
    const b = j.files.find((f) => f.path === "b.txt");
    assert.ok(b, JSON.stringify(j.files));
    assert.equal(b.status, "Full");
  } finally {
    cleanup(ws);
  }
});

test("Evidence: newer uncommitted content survives a committed deletion", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    writeFiles(ws.project, { "c.txt": "v1\n" });
    git(ws.project, ["add", "."]);
    const commit = (date, msg) => {
      const r = spawnSync("git", ["commit", "-q", "-m", msg], {
        cwd: ws.project,
        encoding: "utf8",
        env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      });
      if (r.status !== 0) throw new Error(r.stderr);
    };
    commit("2026-12-23T09:00:00Z", "init");
    claudeWriteLog(ws, [toolUse("w", "Write", { file_path: path.join(ws.project, "c.txt"), content: "v2\n" }, 10, ws.project)]);
    git(ws.project, ["rm", "-q", "c.txt"]);
    commit("2026-12-23T11:00:00Z", "remove c");
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    const f = j.files.find((x) => x.path === "c.txt");
    assert.ok(f, JSON.stringify(j.files));
    assert.equal(f.sha256, sha256("v2\n"));
  } finally {
    cleanup(ws);
  }
});

// ------------------------------------------------------------------ Phase 3: busy healthy session

function listFilesRec(root) {
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) out.push(path.relative(root, full).split(path.sep).join("/"));
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out.sort();
}

function buildBusySession(ws) {
  const P = ws.project;
  initGitRepo(P);
  writeFiles(P, {
    "src/app.ts": "export const a = 1;\n",
    "src/lib.ts": "export const lib = 1;\n",
    "src/keep.ts": "export const keep = 1;\n",
    "docs/notes.md": "# notes\n",
    "build.log": "log\n",
  });
  git(P, ["add", "."]);
  git(P, ["commit", "-q", "-m", "init"]);
  writeFiles(P, {
    "src/app.ts": "export const a = 2;\n",
    "src/app.bak": "export const a = 2;\n",
    "src/out.txt": "hi\n",
    "src/tmp.txt": "temporary\n",
    "src/moved.txt": "temporary\n",
    "build.log": "log\nlog\n",
  });
  fs.writeFileSync(path.join(P, "scratch.log"), "scratch\n");
  fs.unlinkSync(path.join(P, "scratch.log")); // scratch output, gone again
  git(P, ["add", "."]);
  git(P, ["commit", "-q", "-m", "session work"]);
  const wtA = path.join(ws.base, "wt-a");
  const wtB = path.join(ws.base, "wt-b");
  git(P, ["worktree", "add", "-q", "-b", "branch-a", wtA]);
  git(P, ["worktree", "add", "-q", "-b", "branch-b", wtB]);
  writeFiles(wtA, { "docs/only-a.md": "only in worktree a\n", "dist/bundle.js": "ignored build output\n", ".gitignore": "dist/\n" });
  writeFiles(wtB, { "only-b.ts": "only in worktree b\n" });

  const srcFiles = listFilesRec(path.join(P, "src"));
  const logFile = claudeWriteLog(ws, [
    toolUse("b1", "Bash", { command: "C=$PWD/src; echo hi > $C/out.txt" }, 0, P),
    claudeResult("b1", "", 1),
    toolUse("b2", "Bash", { command: "export D=$HOME/.cache; echo x > $D/x.log" }, 2, P),
    claudeResult("b2", "", 3),
    toolUse("b3", "Bash", { command: "sed -i s/a/b/ src/app.ts" }, 4, P),
    claudeResult("b3", "", 5),
    toolUse("b4", "Bash", { command: "echo more >> src/app.ts" }, 6, P),
    claudeResult("b4", "", 7),
    toolUse("b5", "Bash", { command: "cat > docs/notes.md <<'EOF'\nrm -rf src\nEOF" }, 8, P),
    claudeResult("b5", "", 9),
    toolUse("b6", "Bash", { command: "echo log | tee -a build.log" }, 10, P),
    claudeResult("b6", "", 11),
    toolUse("b7", "Bash", { command: 'git commit -am "wip"' }, 12, P),
    claudeResult("b7", "", 13),
    toolUse("b8", "Bash", { command: 'node -e "require(\'fs\').rmSync(\'src\',{recursive:true})"' }, 14, P),
    claudeResult("b8", "", 15),
    toolUse("b9", "Bash", { command: 'tmux send-keys "rm -rf src" Enter' }, 16, P),
    claudeResult("b9", "", 17),
    toolUse("b10", "Bash", { command: 'grep -r "rm -rf" .' }, 18, P),
    claudeResult("b10", "", 19),
    toolUse("b11", "Bash", { command: "rm -rf $UNKNOWN" }, 20, P),
    claudeResult("b11", "", 21),
    toolUse("b12", "Bash", { command: "cd $UNKNOWN; rm -rf ." }, 22, P),
    claudeResult("b12", "", 23),
    toolUse("b13", "Bash", { command: "cd src && cp app.ts app.bak" }, 24, P),
    claudeResult("b13", "", 25),
    toolUse("b14", "Bash", { command: "rm -rf src" }, 26, P),
    claudeResult("b14", "Permission denied", 27, { isError: true }),
    toolUse("b15", "Bash", { command: "mv src/tmp.txt src/moved.txt" }, 28, P),
    claudeResult("b15", "", 29),
    toolUse("b16", "Bash", { command: "ls src" }, 30, P),
    claudeResult("b16", srcFiles.join("\n") + "\n", 31),
  ]);
  return { logFile, srcFiles };
}

test("Busy session: a healthy project reports 0 lost", () => {
  const ws = makeWorkspace();
  try {
    buildBusySession(ws);
    const healthy = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.deepEqual(healthy.files.map((f) => f.path), [], JSON.stringify(healthy.files));
  } finally {
    cleanup(ws);
  }
});

test("Busy session: one real rm -rf src reports exactly the src files", () => {
  const ws = makeWorkspace();
  try {
    const { logFile, srcFiles } = buildBusySession(ws);
    const P = ws.project;
    fs.appendFileSync(logFile, JSON.stringify({ sessionId: "sess-busy", cwd: P, ...toolUse("r2", "Bash", { command: "rm -rf src" }, 40, P) }) + "\n");
    fs.appendFileSync(logFile, JSON.stringify({ sessionId: "sess-busy", cwd: P, ...claudeResult("r2", "", 41) }) + "\n");
    fs.rmSync(path.join(P, "src"), { recursive: true, force: true });
    const after = parseJson(runCli(ws, ["--json", P]).stdout);
    const reported = after.files.map((f) => f.path).sort();
    assert.deepEqual(reported, srcFiles.map((p) => `src/${p}`).sort(), JSON.stringify(after.files.map((f) => [f.path, f.status, f.description])));
  } finally {
    cleanup(ws);
  }
});

test("Git: a symlink in a sibling worktree is not read", () => {
  const ws = makeWorkspace();
  try {
    initGitRepo(ws.project);
    writeFiles(ws.project, { "README.md": "base\n" });
    git(ws.project, ["add", "."]);
    git(ws.project, ["commit", "-q", "-m", "init"]);
    const sibling = path.join(ws.base, "sibling-wt");
    git(ws.project, ["worktree", "add", "-q", "-b", "side", sibling]);
    const secret = path.join(ws.base, "secret.txt");
    fs.writeFileSync(secret, "TOP SECRET\n");
    fs.symlinkSync(secret, path.join(sibling, "leak.txt"));
    git(sibling, ["add", "leak.txt"]);
    const res = scanGit({ targetRoot: ws.project, realRoot: ws.project, knownPaths: new Set([path.join(ws.project, "leak.txt")]) });
    assert.deepEqual(res.events.filter((e) => e.path === path.join(ws.project, "leak.txt")).map((e) => e.content), []);
  } finally {
    cleanup(ws);
  }
});

test("Evidence: a multi-target cause does not make a project-wide delete explicit", () => {
  const ws = makeWorkspace();
  try {
    claudeWriteLog(ws, [
      toolUse("s", "Bash", { command: "sed -i s/a/b/ src/a.ts" }, 10, ws.project),
      claudeResult("s", "", 11),
      toolUse("r", "Bash", { command: "rm -rf . docs" }, 20, ws.project),
      claudeResult("r", "", 21),
    ]);
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.deepEqual(j.files, []);
  } finally {
    cleanup(ws);
  }
});
