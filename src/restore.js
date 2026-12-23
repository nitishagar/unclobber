import fs from "node:fs";
import path from "node:path";
import { escapeControl, formatLocalTime, isInside, sha256, shellQuote } from "./util.js";

function makeTimestamp(now) {
  const d = new Date(now);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function safeRelativePath(rel) {
  if (typeof rel !== "string" || rel.length === 0) throw new Error("invalid empty path");
  if (path.isAbsolute(rel) || rel.startsWith("/") || rel.includes("\\")) throw new Error(`refusing unsafe path: ${rel}`);
  const parts = rel.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") throw new Error(`refusing unsafe path: ${rel}`);
  }
  return parts;
}

function ensureSubdir(outRoot, parts) {
  let cur = outRoot;
  for (const part of parts) {
    cur = path.join(cur, part);
    if (!isInside(outRoot, cur)) throw new Error("path escapes recovery directory");
    if (fs.existsSync(cur)) {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`refusing non-directory inside recovery folder: ${cur}`);
    } else {
      fs.mkdirSync(cur, { mode: 0o700 });
      try {
        fs.chmodSync(cur, 0o700);
      } catch {}
    }
  }
  return cur;
}

function writeExclusive(file, content) {
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    try {
      fs.fsyncSync(fd);
    } catch {}
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
}

