import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { isInside, parseJsonLine, parseTime, resolveMaybeRelative } from "../util.js";
import { parseReadLikeBash, parseSeenFromBash } from "./claude.js";

function parsePatchText(text) {
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  const ops = [];
  let i = 0;
  while (i < lines.length && !lines[i].startsWith("*** Begin Patch")) i++;
  if (i >= lines.length) return ops;
  i++;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith("*** End Patch")) break;
    const add = /^\*\*\* Add File:\s*(.+)$/.exec(line);
    const del = /^\*\*\* Delete File:\s*(.+)$/.exec(line);
    const upd = /^\*\*\* Update File:\s*(.+)$/.exec(line);
    if (add || del || upd) {
      const kind = add ? "add" : del ? "delete" : "update";
      const rawPath = (add || del || upd)[1].trim();
      i++;
      if (kind === "add") {
        const contentLines = [];
        while (i < lines.length && !/^\*\*\* (?:Add|Delete|Update) File:|^\*\*\* End Patch|^\*\*\* End of File/.test(lines[i])) {
          const l = lines[i];
          if (l.startsWith("+")) contentLines.push(l.slice(1));
          else if (l.startsWith("*** End of File")) break;
          else if (l === "") contentLines.push("");
          else contentLines.push(l);
          i++;
        }
        ops.push({ kind: "add", rawPath, content: contentLines.join("\n") + (contentLines.length ? "\n" : "") });
      } else if (kind === "delete") {
        ops.push({ kind: "delete", rawPath });
      } else {
        const hunks = [];
        let current = null;
        let moveTo = null;
        const flush = () => {
          if (current && (current.oldLines.length || current.newLines.length)) {
            hunks.push({ old: current.oldLines.join("\n"), new: current.newLines.join("\n") });
          }
          current = null;
        };
        while (i < lines.length && !/^\*\*\* (?:Add|Delete|Update) File:|^\*\*\* End Patch/.test(lines[i])) {
          const l = lines[i];
          if (l.startsWith("*** Move to:")) {
            moveTo = l.slice("*** Move to:".length).trim();
            i++;
            continue;
          }
          if (l.startsWith("@@")) {
            flush();
            current = { oldLines: [], newLines: [] };
            i++;
            continue;
          }
          if (l.startsWith("*** End of File")) {
            i++;
            continue;
          }
          if (!current) current = { oldLines: [], newLines: [] };
          if (l.startsWith("+")) current.newLines.push(l.slice(1));
          else if (l.startsWith("-")) current.oldLines.push(l.slice(1));
          else if (l.startsWith(" ")) {
            current.oldLines.push(l.slice(1));
            current.newLines.push(l.slice(1));
          } else if (l === "") {
            current.oldLines.push("");
            current.newLines.push("");
          } else {
            // tolerate unprefixed context
            current.oldLines.push(l);
            current.newLines.push(l);
          }
          i++;
        }
        flush();
        ops.push({ kind: "update", rawPath, hunks, moveTo });
      }
    } else {
      i++;
    }
  }
  return ops;
}

function extractArguments(payload) {
  let raw = payload.input ?? payload.arguments;
  if (raw == null) return {};
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return { raw };
      }
    }
    return { raw };
  }
  if (typeof raw === "object") return raw;
  return { raw };
}

function commandFromPayload(payload) {
  const direct = payload && (payload.command !== undefined ? payload.command : payload.cmd);
  const args = direct !== undefined ? { command: direct } : extractArguments(payload);
  if (typeof args === "string") return args;
  if (Array.isArray(args.command)) {
    const arr = args.command.map(String);
    if (arr.length >= 3 && /(?:^|\/)(?:bash|sh|zsh)$/.test(arr[0]) && /^-[a-z]*c$/.test(arr[1])) return arr[2];
    return arr.join(" ");
  }
  if (typeof args.command === "string") return args.command;
  if (typeof args.cmd === "string") return args.cmd;
  if (Array.isArray(args.cmd)) return args.cmd.map(String).join(" ");
  if (typeof args.raw === "string") return args.raw;
  return "";
}

function patchTextFromPayload(payload) {
  const args = extractArguments(payload);
  if (typeof args === "string") return args;
  for (const k of ["input", "patch", "raw", "text"]) {
    if (typeof args[k] === "string" && args[k].includes("*** Begin Patch")) return args[k];
  }
  if (typeof payload.input === "string") return payload.input;
  if (typeof payload.arguments === "string" && payload.arguments.includes("*** Begin Patch")) return payload.arguments;
  return "";
}

function outputText(payload) {
  const out = payload.output ?? payload.content ?? payload.stdout ?? "";
  if (typeof out === "string") return out;
  if (Array.isArray(out)) {
    return out
      .map((x) => (typeof x === "string" ? x : x && typeof x.text === "string" ? x.text : ""))
      .join("\n");
  }
  if (out && typeof out === "object" && typeof out.text === "string") return out.text;
  return "";
}


