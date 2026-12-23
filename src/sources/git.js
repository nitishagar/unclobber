import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { isInside } from "../util.js";

function git(cwd, args, { maxBuffer = 64 * 1024 * 1024, timeout = 30_000 } = {}) {
  return spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    maxBuffer,
    timeout,
  });
}

function parseLsTreeZ(out) {
  const entries = [];
  const parts = String(out || "").split("\0");
  for (const part of parts) {
    if (!part) continue;
    const tab = part.indexOf("\t");
    if (tab < 0) continue;
    const meta = part.slice(0, tab).split(" ");
    const rel = part.slice(tab + 1);
    if (meta.length >= 3 && meta[1] === "blob") entries.push({ mode: meta[0], sha: meta[2], rel });
  }
  return entries;
}

function parseLsFilesStageZ(out) {
  const entries = [];
  for (const part of String(out || "").split("\0")) {
    if (!part) continue;
    const tab = part.indexOf("\t");
    if (tab < 0) continue;
    const meta = part.slice(0, tab).split(/\s+/);
    const rel = part.slice(tab + 1);
    if (meta.length >= 3) entries.push({ mode: meta[0], sha: meta[1], stage: meta[2], rel });
  }
  return entries;
}

function objectMtime(repoRoot, sha) {
  try {
    const loose = path.join(repoRoot, ".git", "objects", sha.slice(0, 2), sha.slice(2));
    if (fs.existsSync(loose)) return fs.statSync(loose).mtimeMs;
    const gitDir = path.join(repoRoot, ".git");
    if (fs.statSync(gitDir).isFile()) return null;
    const packDir = path.join(gitDir, "objects", "pack");
    if (fs.existsSync(packDir)) {
      const packs = fs.readdirSync(packDir).filter((f) => f.endsWith(".pack")).map((f) => fs.statSync(path.join(packDir, f)).mtimeMs);
      if (packs.length) return Math.max(...packs);
    }
  } catch {}
  return null;
}

