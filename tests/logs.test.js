import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  cleanup,
  claudeProjectDir,
  claudeWriteLog,
  iso,
  makeWorkspace,
  parseJson,
  runCli,
  sha256,
  toolResult,
  toolUse,
  writeCodexLog,
  writeFiles,
} from "./helpers.js";
import { scanProject } from "../src/scan.js";
import { parseReadLikeBash, scanClaude } from "../src/sources/claude.js";
import { scanCodex } from "../src/sources/codex.js";
import { causeMatchesTarget, parseCauses, parseShellEffects } from "../src/causes.js";

const ENV_KEYS = [
  "HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "XDG_CONFIG_HOME",
  "HISTFILE",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
];

function withEnv(ws, fn) {
  const saved = {};
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    if (ws.env[k] !== undefined) process.env[k] = ws.env[k];
  }
  try {
    return fn();
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function claudeResult(id, content, ts, { isError = false } = {}) {
  return {
    type: "user",
    timestamp: iso(ts),
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }],
    },
  };
}

function codexMeta(ws, ts = 0, id = "codex-1") {
  return { timestamp: iso(ts), type: "session_meta", payload: { id, timestamp: iso(ts), cwd: ws.project } };
}

// ---------------------------------------------------------------- Phase 1

test("P1 Claude: a denied Edit is not applied", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/app.ts");
    const echoed = path.join(ws.project, "src/echo.ts");
    writeFiles(ws.project, { "src/app.ts": "ORIGINAL\n" });
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: abs, content: "ORIGINAL\n" }, 0, ws.project),
      claudeResult("w1", "File created successfully", 1),
      toolUse("e1", "Edit", { file_path: abs, old_string: "ORIGINAL", new_string: "DENIED-EDIT" }, 10, ws.project),
      claudeResult("e1", "The user doesn't want to take this action", 11, { isError: true }),
      toolUse("w2", "Write", { file_path: echoed, content: "x\n" }, 20, ws.project),
      claudeResult("w2", "File created successfully", 21),
      toolUse("e2", "Edit", { file_path: echoed, old_string: "x", new_string: "throw 'Permission denied: not allowed'" }, 30, ws.project),
      claudeResult("e2", "The file has been updated. Here is the result of running `cat -n`:\n 1\tthrow 'Permission denied: not allowed'\n", 31),
    ]);
    fs.rmSync(abs, { force: true });
    fs.rmSync(echoed, { force: true });
    const scan = runCli(ws, ["--json", ws.project]);
    const j = parseJson(scan.stdout);
    assert.equal(j.counts.lost, 2);
    const a = j.files.find((f) => f.path === "src/app.ts");
    const b = j.files.find((f) => f.path === "src/echo.ts");
    assert.equal(a.status, "Full");
    assert.equal(a.sha256, sha256("ORIGINAL\n"));
    assert.equal(b.status, "Full");
    assert.equal(b.sha256, sha256("throw 'Permission denied: not allowed'\n"), "a successful edit that echoes error words is applied");
  } finally {
    cleanup(ws);
  }
});

test("P1 Claude: a denied Write does not replace an earlier Write", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/app.ts");
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: abs, content: "GOOD\n" }, 0, ws.project),
      claudeResult("w1", "File created successfully", 1),
      toolUse("w2", "Write", { file_path: abs, content: "DENIED-WRITE\n" }, 10, ws.project),
      claudeResult("w2", "The user doesn't want to take this action", 11, { isError: true }),
    ]);
    fs.rmSync(abs, { force: true });
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.equal(j.files[0].status, "Full");
    assert.equal(j.files[0].sha256, sha256("GOOD\n"));
  } finally {
    cleanup(ws);
  }
});