export function restoreFromResult(result, {
  paths = [],
  out = null,
  includePartial = false,
  cwd = process.cwd(),
  now = Date.now(),
} = {}) {
  const targetRoot = result.root;
  let selected = [];
  const skipped = [];

  if (paths.length) {
    for (const p of paths) {
      const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(cwd, p);
      let f = result.files.find((x) => path.resolve(x.absPath) === abs);
      if (!f) f = result.files.find((x) => x.path === p || x.path === p.replace(/^\.\//, ""));
      if (!f) throw new Error(`not a lost file in this scan: ${p} (run npx unclobber to list lost files)`);
      if (f.status === "Gone") {
        skipped.push({ path: f.path, reason: "gone (no content survives)" });
        continue;
      }
      if (f.status === "Partial" && !includePartial) {
        skipped.push({ path: f.path, reason: "partial (use --include-partial)" });
        continue;
      }
      selected.push(f);
    }
  } else {
    for (const f of result.files) {
      if (f.status === "Full") selected.push(f);
      else if (f.status === "Partial" && includePartial) selected.push(f);
      else if (f.status === "Partial") skipped.push({ path: f.path, reason: "partial (use --include-partial)" });
      else if (f.status === "Gone") skipped.push({ path: f.path, reason: "gone (no content survives)" });
    }
  }

  const uniqueSelected = [...new Map(selected.map((f) => [f.absPath, f])).values()];
  let outDir;
  if (out) {
    outDir = path.resolve(cwd, out);
  } else {
    outDir = path.resolve(path.dirname(targetRoot), `${path.basename(targetRoot)}.unclobber-${makeTimestamp(now)}`);
  }
  if (path.resolve(outDir) === path.resolve(targetRoot) || isInside(targetRoot, outDir) || isInside(path.join(targetRoot, ".git"), outDir)) {
    throw new Error(`refusing output directory inside the project: ${outDir}`);
  }
  if (fs.existsSync(outDir)) {
    throw new Error(`refusing to overwrite existing output directory: ${outDir} (choose a new --out path or omit --out)`);
  }

  const restored = [];
  if (uniqueSelected.length === 0) {
    return { outDir: null, root: targetRoot, restored, skipped, exitCode: skipped.length ? 1 : 0 };
  }

  fs.mkdirSync(outDir, { mode: 0o700 });
  try {
    fs.chmodSync(outDir, 0o700);
  } catch {}

  const manifestRows = [];
  try {
    for (const f of uniqueSelected) {
      if (typeof f.content !== "string") {
        skipped.push({ path: f.path, reason: "no content" });
        continue;
      }
      const parts = safeRelativePath(f.path);
      const fileName = f.status === "Partial" ? `${parts[parts.length - 1]}.partial` : parts[parts.length - 1];
      const dirParts = parts.slice(0, -1);
      const dir = ensureSubdir(outDir, dirParts);
      const dest = path.join(dir, fileName);
      if (!isInside(outDir, dest)) throw new Error("path escapes recovery directory");
      const expectedHash = sha256(f.content);
      writeExclusive(dest, f.content);
      const onDisk = fs.readFileSync(dest);
      const actualHash = sha256(onDisk);
      if (actualHash !== expectedHash) throw new Error(`checksum mismatch after writing ${f.path}`);
      const relOut = path.relative(outDir, dest).split(path.sep).join("/");
      restored.push({
        path: f.path,
        outPath: relOut,
        status: f.status,
        source: f.reconstruct?.fullInfo?.source || f.events?.find((e) => e.kind === "full")?.source || "fragment",
        sha256: expectedHash,
        bytes: Buffer.byteLength(f.content, "utf8"),
        timestamp: f.lastTimestamp ?? null,
      });
      const sourceEvent = f.reconstruct?.fullInfo || f.events?.filter((e) => e.kind === "full").at(-1);
      const source = sourceEvent?.source || (f.status === "Partial" ? "fragment" : "unknown");
      const time = f.lastTimestamp ? formatLocalTime(f.lastTimestamp) : "unknown";
      manifestRows.push(
        `| ${escapeControl(relOut).replace(/\|/g, "\\|")} | ${f.status} | ${escapeControl(source)} | ${escapeControl(time)} | \`${expectedHash}\` |`,
      );
    }
    const recoveryMd = [
      "# unclobber recovery",
      "",
      `Created ${formatLocalTime(now)} in a side folder. The original project was not changed.`,
      "",
      "| File | Label | Source | Time | SHA-256 |",
      "|---|---|---|---|---|",
      ...manifestRows,
      "",
      "These copies are verified against the hashes above. Compare before copying anything back:",
      "",
      "```sh",
      `diff -r "${escapeControl(targetRoot)}" "${escapeControl(outDir)}"`,
      "```",
      "",
    ].join("\n");
    writeExclusive(path.join(outDir, "RECOVERY.md"), recoveryMd);
  } catch (err) {
    throw err;
  }

  return {
    outDir,
    root: targetRoot,
    restored,
    skipped,
    exitCode: skipped.length ? 1 : 0,
  };
}

export function formatRestore(result) {
  const lines = [];
  if (!result.outDir) {
    lines.push("Nothing to restore. No files were changed.");
    for (const s of result.skipped) lines.push(`SKIPPED ${s.path}: ${s.reason}`);
    return lines.join("\n") + "\n";
  }
  const total = result.restored.length + result.skipped.length;
  if (result.skipped.length) {
    lines.push(`Restored ${result.restored.length} of ${total} lost files to ${escapeControl(result.outDir)} — original project untouched.`);
  } else {
    lines.push(`Restored ${result.restored.length} file${result.restored.length === 1 ? "" : "s"} to ${escapeControl(result.outDir)} — original project untouched.`);
  }
  for (const r of result.restored) {
    lines.push(`  ${r.status.padEnd(7)} ${escapeControl(r.outPath)}   sha256 ${r.sha256.slice(0, 12)}  ${escapeControl(r.source)}`);
  }
  for (const s of result.skipped) lines.push(`  NOT RESTORED ${escapeControl(s.path)}: ${s.reason}`);
  if (result.root && result.root !== result.outDir) {
    lines.push(`Compare before copying anything back: diff -r ${shellQuote(result.root)} ${shellQuote(result.outDir)}`);
  }
  lines.push(`Recovery notes: ${path.join(result.outDir, "RECOVERY.md")}`);
  return lines.join("\n") + "\n";
}
