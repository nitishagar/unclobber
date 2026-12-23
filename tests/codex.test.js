import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  cleanup,
  iso,
  makeWorkspace,
  parseJson,
  runCli,
  sha256,
  writeCodexLog,
} from "./helpers.js";

function codexMeta(ws, ts = 0, id = "codex-1") {
  return { timestamp: iso(ts), type: "session_meta", payload: { id, timestamp: iso(ts), cwd: ws.project } };
}

test("Codex: apply_patch Add File + Update File + shell rm cause recovers deleted file", () => {
  const ws = makeWorkspace();
  try {
    const patchAdd = [
      "*** Begin Patch",
      "*** Add File: lib/math.js",
      "+export const add = (a, b) => a + b;",
      "+",
      "+export const sub = (a, b) => a - b;",
      "*** End Patch",
    ].join("\n");
    const patchUpdate = [
      "*** Begin Patch",
      "*** Update File: lib/math.js",
      "@@",
      " export const add = (a, b) => a + b;",
      " ",
      "-export const sub = (a, b) => a - b;",
      "+export const subtract = (a, b) => a - b;",
      "*** End Patch",
    ].join("\n");
    writeCodexLog(ws, [
      codexMeta(ws, 0),
      { timestamp: iso(10), type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: patchAdd, call_id: "c1" } },
      { timestamp: iso(20), type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: patchUpdate, call_id: "c2" } },
      {
        timestamp: iso(30),
        type: "response_item",
        payload: {
          type: "function_call",
          name: "shell",
          arguments: JSON.stringify({ command: ["bash", "-lc", `rm -rf ${path.join(ws.project, "lib")}`] }),
          call_id: "c3",
        },
      },
    ]);
    const scan = runCli(ws, ["--json", ws.project]);
    assert.equal(scan.status, 0, scan.stderr);
    const j = parseJson(scan.stdout);
    assert.equal(j.counts.lost, 1);
    assert.equal(j.files[0].path, "lib/math.js");
    assert.equal(j.files[0].status, "Full");
    assert.equal(j.files[0].description, "Codex apply_patch + 1 edit");
    assert.equal(j.files[0].sha256, sha256("export const add = (a, b) => a + b;\n\nexport const subtract = (a, b) => a - b;\n"));
    assert.equal(j.files[0].cause.sourceLabel, "Codex");
    assert.match(j.files[0].cause.command, /rm -rf/);

    const out = path.join(ws.base, "out");
    const res = runCli(ws, ["restore", "--out", out]);
    assert.equal(res.status, 0);
    assert.equal(
      fs.readFileSync(path.join(out, "lib/math.js"), "utf8"),
      "export const add = (a, b) => a + b;\n\nexport const subtract = (a, b) => a - b;\n",
    );
  } finally {
    cleanup(ws);
  }
});

test("Codex: apply_patch Delete File is a cause; shell cat output is a Partial", () => {
  const ws = makeWorkspace();
  try {
    const patch = [
      "*** Begin Patch",
      "*** Add File: notes/todo.txt",
      "+one",
      "+two",
      "*** End Patch",
    ].join("\n");
    const del = ["*** Begin Patch", "*** Delete File: notes/todo.txt", "*** End Patch"].join("\n");
    writeCodexLog(ws, [
      codexMeta(ws, 0, "codex-2"),
      { timestamp: iso(5), type: "response_item", payload: { type: "function_call", name: "shell", arguments: JSON.stringify({ command: "cat src/readme.txt" }), call_id: "r1" } },
      { timestamp: iso(6), type: "response_item", payload: { type: "function_call_output", call_id: "r1", output: "hello from codex\n" } },
      { timestamp: iso(10), type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: patch, call_id: "p1" } },
      { timestamp: iso(15), type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: del, call_id: "p2" } },
    ]);
    const scan = runCli(ws, ["--json", ws.project]);
    assert.equal(scan.status, 1);
    const j = parseJson(scan.stdout);
    const todo = j.files.find((f) => f.path === "notes/todo.txt");
    const readme = j.files.find((f) => f.path === "src/readme.txt");
    assert.equal(todo.status, "Full");
    assert.equal(todo.sha256, sha256("one\ntwo\n"));
    assert.match(todo.cause.command, /apply_patch delete/);
    assert.equal(todo.cause.sourceLabel, "Codex");
    assert.equal(readme.status, "Partial");
    assert.equal(readme.sha256, sha256("hello from codex"));
    assert.match(readme.description, /Read via cat output/);
  } finally {
    cleanup(ws);
  }
});

test("Codex: gzipped rollout logs and event_msg shell commands are read", async () => {
  const ws = makeWorkspace();
  try {
    const zlib = await import("node:zlib");
    const dir = path.join(ws.env.CODEX_HOME, "sessions", "2026", "12", "23");
    fs.mkdirSync(dir, { recursive: true });
    const lines = [
      codexMeta(ws, 0, "codex-gz"),
      { timestamp: iso(2), type: "event_msg", payload: { type: "exec_command_begin", call_id: "e1", command: ["bash", "-lc", "ls -1 src"] } },
      { timestamp: iso(3), type: "event_msg", payload: { type: "exec_command_end", call_id: "e1", stdout: "ghost.ts\n", exit_code: 0 } },
    ];
    const gz = path.join(dir, "rollout-gz.jsonl.gz");
    fs.writeFileSync(gz, zlib.gzipSync(lines.map((l) => JSON.stringify(l)).join("\n") + "\n"));
    const scan = runCli(ws, ["--json", ws.project]);
    const j = parseJson(scan.stdout);
    assert.equal(j.files.length, 1);
    assert.equal(j.files[0].path, "src/ghost.ts");
    assert.equal(j.files[0].status, "Gone");
    assert.match(j.files[0].description, /ls output/);
  } finally {
    cleanup(ws);
  }
});

test("Codex: older event_msg patch_apply_begin unified diff is supported", () => {
  const ws = makeWorkspace();
  try {
    const patch = [
      "*** Begin Patch",
      "*** Add File: src/old-format.ts",
      "+export const a = 1;",
      "*** End Patch",
    ].join("\n");
    writeCodexLog(ws, [
      codexMeta(ws, 0, "codex-old"),
      { timestamp: iso(5), type: "event_msg", payload: { type: "patch_apply_begin", call_id: "p1", changes: { [path.join(ws.project, "src/old-format.ts")]: { type: "add", content: "export const a = 1;\n" } } } },
      {
        timestamp: iso(10),
        type: "event_msg",
        payload: {
          type: "patch_apply_begin",
          call_id: "p2",
          changes: {
            [path.join(ws.project, "src/old-format.ts")]: {
              type: "update",
              unified_diff: "@@ -1 +1 @@\n-export const a = 1;\n+export const a = 2;\n",
            },
          },
        },
      },
    ]);
    const scan = runCli(ws, ["--json", ws.project]);
    const j = parseJson(scan.stdout);
    assert.equal(j.files.length, 1);
    assert.equal(j.files[0].path, "src/old-format.ts");
    assert.equal(j.files[0].status, "Full");
    assert.equal(j.files[0].sha256, sha256("export const a = 2;\n"));
  } finally {
    cleanup(ws);
  }
});