test("P1 Codex: a failed apply_patch is not applied", () => {
  const ws = makeWorkspace();
  try {
    const add = ["*** Begin Patch", "*** Add File: src/a.ts", "+line1", "*** End Patch"].join("\n");
    const upd = ["*** Begin Patch", "*** Update File: src/a.ts", "@@", "-line1", "+line2", "*** End Patch"].join("\n");
    const addC = ["*** Begin Patch", "*** Add File: src/c.ts", "+c1", "*** End Patch"].join("\n");
    const updC = ["*** Begin Patch", "*** Update File: src/c.ts", "@@", "-c1", "+c2", "*** End Patch"].join("\n");
    const addD = ["*** Begin Patch", "*** Add File: src/d.ts", "+d1", "*** End Patch"].join("\n");
    const updD = ["*** Begin Patch", "*** Update File: src/d.ts", "@@", "-d1", "+d2", "*** End Patch"].join("\n");
    const absE = path.join(ws.project, "src/e.ts");
    writeCodexLog(ws, [
      codexMeta(ws, 0, "codex-failpatch"),
      { timestamp: iso(5), type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: add, call_id: "p1" } },
      { timestamp: iso(6), type: "response_item", payload: { type: "custom_tool_call_output", call_id: "p1", output: "Success. Updated the following files:\nA src/a.ts" } },
      { timestamp: iso(10), type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: upd, call_id: "p2" } },
      { timestamp: iso(11), type: "response_item", payload: { type: "custom_tool_call_output", call_id: "p2", output: "Error: Failed to patch: context not found" } },
      { timestamp: iso(15), type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: addC, call_id: "p3" } },
      { timestamp: iso(16), type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: updC, call_id: "p4" } },
      { timestamp: iso(17), type: "response_item", payload: { type: "custom_tool_call_output", call_id: "p4", output: "Failed to patch: context not found" } },
      { timestamp: iso(20), type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: addD, call_id: "p5" } },
      { timestamp: iso(21), type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: updD, call_id: "p6" } },
      { timestamp: iso(22), type: "response_item", payload: { type: "function_call_output", call_id: "p6", output: "", exit_code: 1 } },
      { timestamp: iso(25), type: "event_msg", payload: { type: "patch_apply_begin", call_id: "pa1", changes: { [absE]: { type: "add", content: "e1\n" } } } },
      { timestamp: iso(26), type: "event_msg", payload: { type: "patch_apply_end", call_id: "pa1", success: false, changes: { [absE]: { type: "add", content: "e1\n" } } } },
    ]);
    fs.rmSync(path.join(ws.project, "src"), { recursive: true, force: true });
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    const byPath = (p) => j.files.find((f) => f.path === p);
    assert.equal(byPath("src/a.ts").sha256, sha256("line1\n"));
    assert.equal(byPath("src/c.ts").sha256, sha256("c1\n"));
    assert.equal(byPath("src/d.ts").sha256, sha256("d1\n"));
    assert.equal(byPath("src/e.ts"), undefined);
  } finally {
    cleanup(ws);
  }
});

test("P1 Claude: a failed ls output invents no paths", () => {
  const ws = makeWorkspace();
  try {
    claudeWriteLog(ws, [
      toolUse("b1", "Bash", { command: "ls src" }, 0, ws.project),
      claudeResult("b1", "ls: cannot access 'src': No such file or directory", 1, { isError: true }),
    ]);
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.equal(j.counts.lost, 0);
  } finally {
    cleanup(ws);
  }
});

test("P1 Codex: a failed exec output invents no paths", () => {
  const ws = makeWorkspace();
  try {
    writeCodexLog(ws, [
      codexMeta(ws, 0, "codex-faill"),
      { timestamp: iso(2), type: "event_msg", payload: { type: "exec_command_begin", call_id: "e1", command: ["bash", "-lc", "ls src"] } },
      { timestamp: iso(3), type: "event_msg", payload: { type: "exec_command_end", call_id: "e1", stdout: "ls: cannot access 'src': No such file or directory", exit_code: 1 } },
    ]);
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.equal(j.counts.lost, 0);

    const wrap = {
      json: (out, code) => JSON.stringify({ output: out, metadata: { exit_code: code, duration_seconds: 0 } }),
      text: (out, code) => `Exit code: ${code}\nWall time: 0 seconds\nOutput:\n${out}`,
      exec: (out, code) => `Chunk ID: ab12\nWall time: 0.05 seconds\nProcess exited with code ${code}\nOriginal token count: 7\nOutput:\n${out}`,
    };
    const cases = [
      { name: "failed ls", cmd: "ls src", out: "ls: cannot access 'src': No such file or directory\n", code: 2, check: (events) => assert.equal(events.filter((e) => e.kind === "seen").length, 0) },
      { name: "ok ls", cmd: "ls src", out: "ghost.ts\n", code: 0, check: (events, w) => assert.ok(events.some((e) => e.kind === "seen" && e.path === path.join(w.project, "src/ghost.ts"))) },
      { name: "failed cat", cmd: "cat src/readme.txt", out: "cat: src/readme.txt: No such file or directory\n", code: 1, check: (events) => assert.equal(events.filter((e) => e.kind === "fragment").length, 0) },
      { name: "ok cat", cmd: "cat src/readme.txt", out: "hello\n", code: 0, check: (events) => { const f = events.find((e) => e.kind === "fragment"); assert.ok(f); assert.equal(f.content, "hello"); } },
    ];
    for (const fmt of Object.keys(wrap)) {
      for (const c of cases) {
        const w = makeWorkspace();
        try {
          writeCodexLog(w, [
            codexMeta(w, 0, "codex-wrap"),
            { timestamp: iso(2), type: "response_item", payload: { type: "function_call", name: "shell", call_id: "c1", arguments: JSON.stringify({ command: ["bash", "-lc", c.cmd] }) } },
            { timestamp: iso(3), type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: wrap[fmt](c.out, c.code) } },
          ]);
          const { events } = scanCodexFixture(w);
          c.check(events, w);
        } finally {
          cleanup(w);
        }
      }
    }
  } finally {
    cleanup(ws);
  }
});

