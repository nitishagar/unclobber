import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanClaude } from "./sources/claude.js";
import { scanCodex } from "./sources/codex.js";
import { scanEditor } from "./sources/editor.js";
import { scanGit } from "./sources/git.js";
import { scanShellHistory } from "./sources/shell.js";
import { parseCauses, causeMatchesTarget } from "./causes.js";
import { eventBefore, expandRenames, filterRenamedSources, reconstructPath, sortEvents } from "./reconstruct.js";
import { displayCommand, escapeControl, isInside, relPath, sha256, formatLocalTime, timeAgo } from "./util.js";
import { VERSION } from "./version.js";

export const SOURCE_LABELS = {
  "claude-log": "Claude Code",
  "claude-file-history": "Claude file history",
  "codex-log": "Codex",
  "git-head": "git HEAD",
  "git-index": "git index",
  "git-reflog": "git reflog",
  "git-stash": "git stash",
  "git-worktree": "git worktree",
  "git-unreachable": "git unreachable",
  "vscode-history": "VS Code history",
  "cursor-history": "Cursor history",
  "shell-history": "shell history",
};

export function sourceLabel(source) {
  return SOURCE_LABELS[source] || source || "unknown";
}

const AUX_GIT_SOURCES = new Set(["git-reflog", "git-unreachable", "git-worktree"]);
function isGitSource(source) {
  return String(source || "").startsWith("git-");
}

function canonicalizer(targetRoot, realRoot) {
  const roots = [...new Set([targetRoot, realRoot].filter(Boolean))];
  return (abs) => {
    if (!abs) return null;
    const resolved = path.resolve(abs);
    for (const r of roots) {
      if (isInside(r, resolved)) return path.join(targetRoot, path.relative(r, resolved));
    }
    return null;
  };
}

// A delete cause is explicit only when it names a path strictly inside the project
// (never the scanned root itself), so a project-wide "." cannot prove a specific loss.
function isExplicitDeleteCause(cause, absPath, targetRoot) {
  if (!cause || cause.failed) return false;
  const root = path.resolve(targetRoot);
  return (cause.targets || []).some((t) => {
    if (t.mode !== "delete" && t.mode !== "both") return false;
    const tp = path.resolve(t.path);
    if (tp === root || !isInside(root, tp)) return false;
    return causeMatchesTarget({ ...cause, targets: [t] }, absPath, { modes: ["delete", "both"] });
  });
}

