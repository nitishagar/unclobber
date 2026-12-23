import path from "node:path";
import { displayCommand, escapeControl, formatLocalTime, shellQuote, timeAgo } from "./util.js";
import { fileToJson, resultToJson, serializeEvidence, sourceLabel } from "./scan.js";

function durationBefore(thenMs, refMs) {
  const diff = Math.max(0, refMs - thenMs);
  if (diff < 60_000) return "just before loss";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} min before loss`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} h before loss`;
  return `${Math.floor(diff / 86_400_000)} d before loss`;
}

function whenText(f, now) {
  if (!Number.isFinite(f.lastTimestamp)) return "";
  if (f.cause && Number.isFinite(f.cause.timestamp) && f.lastTimestamp <= f.cause.timestamp) {
    return durationBefore(f.lastTimestamp, f.cause.timestamp);
  }
  return timeAgo(f.lastTimestamp, now);
}

function causeMeta(c) {
  const label = c.sourceLabel || sourceLabel(c.source);
  const session = c.session ? `session ${String(c.session).slice(0, 8)}` : "";
  const when = c.timestamp ? formatLocalTime(c.timestamp) : "undated";
  return [label, session, when].filter(Boolean).join(", ");
}

function causeKind(c) {
  if (c.failed) return "Possible cause (command reported an error)";
  return c.timestamp == null ? "Possible cause" : "Likely cause";
}

function causeLine(result) {
  const c = result.topCause;
  if (!c) return "Likely cause: unknown (no destructive command found)";
  const cmd = displayCommand(c.commandDisplay || c.command || "", 100);
  return `${causeKind(c)}: ${cmd}   ${causeMeta(c)}`;
}

function causeText(c) {
  if (!c) return null;
  const cmd = displayCommand(c.commandDisplay || c.command || "", 90);
  const prefix = c.failed
    ? "Possible cause (command reported an error)"
    : c.timestamp == null
      ? "Possible cause"
      : "Cause";
  return `${prefix}: ${cmd}   ${causeMeta(c)}`;
}

function sameCause(a, b) {
  return (
    (a.commandDisplay || a.command || "") === (b.commandDisplay || b.command || "") &&
    (a.source || "") === (b.source || "") &&
    (a.session || "") === (b.session || "") &&
    (a.timestamp ?? null) === (b.timestamp ?? null)
  );
}

function nextRestoreCommand(result, opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const parts = ["npx", "unclobber", "restore"];
  if (result.session) parts.push("--session", shellQuote(result.session));
  if (result.since != null) parts.push("--since", shellQuote(new Date(result.since).toISOString()));
  const cmd = parts.join(" ");
  if (opts.scanned && path.resolve(cwd, opts.scanned) !== path.resolve(cwd)) {
    return `cd ${shellQuote(result.root)} && ${cmd}`;
  }
  return cmd;
}

export function formatReport(result, opts = {}) {
  const lines = [];
  const { counts } = result;
  if (counts.lost === 0) {
    lines.push(`No lost files found in ${escapeControl(result.root)} (this does not prove nothing was lost).`);
    lines.push("Check you scanned the right folder, or try --since <time> to include older evidence.");
    if (result.unnamedGitObjects.length) lines.push(`Unnamed git objects: ${result.unnamedGitObjects.length} (not counted)`);
    if (result.warnings.length) lines.push(`Not scanned: ${result.warnings.map(escapeControl).join(" · ")}`);
    lines.push("Nothing was changed.");
    return lines.join("\n") + "\n";
  }
  lines.push(
    `${counts.lost} file${counts.lost === 1 ? "" : "s"} lost. ${counts.full} recoverable, ${counts.partial} partial, ${counts.gone} gone.`,
  );
  lines.push("Your project was not changed. Stop the agent before it writes again.");
  lines.push(causeLine(result));
  const rows = result.files.map((f) => ({
    label: f.status.toUpperCase(),
    kind: f.lostKind === "overwritten" ? "overwritten" : "deleted",
    path: escapeControl(f.path),
    desc: escapeControl(f.description),
    when: whenText(f, result.generatedAt),
    extraCause:
      f.cause && (!result.topCause || !sameCause(f.cause, result.topCause)) ? causeText(f.cause) : null,
  }));
  const pathWidth = Math.min(48, Math.max(24, ...rows.map((r) => r.path.length + 2)));
  for (const r of rows) {
    lines.push(
      `${r.label.padEnd(8)} ${r.path.padEnd(pathWidth)} ${r.kind.padEnd(11)} ${r.desc}${r.when ? `   saved ${r.when}` : ""}`,
    );
    if (r.extraCause) lines.push(`         ${r.extraCause}`);
  }
  if (result.unnamedGitObjects.length) lines.push(`Unnamed git objects: ${result.unnamedGitObjects.length} (not counted)`);
  if (result.warnings.length) lines.push(`Not scanned: ${result.warnings.map(escapeControl).join(" · ")}`);
  lines.push(`Nothing was changed. Next: ${escapeControl(nextRestoreCommand(result, opts))}`);
  return lines.join("\n") + "\n";
}

export function formatShow(result, file) {
  const j = fileToJson(file, result.root);
  const lines = [];
  lines.push(
    `${escapeControl(j.path)} — ${j.status} (${j.lostKind === "overwritten" ? "overwritten" : "deleted"} · ${escapeControl(j.description)})`,
  );
  if (j.sha256) lines.push(`SHA-256: ${j.sha256} (${j.bytes} bytes)`);
  if (j.cause) {
    const where = [j.cause.sourceLabel || sourceLabel(j.cause.source), j.cause.session ? `session ${String(j.cause.session).slice(0, 8)}` : "", j.cause.timestamp ? formatLocalTime(j.cause.timestamp) : "undated"].filter(Boolean).join(", ");
    const failed = file.cause?.failed ? " (command reported an error)" : "";
    lines.push(`Cause${failed}: ${displayCommand(j.cause.command || "", 140)}   ${where}`);
  }
  lines.push("Evidence:");
  const evs = [...j.evidence].sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
  for (const e of evs) {
    if (e.kind === "bash" && !e.command) continue;
    const ts = e.timestamp ? formatLocalTime(e.timestamp) : "undated";
    const pointer = e.file ? `${escapeControl(e.file)}${e.line ? `:${e.line}` : ""}` : e.gitObject ? `git ${e.gitObject}` : e.backupFile ? escapeControl(e.backupFile) : "";
    const hash = e.sha256 ? ` sha256:${e.sha256.slice(0, 12)}` : "";
    const cmd = e.command ? ` cmd:${displayCommand(e.command, 80)}` : "";
    lines.push(`  ${ts}  ${e.sourceLabel.padEnd(20)} ${e.kind}${e.subkind ? `/${e.subkind}` : ""}  ${pointer}${hash}${cmd}`);
  }
  lines.push("Nothing was changed. No file content is shown.");
  return lines.join("\n") + "\n";
}

export { resultToJson, fileToJson };