test("P1 Claude: a failed cat is not a Partial fragment", () => {
  const ws = makeWorkspace();
  try {
    claudeWriteLog(ws, [
      toolUse("b1", "Bash", { command: "cat src/missing.ts" }, 0, ws.project),
      claudeResult("b1", "cat: src/missing.ts: No such file or directory", 1, { isError: true }),
    ]);
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.equal(j.counts.lost, 0);
  } finally {
    cleanup(ws);
  }
});

test("P1 Claude: a failed rm cause carries failed true", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/app.ts");
    claudeWriteLog(ws, [
      toolUse("w1", "Write", { file_path: abs, content: "hello\n" }, 0, ws.project),
      claudeResult("w1", "File created successfully", 1),
      toolUse("b1", "Bash", { command: `rm -rf ${path.join(ws.project, "src")}` }, 10, ws.project),
      claudeResult("b1", "Permission denied", 11, { isError: true }),
    ]);
    fs.rmSync(path.join(ws.project, "src"), { recursive: true, force: true });
    const result = withEnv(ws, () => scanProject({ root: ws.project, home: ws.home }));
    const cause = result.causes.find((c) => /rm -rf/.test(c.command));
    assert.ok(cause, "the failed rm is kept as a possible cause");
    assert.equal(cause.failed, true);
    const file = result.files.find((f) => f.path === "src/app.ts");
    assert.equal(file.cause?.failed, true);
  } finally {
    cleanup(ws);
  }
});

test("P1 Claude: a tool call without a result keeps its event", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/orphan.ts");
    claudeWriteLog(ws, [toolUse("w1", "Write", { file_path: abs, content: "orphan\n" }, 0, ws.project)]);
    fs.rmSync(abs, { force: true });
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.equal(j.files[0].status, "Full");
    assert.equal(j.files[0].sha256, sha256("orphan\n"));
  } finally {
    cleanup(ws);
  }
});

// ---------------------------------------------------------------- Phase 2

function scanClaudeFixture(ws) {
  return withEnv(ws, () => scanClaude({ targetRoot: ws.project, realRoot: ws.project, home: ws.home }));
}

function scanCodexFixture(ws) {
  return withEnv(ws, () => scanCodex({ targetRoot: ws.project, realRoot: ws.project, home: ws.home }));
}

test("P2 Claude: sed -i after a Write emits changed", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/a.ts");
    claudeWriteLog(ws, [
      toolUse("w", "Write", { file_path: abs, content: "v1\n" }, 0, ws.project),
      claudeResult("w", "ok", 1),
      toolUse("s", "Bash", { command: "sed -i s/v1/v2/ src/a.ts" }, 10, ws.project),
      claudeResult("s", "", 11),
    ]);
    const { events } = scanClaudeFixture(ws);
    const changed = events.filter((e) => e.kind === "changed" && e.path === abs);
    assert.equal(changed.length, 1);
    assert.equal(changed[0].source, "claude-log");
    assert.ok(Number.isFinite(changed[0].timestamp));
    assert.ok("seq" in changed[0]);
    assert.match(changed[0].description, /changed/i);
  } finally {
    cleanup(ws);
  }
});

test("P2 Claude: append redirect emits changed", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/a.ts");
    claudeWriteLog(ws, [
      toolUse("w", "Write", { file_path: abs, content: "v1\n" }, 0, ws.project),
      claudeResult("w", "ok", 1),
      toolUse("s", "Bash", { command: "echo more >> src/a.ts" }, 10, ws.project),
      claudeResult("s", "", 11),
    ]);
    const { events } = scanClaudeFixture(ws);
    const changed = events.filter((e) => e.kind === "changed" && e.path === abs);
    assert.equal(changed.length, 1);
    assert.match(changed[0].description, /append/i);
  } finally {
    cleanup(ws);
  }
});

test("P2 Claude: NotebookEdit emits changed on success and none on failure", () => {
  const ws = makeWorkspace();
  try {
    const okNb = path.join(ws.project, "ok.ipynb");
    const deniedNb = path.join(ws.project, "denied.ipynb");
    claudeWriteLog(ws, [
      toolUse("n1", "NotebookEdit", { notebook_path: okNb, cell_id: "c1", new_source: "print(1)\n", edit_mode: "replace" }, 0, ws.project),
      claudeResult("n1", "Cell updated", 1),
      toolUse("n2", "NotebookEdit", { notebook_path: deniedNb, cell_id: "c2", new_source: "print(2)\n", edit_mode: "replace" }, 2, ws.project),
      claudeResult("n2", "The user doesn't want to take this action", 3, { isError: true }),
    ]);
    const { events } = scanClaudeFixture(ws);
    assert.equal(events.filter((e) => e.kind === "changed" && e.path === okNb).length, 1);
    assert.equal(events.filter((e) => e.kind === "changed" && e.path === deniedNb).length, 0);
    const changed = events.find((e) => e.kind === "changed" && e.path === okNb);
    assert.ok("seq" in changed, "K3 changed events carry seq");
  } finally {
    cleanup(ws);
  }
});

