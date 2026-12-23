import fs from "node:fs";
import path from "node:path";
import { escapeControl, formatLocalTime, isInside, sha256, shellQuote } from "./util.js";

const MANIFEST_NAME = "RECOVERY.md";

function makeTimestamp(now) {
  const d = new Date(now);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function safeRelativePath(rel) {
  if (typeof rel !== "string" || rel.length === 0) throw new Error("invalid empty path");
  if (path.isAbsolute(rel) || rel.startsWith("/") || (path.sep === "\\" && rel.includes("\\"))) {
    throw new Error(`refusing unsafe path: ${rel}`);
  }
  const parts = rel.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") throw new Error(`refusing unsafe path: ${rel}`);
  }
  return parts;
}

function realpathOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function lstatExists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

// The real path p would have once its missing tail is created: resolve the nearest
// existing ancestor (following symlinks there) and append the plain names below it.
function futureRealPath(p) {
  let cur = path.resolve(p);
  const tail = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  const base = realpathOrNull(cur) || cur;
  return tail.length ? path.join(base, ...tail) : base;
}

function assertOutsideProject(realOut, { targetRoot, realRoot, outDir }) {
  const roots = new Set(
    [path.resolve(targetRoot), realpathOrNull(targetRoot), realRoot].filter(Boolean).map((r) => path.resolve(r)),
  );
  for (const root of roots) {
    if (realOut === root || isInside(root, realOut)) {
      throw new Error(`refusing output directory inside the project: ${outDir}`);
    }
  }
  const realGit = realpathOrNull(path.join(targetRoot, ".git"));
  if (realGit && (realOut === realGit || isInside(realGit, realOut))) {
    throw new Error(`refusing output directory inside the project: ${outDir}`);
  }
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

function hasContent(content) {
  return typeof content === "string" || Buffer.isBuffer(content);
}

function contentBytes(content) {
  return Buffer.isBuffer(content) ? content.length : Buffer.byteLength(content, "utf8");
}

function destinationParts(f) {
  const parts = safeRelativePath(f.path);
  const last = parts[parts.length - 1];
  return { dirParts: parts.slice(0, -1), fileName: f.status === "Partial" ? `${last}.partial` : last };
}

// Destination clashes are decided before anything is written: exact duplicates,
// a file that another entry needs as a directory (either way round), and the
// manifest name. The first entry in report order wins; the loser is skipped.
function findCollision(relOut, plannedFiles, plannedDirs) {
  if (plannedFiles.has(relOut)) return relOut;
  if (plannedDirs.has(relOut)) return plannedDirs.get(relOut);
  const parts = relOut.split("/");
  for (let i = 1; i < parts.length; i++) {
    const parent = parts.slice(0, i).join("/");
    if (plannedFiles.has(parent)) return parent;
  }
  return null;
}

function recordPlanned(relOut, plannedFiles, plannedDirs) {
  plannedFiles.add(relOut);
  const parts = relOut.split("/");
  for (let i = 1; i < parts.length; i++) plannedDirs.set(parts.slice(0, i).join("/"), relOut);
}

// The manifest must never collide with a recovered file (or a directory one
// needs): keep RECOVERY.md when it is free, otherwise take the next free name.
function chooseManifestName(plannedFiles, plannedDirs) {
  const taken = (name) => plannedFiles.has(name) || plannedDirs.has(name);
  if (!taken(MANIFEST_NAME)) return MANIFEST_NAME;
  const base = "RECOVERY.unclobber";
  let name = `${base}.md`;
  for (let i = 2; taken(name); i++) name = `${base}-${i}.md`;
  return name;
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

  const planned = [];
  const plannedFiles = new Set();
  const plannedDirs = new Map();
  for (const f of uniqueSelected) {
    if (!hasContent(f.content)) {
      skipped.push({ path: f.path, reason: "no content" });
      continue;
    }
    let dirParts;
    let fileName;
    try {
      ({ dirParts, fileName } = destinationParts(f));
    } catch (err) {
      skipped.push({ path: f.path, reason: err.message });
      continue;
    }
    const relOut = [...dirParts, fileName].join("/");
    const clash = findCollision(relOut, plannedFiles, plannedDirs);
    if (clash) {
      skipped.push({ path: f.path, reason: `destination collision with ${clash}` });
      continue;
    }
    recordPlanned(relOut, plannedFiles, plannedDirs);
    planned.push({ f, relOut, dirParts, fileName });
  }

  let outDir;
  if (out) {
    outDir = path.resolve(cwd, out);
  } else {
    outDir = path.resolve(path.dirname(targetRoot), `${path.basename(targetRoot)}.unclobber-${makeTimestamp(now)}`);
  }
  const realRoot = result.realRoot || realpathOrNull(targetRoot);
  const manifestName = chooseManifestName(plannedFiles, plannedDirs);
  assertOutsideProject(futureRealPath(outDir), { targetRoot, realRoot, outDir });
  if (fs.existsSync(outDir) || lstatExists(outDir)) {
    throw new Error(`refusing to overwrite existing output directory: ${outDir} (choose a new --out path or omit --out)`);
  }

  const restored = [];
  if (uniqueSelected.length === 0) {
    return { outDir: null, root: targetRoot, restored, skipped, exitCode: skipped.length ? 1 : 0 };
  }

  fs.mkdirSync(outDir, { mode: 0o700 });
  try {
    assertOutsideProject(fs.realpathSync(outDir), { targetRoot, realRoot, outDir });
  } catch (err) {
    try {
      fs.rmdirSync(outDir);
    } catch {}
    throw err;
  }
  try {
    fs.chmodSync(outDir, 0o700);
  } catch {}

  const manifestRows = [];
  for (const { f, relOut, dirParts, fileName } of planned) {
    try {
      const dir = ensureSubdir(outDir, dirParts);
      const dest = path.join(dir, fileName);
      if (!isInside(outDir, dest)) throw new Error("path escapes recovery directory");
      const expectedHash = sha256(f.content);
      writeExclusive(dest, f.content);
      const actualHash = sha256(fs.readFileSync(dest));
      if (actualHash !== expectedHash) throw new Error(`checksum mismatch after writing ${f.path}`);
      const sourceEvent = f.reconstruct?.fullInfo || f.events?.filter((e) => e.kind === "full").at(-1);
      const source = sourceEvent?.source || (f.status === "Partial" ? "fragment" : "unknown");
      restored.push({
        path: f.path,
        outPath: relOut,
        status: f.status,
        source,
        sha256: expectedHash,
        bytes: contentBytes(f.content),
        timestamp: f.lastTimestamp ?? null,
      });
      const time = f.lastTimestamp ? formatLocalTime(f.lastTimestamp) : "unknown";
      manifestRows.push(
        `| ${escapeControl(relOut).replace(/\|/g, "\\|")} | ${f.status} | ${escapeControl(source)} | ${escapeControl(time)} | \`${expectedHash}\` |`,
      );
    } catch (err) {
      try {
        fs.rmSync(path.join(outDir, ...dirParts, fileName), { force: true });
      } catch {}
      skipped.push({ path: f.path, reason: `write failed: ${err.code || err.message}` });
    }
  }

  const manifestPath = path.join(outDir, manifestName);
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
    `diff -r ${shellQuote(targetRoot)} ${shellQuote(outDir)}`,
    "```",
    "",
  ].join("\n");
  writeExclusive(manifestPath, recoveryMd);

  return {
    outDir,
    manifestPath,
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
    for (const s of result.skipped) lines.push(`SKIPPED ${escapeControl(s.path)}: ${escapeControl(s.reason)}`);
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
  for (const s of result.skipped) lines.push(`  NOT RESTORED ${escapeControl(s.path)}: ${escapeControl(s.reason)}`);
  if (result.root && result.root !== result.outDir) {
    lines.push(`Compare before copying anything back: diff -r ${escapeControl(shellQuote(result.root))} ${escapeControl(shellQuote(result.outDir))}`);
  }
  lines.push(`Recovery notes: ${escapeControl(result.manifestPath || path.join(result.outDir, MANIFEST_NAME))}`);
  return lines.join("\n") + "\n";
}