function isIgnoredPath(abs, targetRoot) {
  const rel = path.relative(targetRoot, abs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return true;
  const parts = rel.split(path.sep);
  if (parts.includes(".git")) return true;
  return false;
}

// A cause that a tool reported as failed never outranks a successful one.
export function compareCausePriority(a, b) {
  const fa = a?.failed ? 1 : 0;
  const fb = b?.failed ? 1 : 0;
  if (fa !== fb) return fa - fb;
  const ta = Number.isFinite(a?.timestamp) ? a.timestamp : -Infinity;
  const tb = Number.isFinite(b?.timestamp) ? b.timestamp : -Infinity;
  if (ta !== tb) return tb - ta;
  return (b?.seq ?? 0) - (a?.seq ?? 0);
}

export function selectTopCause(lost) {
  const counts = new Map();
  for (const f of lost || []) {
    const c = f.cause;
    if (!c || c.failed) continue;
    const rec = counts.get(c) || { cause: c, count: 0 };
    rec.count++;
    counts.set(c, rec);
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || compareCausePriority(a.cause, b.cause))[0]?.cause || null;
}

export function markMovedTo(causes, records) {
  for (const c of causes || []) {
    for (const t of c.targets || []) {
      for (const r of records || []) {
        if (t.path === r.src) t.movedTo = r.dest;
      }
    }
  }
}

export function buildCauses(rawEvents, { targetRoot, home = os.homedir() } = {}) {
  const causes = [];
  for (const ev of rawEvents || []) {
    if (ev.kind === "bash" && ev.command) {
      const withDisplay = { ...ev, commandDisplay: displayCommand(ev.command) };
      for (const c of parseCauses(withDisplay, { home })) {
        causes.push({ ...c, failed: !!ev.failed, seq: ev.seq });
      }
    } else if (ev.kind === "delete" && ev.path) {
      const rel = relPath(targetRoot, ev.path);
      const commandDisplay = displayCommand(ev.command || `delete ${rel}`);
      causes.push({
        type: "bash",
        source: ev.source,
        sourceLabel: sourceLabel(ev.source),
        session: ev.session ?? null,
        timestamp: ev.timestamp ?? null,
        file: ev.file ?? null,
        line: ev.line ?? null,
        cwd: ev.cwd ?? targetRoot,
        command: ev.command || `delete ${rel}`,
        commandDisplay,
        targets: [{ path: ev.path, mode: "delete", recursive: false }],
        failed: !!ev.failed,
        seq: ev.seq,
      });
    }
  }
  for (const ev of rawEvents || []) {
    if (ev.kind === "full" && ev.canOverwrite && ev.path) {
      const rel = relPath(targetRoot, ev.path);
      causes.push({
        type: "write",
        path: ev.path,
        pathRelative: rel,
        source: ev.source,
        sourceLabel: sourceLabel(ev.source),
        session: ev.session ?? null,
        timestamp: ev.timestamp ?? null,
        file: ev.file ?? null,
        line: ev.line ?? null,
        cwd: ev.cwd ?? targetRoot,
        command: `write ${rel}`,
        commandDisplay: `Write ${rel}`,
        targets: [{ path: ev.path, mode: "overwrite", recursive: false }],
        failed: !!ev.failed,
        seq: ev.seq,
      });
    }
  }
  return causes;
}

export function groupEventsByPath(rawEvents, targetRoot) {
  const byPath = new Map();
  for (const ev of rawEvents || []) {
    if (!ev.path) continue;
    if (isIgnoredPath(ev.path, targetRoot)) continue;
    if (!["full", "patch", "fragment", "seen", "delete", "changed"].includes(ev.kind)) continue;
    let arr = byPath.get(ev.path);
    if (!arr) {
      arr = [];
      byPath.set(ev.path, arr);
    }
    arr.push(ev);
  }
  return byPath;
}

export function scanProject({
  root = process.cwd(),
  since = null,
  session = null,
  home = os.homedir(),
  now = Date.now(),
} = {}) {
  const targetRoot = path.resolve(root);
  let st;
  try {
    st = fs.statSync(targetRoot);
  } catch {
    throw new Error(`target directory does not exist: ${targetRoot}`);
  }
  if (!st.isDirectory()) throw new Error(`target is not a directory: ${targetRoot}`);
  let realRoot = targetRoot;
  try {
    realRoot = fs.realpathSync(targetRoot);
  } catch {}
  const canonical = canonicalizer(targetRoot, realRoot);

  const claude = scanClaude({ targetRoot, realRoot, home, sessionFilter: session });
  const codex = scanCodex({ targetRoot, realRoot, home, sessionFilter: session });
  const editor = scanEditor({ targetRoot, realRoot, home });
  const shell = scanShellHistory({ targetRoot, home });

  const canonicalizeEvents = (events) => {
    const out = [];
    for (const e of events) {
      const ev = { ...e };
      if (ev.path) {
        const c = canonical(ev.path);
        if (!c) continue;
        ev.path = c;
      }
      if (ev.fromPath) {
        const c = canonical(ev.fromPath);
        if (!c) continue;
        ev.fromPath = c;
      }
      if (since != null && ev.timestamp != null && ev.timestamp < since) continue;
      out.push(ev);
    }
    return out;
  };

  const claudeEvents = canonicalizeEvents(claude.events);
  const codexEvents = canonicalizeEvents(codex.events);
  const editorEvents = canonicalizeEvents(editor.events);
  const shellEvents = canonicalizeEvents(shell.events);
  const knownPaths = new Set();
  for (const e of [...claudeEvents, ...codexEvents, ...editorEvents]) {
    if (e.path) knownPaths.add(e.path);
  }
  const git = scanGit({ targetRoot, realRoot, knownPaths, home });
  const gitEvents = canonicalizeEvents(git.events);

  let seq = 0;
  const rawEvents = [];
  for (const list of [claudeEvents, codexEvents, editorEvents, gitEvents, shellEvents]) {
    for (const e of list) rawEvents.push({ ...e, seq: seq++ });
  }

  const warnings = [...claude.warnings, ...codex.warnings, ...editor.warnings, ...git.warnings, ...shell.warnings];

  const causes = buildCauses(rawEvents, { targetRoot, home });
  const byPath = groupEventsByPath(rawEvents, targetRoot);

  const renameRecords = expandRenames(byPath, rawEvents.filter((e) => e.kind === "rename"));
  markMovedTo(causes, renameRecords);

  let lost = [];
  for (const [abs, events] of byPath) {
    const rel = relPath(targetRoot, abs);
    let diskExists = false;
    let diskIsFile = false;
    let diskContent = null;
    try {
      const lst = fs.statSync(abs);
      diskExists = true;
      diskIsFile = lst.isFile();
      if (diskIsFile) diskContent = fs.readFileSync(abs);
    } catch {}
    if (diskExists && !diskIsFile) continue;

    const orderedEvents = sortEvents(events);
    const contentEvents = orderedEvents.filter((e) => ["full", "patch", "fragment", "seen"].includes(e.kind));
    const lastContentTime = contentEvents.reduce((m, e) => (Number.isFinite(e.timestamp) && e.timestamp > m ? e.timestamp : m), 0) || null;

    if (!diskExists) {
      const res = reconstructPath(orderedEvents);
      const timedCauses = causes
        .filter((c) => c.timestamp != null && causeMatchesTarget(c, abs, { modes: ["delete", "both"] }))
        .filter((c) => !lastContentTime || c.timestamp >= lastContentTime)
        .sort(compareCausePriority);
      const untimedCauses = causes
        .filter((c) => c.timestamp == null && c.source === "shell-history" && causeMatchesTarget(c, abs, { modes: ["delete", "both"] }))
        .sort((a, b) => (a.failed ? 1 : 0) - (b.failed ? 1 : 0) || (b.seq ?? 0) - (a.seq ?? 0));
      const cause = timedCauses[0] || untimedCauses[0] || null;
      const contentEvidence = orderedEvents.some((e) => ["full", "patch", "fragment", "seen"].includes(e.kind) && !AUX_GIT_SOURCES.has(e.source));
      const changedEvents = orderedEvents.filter((e) => e.kind === "changed");
      const lastChangedTime = changedEvents.reduce((m, e) => (Number.isFinite(e.timestamp) && e.timestamp > m ? e.timestamp : m), 0) || null;
      // The delete must come from a LATER command than the last change.
      const explicitDelete =
        isExplicitDeleteCause(cause, abs, targetRoot) &&
        (!changedEvents.length || (lastChangedTime != null && cause.timestamp != null && cause.timestamp > lastChangedTime));
      if (!contentEvidence && !explicitDelete) continue;
      lost.push({
        path: rel,
        absPath: abs,
        status: res.label,
        lostKind: "missing",
        description: res.description,
        content: res.content,
        contentHash: res.content != null ? sha256(res.content) : null,
        bytes: res.content != null ? Buffer.byteLength(res.content, "utf8") : 0,
        lastTimestamp: res.lastTime,
        cause,
        events: orderedEvents,
        reconstruct: res,
      });
      continue;
    }

    // File still exists: check whether a destructive event replaced earlier content.
    if (diskContent == null) continue;
    const diskHash = sha256(diskContent);
    const overwriteCauses = [];
    for (const ev of orderedEvents) {
      if (!(ev.kind === "full" && ev.canOverwrite && ev.path)) continue;
      const before = orderedEvents.filter((e) => eventBefore(e, ev) && !isGitSource(e.source));
      const pre = reconstructPath(before);
      if (pre.content != null && sha256(pre.content) !== diskHash) {
        overwriteCauses.push({
          timestamp: ev.timestamp ?? null,
          seq: ev.seq,
          cause: {
            type: "write",
            path: abs,
            pathRelative: rel,
            source: ev.source,
            sourceLabel: sourceLabel(ev.source),
            session: ev.session ?? null,
            timestamp: ev.timestamp ?? null,
            file: ev.file ?? null,
            line: ev.line ?? null,
            cwd: ev.cwd ?? targetRoot,
            command: `write ${rel}`,
            commandDisplay: `Write ${rel}`,
            targets: [{ path: abs, mode: "overwrite", recursive: false }],
            seq: ev.seq,
          },
          pre,
        });
      }
    }
    for (const c of causes) {
      if (c.timestamp == null) continue;
      if (!causeMatchesTarget(c, abs, { modes: ["overwrite", "both"] })) continue;
      const before = orderedEvents.filter((e) => eventBefore(e, c) && !isGitSource(e.source));
      const pre = reconstructPath(before);
      if (pre.content != null && sha256(pre.content) !== diskHash) {
        overwriteCauses.push({ timestamp: c.timestamp, seq: c.seq ?? 0, cause: c, pre });
      }
    }
    overwriteCauses.sort(
      (a, b) => (a.cause.failed ? 1 : 0) - (b.cause.failed ? 1 : 0) || (b.timestamp ?? 0) - (a.timestamp ?? 0) || (b.seq ?? 0) - (a.seq ?? 0),
    );
    const chosen = overwriteCauses[0];
    if (chosen) {
      const pre = chosen.pre;
      lost.push({
        path: rel,
        absPath: abs,
        status: pre.label,
        lostKind: "overwritten",
        description: pre.description,
        content: pre.content,
        contentHash: pre.content != null ? sha256(pre.content) : null,
        bytes: pre.content != null ? Buffer.byteLength(pre.content, "utf8") : 0,
        lastTimestamp: pre.lastTime,
        cause: chosen.cause,
        events: orderedEvents,
        reconstruct: pre,
      });
    }
  }

  lost = filterRenamedSources(lost, renameRecords, (p) => fs.existsSync(p));
  const statusOrder = { Full: 0, Partial: 1, Gone: 2 };
  lost.sort((a, b) => statusOrder[a.status] - statusOrder[b.status] || a.path.localeCompare(b.path));
  const counts = {
    lost: lost.length,
    full: lost.filter((f) => f.status === "Full").length,
    partial: lost.filter((f) => f.status === "Partial").length,
    gone: lost.filter((f) => f.status === "Gone").length,
  };

  // Top cause: the cause that appears on the most lost files, tie-break latest/seq.
  const topCause = selectTopCause(lost);
  const onlyUndated = topCause && topCause.timestamp == null;

  return {
    root: targetRoot,
    realRoot,
    generatedAt: now,
    since,
    session,
    counts,
    full: counts.full,
    partial: counts.partial,
    gone: counts.gone,
    files: lost,
    topCause: topCause ? { ...topCause, undated: !!onlyUndated } : null,
    causes,
    warnings,
    sources: [claude.status, codex.status, editor.status, git.status, shell.status],
    unnamedGitObjects: git.unnamedGitObjects || [],
  };
}

export function exitCodeForScan(result) {
  if (result.counts.lost === 0) return 0;
  return result.counts.full === result.counts.lost ? 0 : 1;
}

export function serializeEvidence(events, targetRoot) {
  const out = [];
  for (const ev of events) {
    const item = {
      source: ev.source,
      sourceLabel: sourceLabel(ev.source),
      kind: ev.kind,
      subkind: ev.subkind || null,
      timestamp: ev.timestamp ?? null,
      file: ev.file || null,
      line: ev.line ?? null,
      session: ev.session ?? null,
      sha256: ev.content != null ? sha256(ev.content) : null,
      bytes: ev.content != null ? Buffer.byteLength(ev.content, "utf8") : null,
    };
    if (ev.command) item.command = displayCommand(ev.command);
    if (ev.backupFile) item.backupFile = ev.backupFile;
    if (ev.gitRef) item.gitRef = ev.gitRef;
    if (ev.gitObject) item.gitObject = ev.gitObject;
    out.push(item);
  }
  return out;
}

export function fileToJson(f, targetRoot) {
  return {
    path: f.path,
    status: f.status,
    lostKind: f.lostKind,
    description: f.description,
    sha256: f.contentHash,
    bytes: f.bytes,
    lastTimestamp: f.lastTimestamp ?? null,
    cause: f.cause
      ? {
          type: f.cause.type,
          command: f.cause.commandDisplay || f.cause.command,
          rawCommand: f.cause.command ? displayCommand(f.cause.command, 500) : null,
          source: f.cause.source || null,
          sourceLabel: f.cause.sourceLabel || (f.cause.source ? sourceLabel(f.cause.source) : null),
          session: f.cause.session || null,
          timestamp: f.cause.timestamp ?? null,
          file: f.cause.file || null,
          line: f.cause.line ?? null,
          failed: f.cause.failed === true,
        }
      : null,
    evidence: serializeEvidence(eventsTimelineFor(f), targetRoot),
  };
}

function eventsTimelineFor(f) {
  return sortEvents(f.events || []);
}

export function resultToJson(result) {
  return {
    tool: "unclobber",
    version: VERSION,
    root: result.root,
    generatedAt: result.generatedAt,
    since: result.since,
    session: result.session,
    counts: result.counts,
    topCause: result.topCause
      ? {
          type: result.topCause.type,
          command: result.topCause.commandDisplay || result.topCause.command,
          source: result.topCause.source || null,
          sourceLabel: result.topCause.sourceLabel || (result.topCause.source ? sourceLabel(result.topCause.source) : null),
          session: result.topCause.session || null,
          timestamp: result.topCause.timestamp ?? null,
          time: result.topCause.timestamp ? formatLocalTime(result.topCause.timestamp) : null,
          file: result.topCause.file || null,
          line: result.topCause.line ?? null,
          failed: result.topCause.failed === true,
          undated: !!result.topCause.undated,
        }
      : null,
    files: result.files.map((f) => fileToJson(f, result.root)),
    sources: result.sources,
    warnings: result.warnings,
    unnamedGitObjects: result.unnamedGitObjects.map((o) => ({ sha: o.sha, type: o.type })),
  };
}

export { eventBefore, causeMatchesTarget, escapeControl };