test("P2 Claude: a failed sed emits changed", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/a.ts");
    claudeWriteLog(ws, [
      toolUse("w", "Write", { file_path: abs, content: "v1\n" }, 0, ws.project),
      claudeResult("w", "ok", 1),
      toolUse("s", "Bash", { command: "sed -i s/v1/v2/ src/a.ts" }, 10, ws.project),
      claudeResult("s", "Permission denied", 11, { isError: true }),
    ]);
    const { events } = scanClaudeFixture(ws);
    assert.equal(events.filter((e) => e.kind === "changed" && e.path === abs).length, 1, "a failed command may still have changed the file");
  } finally {
    cleanup(ws);
  }
});

test("P2 Codex: Move emits rename and keeps the source cause carrier", () => {
  const ws = makeWorkspace();
  try {
    const absA = path.join(ws.project, "src/a.ts");
    const absB = path.join(ws.project, "src/b.ts");
    const add = ["*** Begin Patch", "*** Add File: src/a.ts", "+line1", "*** End Patch"].join("\n");
    const move = ["*** Begin Patch", "*** Update File: src/a.ts", "*** Move to: src/b.ts", "@@", "-line1", "+line2", "*** End Patch"].join("\n");
    writeCodexLog(ws, [
      codexMeta(ws, 0, "codex-move"),
      { timestamp: iso(5), type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: add, call_id: "p1" } },
      { timestamp: iso(10), type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: move, call_id: "p2" } },
    ]);
    const { events } = scanCodexFixture(ws);
    const del = events.find((e) => e.kind === "delete" && e.path === absA);
    const ren = events.find((e) => e.kind === "rename");
    assert.ok(del, "the source delete carries the cause");
    assert.equal(del.movedTo, absB);
    assert.ok(ren, "a rename event is emitted");
    assert.equal(ren.path, absB);
    assert.equal(ren.fromPath, absA);
    assert.ok(events.indexOf(ren) > events.indexOf(del), "the rename is the last removal");
  } finally {
    cleanup(ws);
  }
});

test("P2 Codex: a later rm of the Move destination keeps its cause", () => {
  const ws = makeWorkspace();
  try {
    const absA = path.join(ws.project, "src/a.ts");
    const absB = path.join(ws.project, "src/b.ts");
    const add = ["*** Begin Patch", "*** Add File: src/a.ts", "+line1", "*** End Patch"].join("\n");
    const move = ["*** Begin Patch", "*** Update File: src/a.ts", "*** Move to: src/b.ts", "@@", "-line1", "+line2", "*** End Patch"].join("\n");
    writeCodexLog(ws, [
      codexMeta(ws, 0, "codex-move2"),
      { timestamp: iso(5), type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: add, call_id: "p1" } },
      { timestamp: iso(10), type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: move, call_id: "p2" } },
      { timestamp: iso(20), type: "response_item", payload: { type: "function_call", name: "shell", arguments: JSON.stringify({ command: `rm -rf ${absB}` }), call_id: "c1" } },
      { timestamp: iso(21), type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "" } },
      { timestamp: iso(30), type: "response_item", payload: { type: "function_call", name: "shell", arguments: JSON.stringify({ command: "sed -i s/line2/line3/ src/b.ts" }), call_id: "s1" } },
      { timestamp: iso(31), type: "response_item", payload: { type: "function_call_output", call_id: "s1", output: "" } },
    ]);
    const { events } = scanCodexFixture(ws);
    assert.ok(events.some((e) => e.kind === "rename" && e.path === absB));
    assert.ok(events.some((e) => e.kind === "changed" && e.path === absB), "an empty-output shell command still emits effects");
    const result = withEnv(ws, () => scanProject({ root: ws.project, home: ws.home }));
    assert.ok(result.causes.some((c) => (c.targets || []).some((t) => t.path === absB)), "the rm of the destination is a cause");
  } finally {
    cleanup(ws);
  }
});