export function scanGit({ targetRoot, realRoot, knownPaths = new Set(), home = process.env.HOME || "" } = {}) {
  const events = [];
  const warnings = [];
  const roots = [...new Set([targetRoot, realRoot].filter(Boolean))];
  const probe = git(targetRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (probe.status !== 0 || String(probe.stdout).trim() !== "true") {
    return {
      events,
      status: { name: "Git", scanned: false, detail: "not a git repository", files: 0 },
      warnings: [],
      unnamedGitObjects: [],
    };
  }
  const topRes = git(targetRoot, ["rev-parse", "--show-toplevel"]);
  const repoRoot = path.resolve(String(topRes.stdout || "").trim() || targetRoot);
  const blobCache = new Map();
  const readBlob = (sha) => {
    if (blobCache.has(sha)) return blobCache.get(sha);
    const r = git(repoRoot, ["cat-file", "blob", sha]);
    const value = r.status === 0 ? r.stdout : null;
    blobCache.set(sha, value);
    return value;
  };
  const relToTarget = (repoRel) => {
    const abs = path.join(repoRoot, repoRel.split("/").join(path.sep));
    if (!roots.some((r) => isInside(r, abs))) return null;
    // map repo-relative path to target-relative absolute under the queried root
    const root = roots.find((r) => isInside(r, abs));
    return { abs, root };
  };
  const addTreeEvents = (treeish, meta, { onlyMissing = false } = {}) => {
    const r = git(repoRoot, ["ls-tree", "-r", "-z", treeish]);
    if (r.status !== 0) return;
    const entries = parseLsTreeZ(r.stdout);
    for (const ent of entries) {
      const mapped = relToTarget(ent.rel);
      if (!mapped) continue;
      const exists = fs.existsSync(mapped.abs);
      const known = knownPaths.has(mapped.abs);
      if (onlyMissing && exists) continue;
      if (exists && !known && !meta.includeExistingKnown) continue;
      if (!exists || known) {
        const content = readBlob(ent.sha);
        if (content == null) continue;
        events.push({
          source: meta.source,
          session: null,
          timestamp: meta.timestamp ?? null,
          file: null,
          line: null,
          cwd: repoRoot,
          path: mapped.abs,
          kind: "full",
          subkind: "git",
          content,
          label: meta.label,
          description: meta.label,
          gitRef: meta.ref || treeish,
          gitObject: ent.sha,
        });
      }
    }
  };
  let scannedFiles = 0;

  // HEAD and index.
  const headCheck = git(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  if (headCheck.status === 0) {
    const ct = Number(String(git(repoRoot, ["show", "-s", "--format=%ct", "HEAD"]).stdout || "").trim()) * 1000;
    addTreeEvents("HEAD", { source: "git-head", label: "git HEAD", timestamp: Number.isFinite(ct) && ct > 0 ? ct : null, ref: "HEAD", includeExistingKnown: true });
  }
  const indexRes = git(repoRoot, ["ls-files", "--stage", "-z"]);
  if (indexRes.status === 0) {
    let indexMtime = null;
    try {
      const gitDir = path.join(repoRoot, ".git");
      const idx = fs.statSync(gitDir).isFile() ? path.join(repoRoot, ".git") : path.join(gitDir, "index");
      indexMtime = fs.existsSync(idx) && fs.statSync(idx).isFile() ? fs.statSync(idx).mtimeMs : null;
    } catch {}
    for (const ent of parseLsFilesStageZ(indexRes.stdout)) {
      if (ent.stage !== "0") continue;
      const mapped = relToTarget(ent.rel);
      if (!mapped) continue;
      const exists = fs.existsSync(mapped.abs);
      if (exists && !knownPaths.has(mapped.abs)) continue;
      const content = readBlob(ent.sha);
      if (content == null) continue;
      events.push({
        source: "git-index",
        session: null,
        timestamp: indexMtime,
        file: null,
        line: null,
        cwd: repoRoot,
        path: mapped.abs,
        kind: "full",
        subkind: "git",
        content,
        label: "git index",
        description: "git index",
        gitObject: ent.sha,
      });
      scannedFiles++;
    }
  }

  // Reflog, all refs and stash commits.
  const commitSet = new Map();
  const rev = git(repoRoot, ["reflog", "show", "--all", "--format=%H"]);
  if (rev.status === 0) {
    for (const sha of String(rev.stdout).split(/\s+/).filter(Boolean).slice(0, 40)) commitSet.set(sha, "git-reflog");
  }
  const stash = git(repoRoot, ["stash", "list", "--format=%H"]);
  if (stash.status === 0) {
    for (const sha of String(stash.stdout).split(/\s+/).filter(Boolean).slice(0, 20)) commitSet.set(sha, "git-stash");
  }
  if (commitSet.size) {
    const shas = [...commitSet.keys()].slice(0, 60);
    const info = git(repoRoot, ["show", "-s", "--format=%H %ct", ...shas]);
    const tsBySha = new Map();
    if (info.status === 0) {
      for (const line of String(info.stdout).split("\n")) {
        const [sha, ct] = line.trim().split(/\s+/);
        if (sha && ct) tsBySha.set(sha, Number(ct) * 1000);
      }
    }
    for (const sha of shas) {
      const source = commitSet.get(sha);
      const label = source === "git-stash" ? "git stash" : "git reflog";
      const ts = tsBySha.get(sha) ?? null;
      let treeishes = [sha];
      if (source === "git-stash") {
        // A stash commit's parents hold the index and (with -u) untracked files.
        const p = git(repoRoot, ["rev-list", "--parents", "-n", "1", sha]);
        if (p.status === 0) treeishes = String(p.stdout).trim().split(/\s+/).filter(Boolean);
      }
      for (const treeish of treeishes) {
        const r = git(repoRoot, ["ls-tree", "-r", "-z", treeish]);
        if (r.status !== 0) continue;
        for (const ent of parseLsTreeZ(r.stdout)) {
          const mapped = relToTarget(ent.rel);
          if (!mapped) continue;
          const exists = fs.existsSync(mapped.abs);
          if (exists && !knownPaths.has(mapped.abs) && source !== "git-stash") continue;
          const content = readBlob(ent.sha);
          if (content == null) continue;
          events.push({
            source,
            session: null,
            timestamp: ts,
            file: null,
            line: null,
            cwd: repoRoot,
            path: mapped.abs,
            kind: "full",
            subkind: "git",
            content,
            label,
            description: label,
            gitRef: sha,
            gitObject: ent.sha,
          });
          scannedFiles++;
        }
      }
    }
  }

  // Unreachable objects, trees map blobs to paths; leftovers are "unnamed".
  const unreachable = new Map();
  const fsck = git(repoRoot, ["fsck", "--unreachable", "--no-reflogs", "--no-progress"]);
  if (fsck.status === 0) {
    for (const line of String(fsck.stdout).split("\n")) {
      const m = /^unreachable (blob|tree|commit|tag) ([0-9a-f]{40,64})$/.exec(line.trim());
      if (m) unreachable.set(m[2], m[1]);
    }
  }
  const mappedUnreachableBlobs = new Set();
  for (const [sha, type] of [...unreachable.entries()]) {
    if (type !== "tree" && type !== "commit") continue;
    const r = git(repoRoot, ["ls-tree", "-r", "-z", sha]);
    if (r.status !== 0) continue;
    const ts = type === "commit" ? Number(String(git(repoRoot, ["show", "-s", "--format=%ct", sha]).stdout || "").trim()) * 1000 : objectMtime(repoRoot, sha);
    for (const ent of parseLsTreeZ(r.stdout)) {
      const mapped = relToTarget(ent.rel);
      if (!mapped) continue;
      mappedUnreachableBlobs.add(ent.sha);
      // Named unreachable history is only useful when another source names the path.
      if (!knownPaths.has(mapped.abs)) continue;
      const content = readBlob(ent.sha);
      if (content == null) continue;
      events.push({
        source: "git-unreachable",
        session: null,
        timestamp: Number.isFinite(ts) && ts > 0 ? ts : objectMtime(repoRoot, ent.sha),
        file: null,
        line: null,
        cwd: repoRoot,
        path: mapped.abs,
        kind: "full",
        subkind: "git",
        content,
        label: "git unreachable",
        description: "git unreachable",
        gitObject: ent.sha,
      });
      scannedFiles++;
    }
  }
  const unnamedGitObjects = [];
  for (const [sha, type] of unreachable.entries()) {
    if (type !== "blob" || mappedUnreachableBlobs.has(sha)) {
      unnamedGitObjects.push({ sha, type });
    }
  }

  // Sibling worktrees: read copies for paths missing in the target.
  const wtRes = git(targetRoot, ["worktree", "list", "--porcelain"]);
  if (wtRes.status === 0 && (fs.existsSync(targetRoot) || true)) {
    const wtPaths = [];
    for (const line of String(wtRes.stdout).split("\n")) {
      if (line.startsWith("worktree ")) wtPaths.push(line.slice("worktree ".length).trim());
    }
    const skipDirs = new Set([".git", "node_modules", "dist", "build", "target", "vendor", ".next", ".nuxt", ".venv", "venv", "__pycache__", ".wrangler"]);
    for (const wt of wtPaths) {
      if (!wt || path.resolve(wt) === path.resolve(targetRoot)) continue;
      if (!fs.existsSync(wt)) continue;
      const relFromRepo = path.relative(repoRoot, targetRoot);
      const mappedRoot = relFromRepo && !relFromRepo.startsWith("..") ? path.join(wt, relFromRepo) : wt;
      if (!fs.existsSync(mappedRoot)) continue;
      const walk = (dir, depth = 0) => {
        if (depth > 12) return;
        let entries;
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of entries) {
          if (ent.isDirectory()) {
            if (skipDirs.has(ent.name)) continue;
            walk(path.join(dir, ent.name), depth + 1);
          } else if (ent.isFile()) {
            const full = path.join(dir, ent.name);
            const rel = path.relative(mappedRoot, full);
            if (!rel || rel.startsWith("..")) continue;
            const targetAbs = path.join(targetRoot, rel);
            if (fs.existsSync(targetAbs)) continue;
            try {
              const st = fs.statSync(full);
              if (st.size > 5 * 1024 * 1024) continue;
              const content = fs.readFileSync(full, "utf8");
              events.push({
                source: "git-worktree",
                session: null,
                timestamp: st.mtimeMs,
                file: null,
                line: null,
                cwd: wt,
                path: targetAbs,
                kind: "full",
                subkind: "git",
                content,
                label: "git worktree",
                description: "git worktree copy",
                worktree: wt,
              });
              scannedFiles++;
            } catch {}
          }
        }
      };
      walk(mappedRoot);
    }
  }

  return {
    events,
    status: { name: "Git", scanned: true, detail: scannedFiles ? "ok" : "no recoverable git objects", files: scannedFiles },
    warnings,
    unnamedGitObjects,
    repoRoot,
  };
}
