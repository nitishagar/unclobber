import { displayCommand, escapeControl, formatLocalTime, timeAgo } from "./util.js";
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

function causeLine(result) {
  const c = result.topCause;
  if (!c) return "Likely cause: unknown (no destructive command found)";
  const cmd = displayCommand(c.commandDisplay || c.command || "", 100);
  const label = c.sourceLabel || sourceLabel(c.source);
  const session = c.session ? `session ${String(c.session).slice(0, 8)}` : "";
  const when = c.timestamp ? formatLocalTime(c.timestamp) : "undated";
  const meta = [label, session, when].filter(Boolean).join(", ");
  return `${c.timestamp == null ? "Possible cause" : "Likely cause"}: ${cmd}   ${meta}`;
}

export function formatReport(result) {
  const lines = [];
  const { counts } = result;
  if (counts.lost === 0) {
    lines.push(`No lost files found in ${escapeControl(result.root)}.`);
    if (result.warnings.length) lines.push(`Not scanned: ${result.warnings.map(escapeControl).join(" · ")}`);
    lines.push("Nothing was changed.");
    return lines.join("\n") + "\n";
  }
  lines.push(
    `${counts.lost} file${counts.lost === 1 ? "" : "s"} lost. ${counts.full} recoverable, ${counts.partial} partial, ${counts.gone} gone.`,
  );
  lines.push(causeLine(result));
  const rows = result.files.map((f) => ({
    label: f.status.toUpperCase(),
    path: escapeControl(f.path),
    desc: escapeControl(f.description),
    when: whenText(f, result.generatedAt),
  }));
  const pathWidth = Math.min(48, Math.max(24, ...rows.map((r) => r.path.length + 2)));
  for (const r of rows) {
    lines.push(`${r.label.padEnd(8)} ${r.path.padEnd(pathWidth)} ${r.desc}${r.when ? `   ${r.when}` : ""}`);
  }
  if (result.unnamedGitObjects.length) lines.push(`Unnamed git objects: ${result.unnamedGitObjects.length} (not counted)`);
  if (result.warnings.length) lines.push(`Not scanned: ${result.warnings.map(escapeControl).join(" · ")}`);
  lines.push("Nothing was changed. Next: npx unclobber restore");
  return lines.join("\n") + "\n";
}

export function formatShow(result, file) {
  const j = fileToJson(file, result.root);
  const lines = [];
  lines.push(`${escapeControl(j.path)} — ${j.status} (${escapeControl(j.description)})`);
  if (j.sha256) lines.push(`SHA-256: ${j.sha256} (${j.bytes} bytes)`);
  if (j.cause) {
    const where = [j.cause.sourceLabel || sourceLabel(j.cause.source), j.cause.session ? `session ${String(j.cause.session).slice(0, 8)}` : "", j.cause.timestamp ? formatLocalTime(j.cause.timestamp) : "undated"].filter(Boolean).join(", ");
    lines.push(`Cause: ${displayCommand(j.cause.command || "", 140)}   ${where}`);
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