test("P2 causes: mv source target carries movedTo", () => {
  const ws = makeWorkspace();
  try {
    fs.mkdirSync(path.join(ws.project, "destdir"));
    const src = path.join(ws.project, "a.txt");
    const c1 = parseCauses({ command: "mv a.txt destdir", cwd: ws.project, timestamp: 1 }, { home: ws.home });
    const t1 = c1[0].targets.find((t) => t.path === src);
    assert.equal(t1.movedTo, path.join(ws.project, "destdir", "a.txt"));
    const c2 = parseCauses({ command: "mv a.txt b.txt", cwd: ws.project, timestamp: 1 }, { home: ws.home });
    const t2 = c2[0].targets.find((t) => t.path === src);
    assert.equal(t2.movedTo, path.join(ws.project, "b.txt"));
    const c3 = parseCauses({ command: "mv a.txt lib/", cwd: ws.project, timestamp: 1 }, { home: ws.home });
    const t3 = c3[0].targets.find((t) => t.path === src);
    assert.equal(t3.movedTo, path.join(ws.project, "lib", "a.txt"), "a trailing slash means a directory even when it is gone");
    const c4 = parseCauses({ command: "mv a.txt b.txt lib/", cwd: ws.project, timestamp: 1 }, { home: ws.home });
    const t4 = c4[0].targets.find((t) => t.path === src);
    assert.equal(t4.movedTo, path.join(ws.project, "lib", "a.txt"), "several sources mean a directory destination");
  } finally {
    cleanup(ws);
  }
});

test("P2 Codex: local_shell_call command and working directory are used", () => {
  const ws = makeWorkspace();
  try {
    const sub = path.join(ws.project, "sub");
    fs.mkdirSync(sub, { recursive: true });
    writeCodexLog(ws, [
      codexMeta(ws, 0, "codex-local"),
      {
        timestamp: iso(5),
        type: "response_item",
        payload: {
          type: "local_shell_call",
          call_id: "l1",
          action: { type: "exec", command: ["bash", "-lc", "rm -rf src"], working_directory: sub },
        },
      },
    ]);
    const { events } = scanCodexFixture(ws);
    const bash = events.find((e) => e.kind === "bash");
    assert.ok(bash, "the local_shell_call command is recorded");
    assert.equal(bash.command, "rm -rf src");
    assert.equal(bash.cwd, sub);
    const result = withEnv(ws, () => scanProject({ root: ws.project, home: ws.home }));
    assert.ok(result.causes.some((c) => (c.targets || []).some((t) => t.path === path.join(sub, "src"))));
  } finally {
    cleanup(ws);
  }
});

// ---------------------------------------------------------------- Phase 3

test("P3 causes: glob prefix does not cross a sibling", () => {
  const ws = makeWorkspace();
  try {
    const cause = parseCauses({ command: "rm -rf src/*", cwd: ws.project, timestamp: 1 }, { home: ws.home })[0];
    assert.equal(causeMatchesTarget(cause, path.join(ws.project, "src/a.ts")), true);
    assert.equal(causeMatchesTarget(cause, path.join(ws.project, "src2/a.ts")), false);
  } finally {
    cleanup(ws);
  }
});

test("P3 causes: find -delete respects -name", () => {
  const ws = makeWorkspace();
  try {
    const cause = parseCauses({ command: "find . -name '*.tmp' -delete", cwd: ws.project, timestamp: 1 }, { home: ws.home })[0];
    assert.equal(causeMatchesTarget(cause, path.join(ws.project, "src/keep.ts")), false);
    assert.equal(causeMatchesTarget(cause, path.join(ws.project, "src/old.tmp")), true);
  } finally {
    cleanup(ws);
  }
});

test("P3 causes: xargs rm contributes a delete target", () => {
  const ws = makeWorkspace();
  try {
    const causes = parseCauses({ command: "find . -name '*.log' | xargs rm -f", cwd: ws.project, timestamp: 1 }, { home: ws.home });
    assert.ok(causes.length > 0, "the xargs rm is a cause");
    const target = causes.flatMap((c) => c.targets).find((t) => t.path === ws.project && t.mode === "delete");
    assert.ok(target, "a cwd delete target is contributed");
  } finally {
    cleanup(ws);
  }
});

// ---------------------------------------------------------------- Phase 4

test("P4 Claude: truncation marker is not content", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/big.ts");
    claudeWriteLog(ws, [
      toolUse("r1", "Read", { file_path: abs }, 0, ws.project),
      claudeResult("r1", "1\tline1\n2\tline2\n\n[Truncated: 100 more lines]", 1),
    ]);
    const out = path.join(ws.base, "out");
    const res = runCli(ws, ["restore", "--include-partial", "--out", out]);
    assert.equal(fs.readFileSync(path.join(out, "src/big.ts.partial"), "utf8"), "line1\nline2");
  } finally {
    cleanup(ws);
  }
});

test("P4 Claude: a 41 MB Write is parsed", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "big/data.txt");
    const content = "x".repeat(40_000_001) + "\n";
    claudeWriteLog(ws, [toolUse("w1", "Write", { file_path: abs, content }, 0, ws.project)]);
    fs.rmSync(abs, { force: true });
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.equal(j.files.length, 1);
    assert.equal(j.files[0].status, "Full");
    assert.ok(j.files[0].bytes > 40_000_000);
  } finally {
    cleanup(ws);
  }
});