function parseUnifiedDiff(diff) {
  const lines = String(diff || "").replace(/\r\n/g, "\n").split("\n");
  const hunks = [];
  let cur = null;
  const flush = () => {
    if (cur && (cur.oldLines.length || cur.newLines.length)) {
      hunks.push({ old: cur.oldLines.join("\n"), new: cur.newLines.join("\n") });
    }
    cur = null;
  };
  for (const line of lines) {
    if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("diff ")) continue;
    if (line.startsWith("@@")) {
      flush();
      cur = { oldLines: [], newLines: [] };
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("+")) cur.newLines.push(line.slice(1));
    else if (line.startsWith("-")) cur.oldLines.push(line.slice(1));
    else if (line.startsWith(" ")) {
      cur.oldLines.push(line.slice(1));
      cur.newLines.push(line.slice(1));
    } else if (line === "") {
      cur.oldLines.push("");
      cur.newLines.push("");
    }
  }
  flush();
  return hunks;
}

export function scanCodex({ targetRoot, realRoot, home = os.homedir(), sessionFilter = null } = {}) {
  const root = process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : path.join(home, ".codex");
  const sessionsDir = path.join(root, "sessions");
  const archivedDir = path.join(root, "archived_sessions");
  const roots = [...new Set([targetRoot, realRoot].filter(Boolean))];
  const events = [];
  const warnings = [];
  if (!fs.existsSync(sessionsDir) && !fs.existsSync(archivedDir)) {
    return {
      events,
      status: { name: "Codex", scanned: false, detail: "no sessions found", files: 0 },
      warnings: ["Codex (no sessions found)"],
    };
  }
  const files = [];
  for (const base of [sessionsDir, archivedDir]) {
    if (!fs.existsSync(base)) continue;
    const walk = (dir) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.isFile() && (ent.name.endsWith(".jsonl") || ent.name.endsWith(".jsonl.gz"))) files.push(full);
      }
    };
    walk(base);
  }
  if (!files.length) {
    return {
      events,
      status: { name: "Codex", scanned: false, detail: "no sessions found", files: 0 },
      warnings: ["Codex (no sessions found)"],
    };
  }
  let relevantFiles = 0;

  for (const file of files.sort()) {
    let raw;
    try {
      const buf = fs.readFileSync(file);
      raw = file.endsWith(".gz") ? zlib.gunzipSync(buf).toString("utf8") : buf.toString("utf8");
    } catch {
      continue;
    }
    let headerCwd = null;
    const firstNl = raw.indexOf("\n");
    if (firstNl > 0) {
      const first = parseJsonLine(raw.slice(0, firstNl));
      if (first?.type === "session_meta") headerCwd = first.payload?.cwd || first.cwd || null;
      if (first?.payload?.cwd) headerCwd = first.payload.cwd;
    }
    const relevant =
      roots.some((r) => raw.includes(r)) ||
      (headerCwd && roots.some((r) => r === headerCwd || r.startsWith(headerCwd.replace(/\/$/, "") + path.sep)));
    if (!relevant) continue;

    relevantFiles++;
    const lines = raw.split("\n");
    let cwd = headerCwd;
    let sessionId = path.basename(file).replace(/^rollout-/, "").replace(/\.jsonl(?:\.gz)?$/, "");
    const pending = new Map();
    const recordedCalls = new Set();
    const outputsProcessed = new Set();
    const recordedPatchCalls = new Set();

    const recordCommand = (callId, payload, lineNo, ts) => {
      const cmd = commandFromPayload(payload);
      if (!cmd) return null;
      const key = callId || `line-${lineNo}`;
      if (pending.has(key)) return pending.get(key);
      const ev = {
        source: "codex-log",
        session: sessionId,
        timestamp: ts,
        file,
        line: lineNo,
        cwd,
        path: null,
        kind: "bash",
        command: cmd,
        description: "Codex shell",
      };
      if (!recordedCalls.has(key)) {
        recordedCalls.add(key);
        events.push(ev);
      }
      const info = { command: cmd, cwd, line: lineNo, timestamp: ts, file, session: sessionId };
      pending.set(key, info);
      return info;
    };

    const processOutput = (callId, output, payload, lineNo, ts) => {
      const key = callId || `line-${lineNo}`;
      if (outputsProcessed.has(key)) return;
      const info = pending.get(key);
      if (!info || !output) return;
      outputsProcessed.add(key);
      const base = {
        source: "codex-log",
        session: sessionId,
        timestamp: info.timestamp ?? ts,
        file,
        line: info.line ?? lineNo,
        cwd: info.cwd,
      };
      events.push(...parseSeenFromBash(info.command, output, info.cwd, roots[0], base));
      const readEv = parseReadLikeBash(info.command, output, info.cwd, roots[0], base);
      if (readEv) events.push(readEv);
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line || !line.includes("{")) continue;
      const obj = parseJsonLine(line);
      if (!obj) continue;
      const lineNo = i + 1;
      const ts = parseTime(obj.timestamp || obj.payload?.timestamp);
      const payload = obj.payload && typeof obj.payload === "object" ? obj.payload : {};
      if (obj.type === "session_meta") {
        if (payload.cwd) cwd = payload.cwd;
        if (payload.id) sessionId = String(payload.id);
        continue;
      }
      if (obj.type === "turn_context") {
        if (payload.cwd) cwd = payload.cwd;
        continue;
      }
      if (sessionFilter && !sessionId.includes(sessionFilter) && !path.basename(file).includes(sessionFilter)) continue;

      if (obj.type === "response_item") {
        if (payload.type === "function_call" || payload.type === "custom_tool_call" || payload.type === "local_shell_call") {
          const name = String(payload.name || "").toLowerCase();
          const callId = payload.call_id || payload.id || null;
          if (name === "apply_patch" || (payload.type === "custom_tool_call" && patchTextFromPayload(payload).includes("*** Begin Patch"))) {
            const patchText = patchTextFromPayload(payload);
            const ops = parsePatchText(patchText);
            for (const op of ops) {
              const abs = resolveMaybeRelative(cwd, op.rawPath, home);
              if (!abs || !roots.some((r) => isInside(r, abs))) continue;
              const baseEvent = { source: "codex-log", session: sessionId, timestamp: ts, file, line: lineNo, cwd, path: abs };
              if (op.kind === "add") {
                events.push({ ...baseEvent, kind: "full", subkind: "add", content: op.content, label: "Codex apply_patch", description: "Codex apply_patch" });
              } else if (op.kind === "delete") {
                events.push({ ...baseEvent, kind: "delete", description: "Codex apply_patch Delete File", forceCause: true, command: `apply_patch delete ${op.rawPath}` });
              } else {
                const patches = op.hunks.filter((h) => h.old || h.new);
                if (patches.length) {
                  events.push({ ...baseEvent, kind: "patch", patches, label: "Codex apply_patch", description: "Codex apply_patch" });
                }
                if (op.moveTo) {
                  const destAbs = resolveMaybeRelative(cwd, op.moveTo, home);
                  if (destAbs && roots.some((r) => isInside(r, destAbs))) {
                    events.push({ ...baseEvent, path: abs, kind: "delete", description: "Codex apply_patch Move", forceCause: true, command: `apply_patch move ${op.rawPath}` });
                  }
                }
              }
            }
          } else {
            recordCommand(callId, payload, lineNo, ts);
          }
          continue;
        }
        if (["function_call_output", "custom_tool_call_output", "local_shell_call_output"].includes(payload.type)) {
          const callId = payload.call_id || payload.id || null;
          processOutput(callId, outputText(payload), payload, lineNo, ts);
          continue;
        }
      }

      if (obj.type === "event_msg") {
        const t = payload.type;
        if ((t === "patch_apply_begin" || t === "patch_apply_end") && payload.changes && typeof payload.changes === "object") {
          const patchKey = payload.call_id || `${file}:${lineNo}`;
          if (!recordedPatchCalls.has(patchKey)) {
            recordedPatchCalls.add(patchKey);
            for (const [rawPath, change] of Object.entries(payload.changes)) {
              if (!change || typeof change !== "object") continue;
              const abs = resolveMaybeRelative(cwd, rawPath, home);
              if (!abs || !roots.some((r) => isInside(r, abs))) continue;
              const baseEvent = { source: "codex-log", session: sessionId, timestamp: ts, file, line: lineNo, cwd, path: abs };
              if (change.type === "add") {
                const content = typeof change.content === "string" ? change.content : "";
                events.push({ ...baseEvent, kind: "full", subkind: "add", content, label: "Codex patch", description: "Codex patch" });
              } else if (change.type === "delete") {
                events.push({ ...baseEvent, kind: "delete", description: "Codex patch Delete File", forceCause: true, command: `apply_patch delete ${rawPath}` });
              } else if (change.type === "update") {
                const diff = change.unified_diff ?? change.unifiedDiff ?? change.diff ?? "";
                const hunks = parseUnifiedDiff(diff);
                if (hunks.length) {
                  events.push({ ...baseEvent, kind: "patch", patches: hunks, label: "Codex patch", description: "Codex patch" });
                } else if (typeof change.old_content === "string" && typeof change.new_content === "string") {
                  events.push({ ...baseEvent, kind: "patch", patches: [{ old: change.old_content, new: change.new_content }], label: "Codex patch", description: "Codex patch" });
                }
              }
            }
          }
          continue;
        }
        if (t === "exec_command_begin" || t === "shell_command_begin") {
          const callId = payload.call_id || payload.id || null;
          recordCommand(callId, payload, lineNo, ts);
        } else if (t === "exec_command_end" || t === "shell_command_end") {
          const callId = payload.call_id || payload.id || null;
          const out = payload.aggregated_output ?? payload.stdout ?? payload.output ?? "";
          processOutput(callId, typeof out === "string" ? out : outputText({ output: out }), payload, lineNo, ts);
        }
        continue;
      }
    }
  }

  if (!relevantFiles) {
    return {
      events,
      status: { name: "Codex", scanned: false, detail: "no sessions for this project", files: 0 },
      warnings: ["Codex (no sessions for this project)"],
    };
  }
  return {
    events,
    status: { name: "Codex", scanned: true, detail: "ok", files: relevantFiles },
    warnings,
  };
}

export { parsePatchText };
