import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { isUtf8 } from "node:buffer";
import { isInside, parseJsonLine, parseTime, resolveMaybeRelative } from "../util.js";
import { parseShellEffects } from "../causes.js";
import { commandNeverRan, parseReadLikeBash, parseSeenFromBash } from "./claude.js";

function renameOnDisk(r) {
  try {
    return !fs.existsSync(r.fromPath) && fs.existsSync(r.path);
  } catch {
    return false;
  }
}

function looksLikePatchFailure(text) {
  return /^(?:Error:|error:|Failed to patch\b|<tool_use_error>)/.test(String(text || "").trimStart());
}

function unwrapShellOutput(output) {
  const text = typeof output === "string" ? output : "";
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    const obj = parseJsonLine(trimmed);
    if (obj && typeof obj.output === "string") {
      const code = obj.metadata?.exit_code ?? obj.exit_code;
      return { output: obj.output, exitCode: typeof code === "number" ? code : null };
    }
  }
  const exitLine = /^Exit code:\s*(-?\d+)\s*$/m.exec(text);
  const procLine = /^Process exited with code\s*(-?\d+)\s*$/m.exec(text);
  const exitCode = exitLine ? Number(exitLine[1]) : procLine ? Number(procLine[1]) : null;
  const marker = /^Output:\s*$/m.exec(text);
  if (!marker) return { output: text, exitCode };
  const rest = text.slice(marker.index + marker[0].length);
  return { output: rest.replace(/^\n/, ""), exitCode };
}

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
  const direct = payload && (payload.command !== undefined ? payload.command : payload.cmd !== undefined ? payload.cmd : payload.action?.command !== undefined ? payload.action.command : payload.action?.cmd);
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
  let unparsableTotal = 0;

  for (const file of files.sort()) {
    let raw;
    let validUtf8 = true;
    try {
      const buf = fs.readFileSync(file);
      const data = file.endsWith(".gz") ? zlib.gunzipSync(buf) : buf;
      validUtf8 = isUtf8(data);
      raw = validUtf8 ? data.toString("utf8") : data.toString("latin1");
    } catch {
      warnings.push(`Codex (unreadable rollout skipped: ${path.basename(file)})`);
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
    const patchEvents = new Map();
    let unparsable = 0;

    const rememberPatch = (callId, ev) => {
      events.push(ev);
      if (callId) {
        const arr = patchEvents.get(callId) || [];
        arr.push(ev);
        patchEvents.set(callId, arr);
      }
    };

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
      const info = { command: cmd, cwd, line: lineNo, timestamp: ts, file, session: sessionId, event: ev };
      pending.set(key, info);
      return info;
    };

    const processOutput = (callId, output, payload, lineNo, ts) => {
      const key = callId || `line-${lineNo}`;
      const info = pending.get(key);
      if (!info) return;
      const unwrapped = unwrapShellOutput(output);
      const exitCode = payload?.exit_code ?? payload?.metadata?.exit_code ?? unwrapped.exitCode;
      const failed = (typeof exitCode === "number" && exitCode !== 0) || payload?.success === false;
      if (failed && info.event) info.event.failed = true;
      if (outputsProcessed.has(key)) return;
      outputsProcessed.add(key);
      const base = {
        source: "codex-log",
        session: sessionId,
        timestamp: info.timestamp ?? ts,
        file,
        line: info.line ?? lineNo,
        cwd: info.cwd,
      };
      if (!failed && unwrapped.output) {
        events.push(...parseSeenFromBash(info.command, unwrapped.output, info.cwd, roots[0], base));
        const readEv = parseReadLikeBash(info.command, unwrapped.output, info.cwd, roots[0], base);
        if (readEv) events.push(readEv);
      }
      if (failed && commandNeverRan(unwrapped.output)) return;
      const effects = parseShellEffects(info.command, info.cwd, { home });
      for (const c of effects.changed) {
        if (!roots.some((r) => isInside(r, c.path))) continue;
        events.push({ ...base, path: c.path, kind: "changed", description: c.description, seq: lineNo });
      }
      for (const r of effects.renames) {
        if (!roots.some((root) => isInside(root, r.path))) continue;
        if (failed && !renameOnDisk(r)) continue;
        events.push({ ...base, path: r.path, fromPath: r.fromPath, kind: "rename", description: r.description, seq: lineNo });
      }
    };

    for (let i = 0; i < lines.length; i++) {
      let line = lines[i];
      if (!line) continue;
      if (!validUtf8) {
        const lineBuf = Buffer.from(line, "latin1");
        if (!isUtf8(lineBuf)) {
          unparsable++;
          continue;
        }
        line = lineBuf.toString("utf8");
      }
      if (!line.includes("{")) continue;
      const obj = parseJsonLine(line);
      if (!obj) {
        unparsable++;
        continue;
      }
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
          if (payload.type === "local_shell_call" && payload.action?.working_directory) cwd = payload.action.working_directory;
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
                rememberPatch(callId, { ...baseEvent, kind: "full", subkind: "add", content: op.content, label: "Codex apply_patch", description: "Codex apply_patch" });
              } else if (op.kind === "delete") {
                rememberPatch(callId, { ...baseEvent, kind: "delete", description: "Codex apply_patch Delete File", forceCause: true, command: `apply_patch delete ${op.rawPath}` });
              } else {
                const patches = op.hunks.filter((h) => h.old || h.new);
                if (patches.length) {
                  rememberPatch(callId, { ...baseEvent, kind: "patch", patches, label: "Codex apply_patch", description: "Codex apply_patch" });
                }
                if (op.moveTo) {
                  const destAbs = resolveMaybeRelative(cwd, op.moveTo, home);
                  if (destAbs && roots.some((r) => isInside(r, destAbs))) {
                    rememberPatch(callId, { ...baseEvent, path: abs, kind: "delete", description: "Codex apply_patch Move", forceCause: true, command: `apply_patch move ${op.rawPath}`, movedTo: destAbs });
                    rememberPatch(callId, { ...baseEvent, path: destAbs, fromPath: abs, kind: "rename", description: "Codex apply_patch Move", seq: lineNo });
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
          const out = outputText(payload);
          if (callId && patchEvents.has(callId)) {
            const exitCode = payload.exit_code ?? payload.metadata?.exit_code;
            const failedOutput = (typeof exitCode === "number" && exitCode !== 0) || looksLikePatchFailure(out);
            if (failedOutput) for (const ev of patchEvents.get(callId)) ev.dropped = true;
          }
          processOutput(callId, out, payload, lineNo, ts);
          continue;
        }
      }

      if (obj.type === "event_msg") {
        const t = payload.type;
        if ((t === "patch_apply_begin" || t === "patch_apply_end") && payload.changes && typeof payload.changes === "object") {
          const patchKey = payload.call_id || `${file}:${lineNo}`;
          if (t === "patch_apply_end" && (payload.success === false || (payload.status && payload.status !== "completed"))) {
            for (const ev of patchEvents.get(patchKey) || []) ev.dropped = true;
            continue;
          }
          if (!recordedPatchCalls.has(patchKey)) {
            recordedPatchCalls.add(patchKey);
            for (const [rawPath, change] of Object.entries(payload.changes)) {
              if (!change || typeof change !== "object") continue;
              const abs = resolveMaybeRelative(cwd, rawPath, home);
              if (!abs || !roots.some((r) => isInside(r, abs))) continue;
              const baseEvent = { source: "codex-log", session: sessionId, timestamp: ts, file, line: lineNo, cwd, path: abs };
              if (change.type === "add") {
                const content = typeof change.content === "string" ? change.content : "";
                rememberPatch(patchKey, { ...baseEvent, kind: "full", subkind: "add", content, label: "Codex patch", description: "Codex patch" });
              } else if (change.type === "delete") {
                rememberPatch(patchKey, { ...baseEvent, kind: "delete", description: "Codex patch Delete File", forceCause: true, command: `apply_patch delete ${rawPath}` });
              } else if (change.type === "update") {
                const diff = change.unified_diff ?? change.unifiedDiff ?? change.diff ?? "";
                const hunks = parseUnifiedDiff(diff);
                if (hunks.length) {
                  rememberPatch(patchKey, { ...baseEvent, kind: "patch", patches: hunks, label: "Codex patch", description: "Codex patch" });
                } else if (typeof change.old_content === "string" && typeof change.new_content === "string") {
                  rememberPatch(patchKey, { ...baseEvent, kind: "patch", patches: [{ old: change.old_content, new: change.new_content }], label: "Codex patch", description: "Codex patch" });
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
    unparsableTotal += unparsable;
  }

  if (unparsableTotal) warnings.push(`Codex (${unparsableTotal} unparsable line(s) skipped)`);
  const keptEvents = events.filter((e) => !e.dropped);
  if (!relevantFiles) {
    return {
      events: keptEvents,
      status: { name: "Codex", scanned: false, detail: "no sessions for this project", files: 0 },
      warnings: ["Codex (no sessions for this project)"],
    };
  }
  return {
    events: keptEvents,
    status: { name: "Codex", scanned: true, detail: "ok", files: relevantFiles },
    warnings,
  };
}

export { parsePatchText };
