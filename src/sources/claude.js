import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  escapeControl,
  isInside,
  listFiles,
  parseJsonLine,
  parseTime,
  readTextFile,
  resolveMaybeRelative,
  stripAnsi,
} from "../util.js";

function stripReadNumbering(text) {
  const lines = stripAnsi(text).replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  let numbered = 0;
  const parsed = [];
  for (const line of lines) {
    const m = /^\s*(\d+)(?:\t|→|:|\|)\s?(.*)$/.exec(line);
    if (m) {
      numbered++;
      parsed.push({ lineNo: Number(m[1]), text: m[2] });
    } else {
      parsed.push({ lineNo: null, text: line });
    }
  }
  if (numbered >= Math.max(1, Math.floor(lines.length * 0.5))) {
    const nums = parsed.filter((p) => p.lineNo != null).map((p) => p.lineNo);
    const content = parsed.map((p) => p.text).join("\n");
    return {
      content,
      firstLine: Math.min(...nums),
      lastLine: Math.max(...nums),
      numbered: true,
    };
  }
  return { content: lines.join("\n"), firstLine: null, lastLine: null, numbered: false };
}

function resultText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (typeof item === "string") parts.push(item);
      else if (item && typeof item === "object" && typeof item.text === "string" && (item.type === "text" || !item.type)) {
        parts.push(item.text);
      }
    }
    return parts.join("\n");
  }
  if (content && typeof content === "object" && typeof content.text === "string") return content.text;
  return "";
}

function looksLikeError(text) {
  const t = String(text || "").trim();
  if (!t) return true;
  return /^(?:Error|error):|No such file|ENOENT|EACCES|Permission denied|File does not exist|Tool use failed/i.test(t);
}