test("P4 Claude: an unparsable line gives a warning", () => {
  const ws = makeWorkspace();
  try {
    const { file } = claudeProjectDir(ws, ws.project, "sess-warn");
    const good = JSON.stringify({ sessionId: "sess-warn", cwd: ws.project, ...toolUse("w1", "Write", { file_path: path.join(ws.project, "src/a.txt"), content: "A\n" }, 0, ws.project) });
    fs.writeFileSync(file, [good, "{ this is not json", good].join("\n") + "\n");
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.ok(j.warnings.some((w) => /unparsable/i.test(w)), JSON.stringify(j.warnings));
  } finally {
    cleanup(ws);
  }
});

test("P4 Claude: a file-history backup outside the session is ignored", () => {
  const ws = makeWorkspace();
  try {
    const secret = path.join(ws.base, "outside-secret.txt");
    fs.writeFileSync(secret, "OUTSIDE-SECRET\n");
    const target = path.join(ws.project, "src/victim.ts");
    const { file } = claudeProjectDir(ws, ws.project, "sess-trav");
    const sessionDir = path.join(ws.env.CLAUDE_CONFIG_DIR, "file-history", "sess-trav");
    const backup = path.relative(sessionDir, secret);
    const rec = {
      type: "file-history-snapshot",
      sessionId: "sess-trav",
      cwd: ws.project,
      timestamp: iso(0),
      snapshot: {
        trackedFileBackups: {
          [path.basename(target)]: { backupFileName: backup, version: 1, backupTime: iso(0), realParentDir: path.dirname(target) },
        },
      },
    };
    fs.writeFileSync(file, JSON.stringify(rec) + "\n");
    fs.rmSync(target, { force: true });
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.equal(j.files.length, 0);
  } finally {
    cleanup(ws);
  }
});

test("P4 Claude: a symlinked file-history backup outside is ignored", () => {
  const ws = makeWorkspace();
  try {
    const secret = path.join(ws.base, "outside-secret.txt");
    fs.writeFileSync(secret, "OUTSIDE-SECRET\n");
    const target = path.join(ws.project, "src/victim.ts");
    const { file } = claudeProjectDir(ws, ws.project, "sess-link");
    const sessionDir = path.join(ws.env.CLAUDE_CONFIG_DIR, "file-history", "sess-link");
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.symlinkSync(secret, path.join(sessionDir, "link@v1"));
    const rec = {
      type: "file-history-snapshot",
      sessionId: "sess-link",
      cwd: ws.project,
      timestamp: iso(0),
      snapshot: {
        trackedFileBackups: {
          [path.basename(target)]: { backupFileName: "link@v1", version: 1, backupTime: iso(0), realParentDir: path.dirname(target) },
        },
      },
    };
    fs.writeFileSync(file, JSON.stringify(rec) + "\n");
    fs.rmSync(target, { force: true });
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.equal(j.files.length, 0);
  } finally {
    cleanup(ws);
  }
});

test("P4 Claude: invalid UTF-8 snapshot content is a Buffer", () => {
  const ws = makeWorkspace();
  try {
    const target = path.join(ws.project, "src/bin.dat");
    const { file } = claudeProjectDir(ws, ws.project, "sess-bin");
    const sessionDir = path.join(ws.env.CLAUDE_CONFIG_DIR, "file-history", "sess-bin");
    fs.mkdirSync(sessionDir, { recursive: true });
    const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x41]);
    fs.writeFileSync(path.join(sessionDir, "bin@v1"), bytes);
    fs.writeFileSync(path.join(sessionDir, "text@v1"), "plain text\n");
    const rec = {
      type: "file-history-snapshot",
      sessionId: "sess-bin",
      cwd: ws.project,
      timestamp: iso(0),
      snapshot: {
        trackedFileBackups: {
          [path.basename(target)]: { backupFileName: "bin@v1", version: 1, backupTime: iso(0), realParentDir: path.dirname(target) },
          "other.txt": { backupFileName: "text@v1", version: 1, backupTime: iso(1), realParentDir: ws.project },
        },
      },
    };
    fs.writeFileSync(file, JSON.stringify(rec) + "\n");
    const { events } = scanClaudeFixture(ws);
    const bin = events.find((e) => e.path === target);
    assert.ok(Buffer.isBuffer(bin.content));
    assert.deepEqual(bin.content, bytes);
    const text = events.find((e) => e.path === path.join(ws.project, "other.txt"));
    assert.equal(text.content, "plain text\n");
  } finally {
    cleanup(ws);
  }
});

test("P4 Claude: multi-file and glob reads yield no fragment", () => {
  const ws = makeWorkspace();
  try {
    const cwd = ws.project;
    assert.equal(parseReadLikeBash("cat a.txt b.txt", "A\nB\n", cwd, cwd, {}), null);
    assert.equal(parseReadLikeBash("cat src/*.ts", "hello\n", cwd, cwd, {}), null);
    assert.notEqual(parseReadLikeBash("cat a.txt", "hello\n", cwd, cwd, {}), null);
  } finally {
    cleanup(ws);
  }
});