export function parseSeenFromBash(command, output, cwd, targetRoot, baseEvent) {
  const events = [];
  const cmd = String(command || "");
  if (!cwd || !output) return events;
  // Only simple listing commands: scripts/heredocs can mention many old paths.
  if (/[\n;&|<>]|\$\(/.test(cmd.trim())) return events;
  if (String(output).length > 200_000) return events;
  const text = stripAnsi(output).replace(/\r\n/g, "\n");
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  let seenBase = cwd;
  const addSeen = (raw, description) => {
    if (!raw) return;
    const cleaned = raw.trim().replace(/^['"]|['"]$/g, "");
    if (!cleaned || cleaned === "." || cleaned === ".." || cleaned === "/dev/null") return;
    const baseForPath = description === "seen in ls output only" ? seenBase : cwd;
    if (/\s/.test(cleaned) && !fs.existsSync(resolveMaybeRelative(baseForPath, cleaned))) return;
    const abs = resolveMaybeRelative(baseForPath, cleaned);
    if (!abs || !isInside(targetRoot, abs)) return;
    // Skip obvious directories (ls -F trailing slash, or existing dir)
    if (cleaned.endsWith("/")) return;
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) return;
    } catch {}
    events.push({
      ...baseEvent,
      path: abs,
      kind: "seen",
      subkind: "seen",
      description,
    });
  };

  if (/\bfind\b/.test(cmd)) {
    for (const l of lines) {
      if (/^\s*\d+\s+dirs?,\s+\d+\s+files?|Permission denied|No such file/.test(l)) continue;
      if (l.startsWith("/") || l.startsWith("./") || l.includes("/")) addSeen(l.replace(/^\.\//, ""), "seen in find output only");
      else if (/\.[A-Za-z0-9]{1,8}$/.test(l)) addSeen(l, "seen in find output only");
    }
  } else if (/\bls\b/.test(cmd)) {
    let lsBase = cwd;
    try {
      const seg = cmd.split(/[;&|]/)[0];
      const toks = seg.trim().split(/\s+/).slice(1).filter((t) => t && !t.startsWith("-") && !t.startsWith("<") && !t.startsWith(">"));
      if (toks.length === 1) {
        const candidate = resolveMaybeRelative(cwd, toks[0]);
        if (candidate && !/[*?[]/.test(toks[0])) lsBase = candidate;
      }
    } catch {}
    seenBase = lsBase;
    for (const l of lines) {
      if (/^total\s+\d+/.test(l.trim())) continue;
      if (/^[-dlcbps][rwxStTs-]{9}/.test(l)) {
        // long listing: last field (best effort for names without spaces)
        const m = /\s(\S+)\s*$/.exec(l);
        if (m && m[1] !== "." && m[1] !== "..") addSeen(m[1], "seen in ls output only");
      } else {
        for (const part of l.split(/\s+/)) {
          if (part && part !== "." && part !== "..") addSeen(part, "seen in ls output only");
        }
      }
    }
  } else if (/\bgit\s+status\b/.test(cmd)) {
    for (const l of lines) {
      if (/^\s*(?:On branch|Changes|Untracked|no changes|\()/.test(l)) continue;
      const m = /^(?:[ MADRCU?!]{2})\s+(.+)$/.exec(l);
      if (!m) continue;
      let p = m[1];
      if (p.includes(" -> ")) p = p.split(" -> ").pop();
      if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
      addSeen(p, "seen in git status output only");
    }
  }
  return events.slice(0, 300);
}

export function parseReadLikeBash(command, output, cwd, targetRoot, baseEvent) {
  const cmd = String(command || "");
  if (!output) return null;
  if (/[\n;&|<>]|\$\(/.test(cmd.trim())) return null;
  // cat file / head/tail file / sed -n '1,200p' file / nl -ba file
  const m =
    /^(?:\s*(?:sudo\s+)?)?(?:cat|head|tail|nl)\b([^;|&]*)/.exec(cmd) ||
    /^(?:\s*(?:sudo\s+)?)?sed\s+-n\s+(['"][^'"]+['"])\s+([^;|&]+)/.exec(cmd);
  if (!m) return null;
  const argsLine = cmd
    .replace(/^(?:\s*(?:sudo\s+)?)?(?:cat|head|tail|nl|sed)\b/, "")
    .replace(/^[^;|&]*?(-n\s+)?(['"][^'"]+['"])\s*/, "")
    .replace(/[;|&].*$/, "");
  const tokens = argsLine.trim().split(/\s+/).filter((t) => t && !t.startsWith("-") && !/^\d+$/.test(t) && !t.startsWith("'") && !t.startsWith('"'));
  const targetTok = tokens[tokens.length - 1];
  if (!targetTok) return null;
  const abs = resolveMaybeRelative(cwd, targetTok);
  if (!abs || !isInside(targetRoot, abs)) return null;
  const raw = stripAnsi(String(output)).replace(/\r\n/g, "\n");
  const stripped = /^\s*nl\b/.test(cmd) || /\bsed\s+-n\b/.test(cmd) ? stripReadNumbering(raw) : { content: raw.replace(/\n$/, ""), firstLine: null, lastLine: null };
  return {
    ...baseEvent,
    path: abs,
    kind: "fragment",
    subkind: "bash-read",
    content: stripped.content,
    description: `Read via ${path.basename(cmd.trim().split(/\s+/)[0])} output`,
  };
}

export function scanClaude({ targetRoot, realRoot, home = os.homedir(), sessionFilter = null } = {}) {
  const configDir = process.env.CLAUDE_CONFIG_DIR ? path.resolve(process.env.CLAUDE_CONFIG_DIR) : path.join(home, ".claude");
  const projectsDir = path.join(configDir, "projects");
  const events = [];
  const warnings = [];
  const roots = [...new Set([targetRoot, realRoot].filter(Boolean))];
  let files = [];
  try {
    files = listFiles(projectsDir, (f) => f.endsWith(".jsonl")).sort();
  } catch {}
  if (!fs.existsSync(projectsDir)) {
    return {
      events,
      status: { name: "Claude Code", scanned: false, detail: "no logs directory", files: 0 },
      warnings: ["Claude Code (no logs found)"],
    };
  }
  const slugRoots = roots.map((r) => r.replace(/\//g, "-"));
  const relevant = [];
  for (const file of files) {
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const folder = path.basename(path.dirname(file));
    if (slugRoots.some((s) => folder === s || folder.includes(s)) || roots.some((r) => raw.includes(r))) {
      relevant.push({ file, raw });
    }
  }
  if (!relevant.length) {
    return {
      events,
      status: { name: "Claude Code", scanned: false, detail: "no logs for this project", files: 0 },
      warnings: ["Claude Code (no logs for this project)"],
    };
  }

  for (const { file, raw } of relevant) {
    const baseName = path.basename(file, ".jsonl");
    const lines = raw.split("\n");
    let currentCwd = null;
    let sessionId = baseName;
    const pending = new Map();
    const seenSnapshots = new Set();

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line || line.length > 40_000_000) continue;
      if (!line.includes('"') && !line.includes("{")) continue;
      const obj = parseJsonLine(line);
      if (!obj) continue;
      const lineNo = i + 1;
      const objSession = obj.sessionId || obj.message?.sessionId;
      if (typeof objSession === "string" && objSession.trim()) sessionId = objSession.trim();
      if (obj.cwd && typeof obj.cwd === "string") currentCwd = obj.cwd;
      if (obj.attachment?.type === "environment" && obj.attachment?.snapshot?.workingDirectory) {
        currentCwd = obj.attachment.snapshot.workingDirectory;
      }
      if (sessionFilter && !sessionId.includes(sessionFilter) && !baseName.includes(sessionFilter)) continue;
      const ts = parseTime(obj.timestamp);
      const cwd = currentCwd;
      const baseEvent = {
        source: "claude-log",
        session: sessionId,
        timestamp: ts,
        file,
        line: lineNo,
        cwd,
      };

      if (obj.type === "file-history-snapshot" && obj.snapshot && typeof obj.snapshot === "object") {
        const backups = obj.snapshot.trackedFileBackups;
        if (backups && typeof backups === "object") {
          for (const [key, entry] of Object.entries(backups)) {
            if (!entry || !entry.backupFileName) continue;
            let abs;
            if (path.isAbsolute(key)) abs = path.normalize(key);
            else if (entry.realParentDir) abs = path.join(entry.realParentDir, path.basename(key));
            else abs = resolveMaybeRelative(cwd, key, home);
            if (!abs || !roots.some((r) => isInside(r, abs))) continue;
            const backupPath = path.join(configDir, "file-history", sessionId, entry.backupFileName);
            if (seenSnapshots.has(backupPath + "|" + abs)) continue;
            seenSnapshots.add(backupPath + "|" + abs);
            const content = readTextFile(backupPath);
            if (content == null) continue;
            events.push({
              ...baseEvent,
              source: "claude-file-history",
              path: abs,
              kind: "full",
              subkind: "snapshot",
              content,
              timestamp: parseTime(entry.backupTime) ?? ts,
              label: "Claude file history",
              description: "Claude file history",
              backupFile: backupPath,
            });
          }
        }
        continue;
      }

      const content = obj.message?.content;
      if (!Array.isArray(content)) continue;
      if (obj.message?.role === "assistant" || obj.type === "assistant") {
        for (const block of content) {
          if (!block || typeof block !== "object" || block.type !== "tool_use") continue;
          const name = block.name;
          const id = block.id;
          const input = block.input && typeof block.input === "object" ? block.input : {};
          if (["Write", "Edit", "MultiEdit", "Read", "Bash"].includes(name)) {
            if (id) pending.set(id, { name, input, timestamp: ts, cwd, file, line: lineNo, session: sessionId });
          }
          if (name === "Write" && typeof input.file_path === "string") {
            const abs = resolveMaybeRelative(cwd, input.file_path, home);
            if (abs && roots.some((r) => isInside(r, abs)) && typeof input.content === "string") {
              events.push({
                ...baseEvent,
                path: abs,
                kind: "full",
                subkind: "write",
                content: input.content,
                canOverwrite: true,
                label: "Claude Write",
                description: "Claude Write",
              });
            }
          } else if (name === "Edit" && typeof input.file_path === "string" && typeof input.old_string === "string" && typeof input.new_string === "string") {
            const abs = resolveMaybeRelative(cwd, input.file_path, home);
            if (abs && roots.some((r) => isInside(r, abs))) {
              events.push({
                ...baseEvent,
                path: abs,
                kind: "patch",
                patches: [{ old: input.old_string, new: input.new_string, replaceAll: !!input.replace_all }],
                label: "Claude Edit",
                description: "Claude Edit",
              });
            }
          } else if (name === "MultiEdit" && typeof input.file_path === "string" && Array.isArray(input.edits)) {
            const abs = resolveMaybeRelative(cwd, input.file_path, home);
            if (abs && roots.some((r) => isInside(r, abs))) {
              const patches = input.edits
                .filter((e) => e && typeof e.old_string === "string" && typeof e.new_string === "string")
                .map((e) => ({ old: e.old_string, new: e.new_string, replaceAll: !!e.replace_all }));
              if (patches.length) {
                events.push({
                  ...baseEvent,
                  path: abs,
                  kind: "patch",
                  patches,
                  label: "Claude MultiEdit",
                  description: "Claude MultiEdit",
                });
              }
            }
          } else if (name === "Bash" && typeof input.command === "string") {
            events.push({
              ...baseEvent,
              path: null,
              kind: "bash",
              command: input.command,
              description: "Bash",
            });
          }
        }
      } else if (obj.message?.role === "user" || obj.type === "user") {
        for (const block of content) {
          if (!block || typeof block !== "object" || block.type !== "tool_result") continue;
          const p = pending.get(block.tool_use_id);
          if (!p) continue;
          pending.delete(block.tool_use_id);
          const text = resultText(block.content);
          if (p.name === "Read") {
            if (looksLikeError(text)) continue;
            const abs = resolveMaybeRelative(p.cwd, p.input?.file_path, home);
            if (!abs || !roots.some((r) => isInside(r, abs))) continue;
            const stripped = stripReadNumbering(text);
            if (!stripped.content.trim()) continue;
            const range = stripped.firstLine != null ? `Read lines ${stripped.firstLine}-${stripped.lastLine} only` : "Read fragment only";
            events.push({
              ...baseEvent,
              path: abs,
              kind: "fragment",
              subkind: "read",
              content: stripped.content,
              description: range,
              label: "Claude Read",
            });
          } else if (p.name === "Bash") {
            const pAbsRoot = roots[0];
            const seenEvents = parseSeenFromBash(p.input?.command, text, p.cwd, pAbsRoot, {
              ...baseEvent,
              timestamp: p.timestamp,
              file: p.file,
              line: p.line,
              session: p.session,
            });
            events.push(...seenEvents);
            const readEvent = parseReadLikeBash(p.input?.command, text, p.cwd, pAbsRoot, {
              ...baseEvent,
              timestamp: p.timestamp,
              file: p.file,
              line: p.line,
              session: p.session,
            });
            if (readEvent) events.push(readEvent);
          }
        }
      }
    }
  }
  if (!events.length) {
    warnings.push("Claude Code (logs matched but no usable events)");
  }
  return {
    events,
    status: { name: "Claude Code", scanned: true, detail: events.length ? "ok" : "no usable events", files: relevant.length },
    warnings,
  };
}

export { stripReadNumbering };