test("P4 Claude: corrupt lines do not abort the file", () => {
  const ws = makeWorkspace();
  try {
    const a = path.join(ws.project, "src/a.txt");
    const b = path.join(ws.project, "src/b.txt");
    const { file } = claudeProjectDir(ws, ws.project, "sess-corrupt");
    const lines = [
      JSON.stringify({ sessionId: "sess-corrupt", cwd: ws.project, ...toolUse("w1", "Write", { file_path: a, content: "A\n" }, 0, ws.project) }),
      "{ not json",
      JSON.stringify({ sessionId: "sess-corrupt", cwd: ws.project, ...toolUse("w2", "Write", { file_path: b, content: "B\n" }, 10, ws.project) }),
    ];
    fs.writeFileSync(file, lines.join("\n") + "\n");
    fs.rmSync(path.join(ws.project, "src"), { recursive: true, force: true });
    const j = parseJson(runCli(ws, ["--json", ws.project]).stdout);
    assert.equal(j.counts.full, 2);
  } finally {
    cleanup(ws);
  }
});

// ---------------------------------------------------------------- Follow-up (L4)

test("F1 Claude: a failed compound sed still emits changed", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/a.ts");
    claudeWriteLog(ws, [
      toolUse("w", "Write", { file_path: abs, content: "v1\n" }, 0, ws.project),
      claudeResult("w", "ok", 1),
      toolUse("b", "Bash", { command: "sed -i s/v1/v2/ src/a.ts && npm test" }, 10, ws.project),
      claudeResult("b", "tests failed", 11, { isError: true }),
    ]);
    const { events } = scanClaudeFixture(ws);
    assert.ok(events.some((e) => e.kind === "changed" && e.path === abs), "a failed command that may have changed the file still emits changed");
    assert.equal(events.find((e) => e.kind === "bash")?.failed, true);
  } finally {
    cleanup(ws);
  }
});

test("F2 Claude: a rejected command emits no changed", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/a.ts");
    claudeWriteLog(ws, [
      toolUse("b", "Bash", { command: "sed -i s/v1/v2/ src/a.ts" }, 10, ws.project),
      claudeResult("b", "The user doesn't want to take this action.", 11, { isError: true }),
    ]);
    const { events } = scanClaudeFixture(ws);
    assert.equal(events.filter((e) => e.kind === "changed").length, 0);
  } finally {
    cleanup(ws);
  }
});

test("F3 Claude: a failed compound mv emits rename only when src is gone and dest exists", () => {
  const ws = makeWorkspace();
  try {
    const a = path.join(ws.project, "a.ts");
    const b = path.join(ws.project, "b.ts");
    writeFiles(ws.project, { "b.ts": "v1\n" });
    claudeWriteLog(ws, [
      toolUse("w", "Write", { file_path: a, content: "v1\n" }, 0, ws.project),
      claudeResult("w", "ok", 1),
      toolUse("m", "Bash", { command: "mv a.ts b.ts && npm test" }, 10, ws.project),
      claudeResult("m", "tests failed", 11, { isError: true }),
    ]);
    fs.rmSync(a, { force: true });
    const { events } = scanClaudeFixture(ws);
    assert.ok(events.some((e) => e.kind === "rename" && e.fromPath === a && e.path === b));
  } finally {
    cleanup(ws);
  }
  const ws2 = makeWorkspace();
  try {
    const a = path.join(ws2.project, "a.ts");
    writeFiles(ws2.project, { "a.ts": "v1\n" });
    claudeWriteLog(ws2, [
      toolUse("m", "Bash", { command: "mv a.ts b.ts && npm test" }, 10, ws2.project),
      claudeResult("m", "tests failed", 11, { isError: true }),
    ]);
    const { events } = scanClaudeFixture(ws2);
    assert.equal(events.filter((e) => e.kind === "rename").length, 0, "the source still exists, so nothing was renamed");
  } finally {
    cleanup(ws2);
  }
});

test("F4 Codex: a failed compound sed still emits changed", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "src/a.ts");
    const wrapped = "Exit code: 1\nWall time: 0 seconds\nOutput:\ntests failed\n";
    writeCodexLog(ws, [
      codexMeta(ws, 0, "codex-failed-compound"),
      { timestamp: iso(10), type: "response_item", payload: { type: "function_call", name: "shell", call_id: "c1", arguments: JSON.stringify({ command: ["bash", "-lc", "sed -i s/v1/v2/ src/a.ts && npm test"] }) } },
      { timestamp: iso(11), type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: wrapped } },
    ]);
    const { events } = scanCodexFixture(ws);
    assert.ok(events.some((e) => e.kind === "changed" && e.path === abs));
    assert.equal(events.find((e) => e.kind === "bash")?.failed, true);
  } finally {
    cleanup(ws);
  }
});

test("F5 Codex: a rejected command emits no changed", () => {
  const ws = makeWorkspace();
  try {
    const wrapped = "Exit code: 1\nWall time: 0 seconds\nOutput:\nexec command rejected by user\n";
    writeCodexLog(ws, [
      codexMeta(ws, 0, "codex-rejected"),
      { timestamp: iso(10), type: "response_item", payload: { type: "function_call", name: "shell", call_id: "c1", arguments: JSON.stringify({ command: ["bash", "-lc", "sed -i s/v1/v2/ src/a.ts"] }) } },
      { timestamp: iso(11), type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: wrapped } },
    ]);
    const { events } = scanCodexFixture(ws);
    assert.equal(events.filter((e) => e.kind === "changed").length, 0);
  } finally {
    cleanup(ws);
  }
});

test("F6 causes: mv of a directory maps files under the destination", () => {
  const ws = makeWorkspace();
  try {
    const srcDir = path.join(ws.project, "srcdir");
    fs.mkdirSync(srcDir);
    fs.mkdirSync(path.join(ws.project, "lib"));
    const c = parseCauses({ command: "mv srcdir lib", cwd: ws.project, timestamp: 1 }, { home: ws.home });
    const t = c[0].targets.find((x) => x.path === srcDir);
    assert.equal(t.movedTo, path.join(ws.project, "lib", "srcdir"));
    const failed = parseCauses({ command: "mv a.ts b.ts", cwd: ws.project, timestamp: 1, failed: true }, { home: ws.home });
    assert.equal(failed[0].targets.find((x) => x.path === path.join(ws.project, "a.ts")).movedTo, path.join(ws.project, "b.ts"));
  } finally {
    cleanup(ws);
  }
});

test("F7 causes: git restore/checkout/stash with explicit paths emit changed", () => {
  const ws = makeWorkspace();
  try {
    const a = path.join(ws.project, "src/a.ts");
    const b = path.join(ws.project, "src/b.ts");
    const c = path.join(ws.project, "src/c.ts");
    assert.ok(parseShellEffects("git restore src/a.ts", ws.project, { home: ws.home }).changed.some((x) => x.path === a));
    assert.ok(parseShellEffects("git checkout -- src/b.ts", ws.project, { home: ws.home }).changed.some((x) => x.path === b));
    assert.ok(parseShellEffects("git stash push -- src/c.ts", ws.project, { home: ws.home }).changed.some((x) => x.path === c));
    const rootFile = path.join(ws.project, "Makefile");
    for (const cmd of ["git restore Makefile", "git stash push Makefile", "git stash -- Makefile", "git stash -u -- Makefile"]) {
      assert.ok(parseShellEffects(cmd, ws.project, { home: ws.home }).changed.some((x) => x.path === rootFile), cmd);
    }
  } finally {
    cleanup(ws);
  }
});

test("F8 causes: git apply --include emits changed", () => {
  const ws = makeWorkspace();
  try {
    const a = path.join(ws.project, "src/a.ts");
    assert.ok(parseShellEffects("git apply --include=src/a.ts fix.patch", ws.project, { home: ws.home }).changed.some((x) => x.path === a));
  } finally {
    cleanup(ws);
  }
});

// ---------------------------------------------------------------- Follow-up review 2

test("F9 causes: stash pop/apply/branch and git apply are not whole-tree changes", () => {
  const ws = makeWorkspace();
  try {
    for (const cmd of ["git stash pop", "git stash apply", "git apply x.patch", "git stash branch b", "git apply --check x.patch"]) {
      assert.deepEqual(parseShellEffects(cmd, ws.project, { home: ws.home }).changed, [], cmd);
      assert.equal(parseCauses({ command: cmd, cwd: ws.project, timestamp: 1 }, { home: ws.home }).length, 0, cmd);
    }
    const bare = parseCauses({ command: "git stash -u", cwd: ws.project, timestamp: 1 }, { home: ws.home });
    assert.equal(bare[0].targets[0].path, ws.project, "a bare stash still hides work");
    const popRef = parseCauses({ command: "git stash pop -- stash@{0}", cwd: ws.project, timestamp: 1 }, { home: ws.home });
    assert.equal(popRef.length, 0, "stash@{0} is not a path");
  } finally {
    cleanup(ws);
  }
});

test("F10 Claude: a rejected tool use with the standard wording emits no changed", () => {
  const ws = makeWorkspace();
  try {
    const abs = path.join(ws.project, "a.ts");
    claudeWriteLog(ws, [
      toolUse("s", "Bash", { command: "sed -i s/v1/v2/ a.ts" }, 5, ws.project),
      claudeResult("s", "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.", 6, { isError: true }),
    ]);
    const { events } = scanClaudeFixture(ws);
    assert.equal(events.filter((e) => e.kind === "changed" && e.path === abs).length, 0);
  } finally {
    cleanup(ws);
  }
});
