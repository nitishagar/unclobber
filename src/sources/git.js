import fs from "node:fs";
import path from "node:path";
import { isUtf8 } from "node:buffer";
import { spawnSync } from "node:child_process";
import { isInside } from "../util.js";

export const MAX_CONTENT_BYTES = 256 * 1024 * 1024;
const MAX_WORKTREE_CONTENT_BYTES = 64 * 1024 * 1024;
const BLOB_CACHE_BYTES = 64 * 1024 * 1024;

function git(cwd, args, { maxBuffer = MAX_CONTENT_BYTES + 1024 * 1024, timeout = 30_000, encoding = "utf8" } = {}) {
  return spawnSync("git", ["-C", cwd, "-c", "core.fsmonitor=false", "-c", "log.showSignature=false", ...args], {
    encoding,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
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

export function scanGit({ targetRoot, realRoot, knownPaths = new Set(), home = process.env.HOME || "" } = {}) {
  const events = [];
  const warnings = [];
  const roots = [...new Set([targetRoot, realRoot].filter(Boolean))];
  const probe = git(targetRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (probe.status !== 0 || String(probe.stdout).trim() !== "true") {
    const bare = git(targetRoot, ["rev-parse", "--is-bare-repository"]);
    const isBare = bare.status === 0 && String(bare.stdout).trim() === "true";
    return {
      events,
      status: { name: "Git", scanned: false, detail: isBare ? "bare repository (no working tree)" : "not a git repository", files: 0 },
      warnings: [],
      unnamedGitObjects: [],
    };
  }
  const topRes = git(targetRoot, ["rev-parse", "--show-toplevel"]);
  const repoRoot = path.resolve(String(topRes.stdout || "").trim() || targetRoot);
  const blobCache = new Map();
  let blobCacheBytes = 0;
  let unreadableBlobs = 0;
  const readBlob = (sha) => {
    if (blobCache.has(sha)) return blobCache.get(sha);
    const r = git(repoRoot, ["cat-file", "blob", sha], { encoding: "buffer" });
    let value = null;
    if (r.status === 0 && Buffer.isBuffer(r.stdout)) {
      const buf = r.stdout;
      value = isUtf8(buf) ? buf.toString("utf8") : buf;
      if (blobCacheBytes + buf.length <= BLOB_CACHE_BYTES) {
        blobCache.set(sha, value);
        blobCacheBytes += buf.length;
        return value;
      }
      return value;
    }
    unreadableBlobs++;
    blobCache.set(sha, null);
    return null;
  };
  const relToTarget = (repoRel) => {
    const abs = path.join(repoRoot, repoRel.split("/").join(path.sep));
    if (!roots.some((r) => isInside(r, abs))) return null;
    // map repo-relative path to target-relative absolute under the queried root
    const root = roots.find((r) => isInside(r, abs));
    return { abs, root };
  };
  // Plumbing only: read the commit object instead of a pretty format, so no signature
  // display, pager or format config can run anything.
  const commitTimeCache = new Map();
  const commitTime = (rev) => {
    if (commitTimeCache.has(rev)) return commitTimeCache.get(rev);
    const r = git(repoRoot, ["cat-file", "commit", rev]);
    let t = null;
    if (r.status === 0) {
      const m = /^committer .*? (\d+) [+-]\d{4}$/m.exec(String(r.stdout));
      if (m) t = Number(m[1]) * 1000;
    }
    commitTimeCache.set(rev, t);
    return t;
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
  let skippedWorktreeFiles = 0;

  // HEAD and index.
  let headTimestamp = null;
  const headCheck = git(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  if (headCheck.status === 0) {
    headTimestamp = commitTime("HEAD");
    addTreeEvents("HEAD", { source: "git-head", label: "git HEAD", timestamp: headTimestamp, ref: "HEAD", includeExistingKnown: true });
  }
  const indexRes = git(repoRoot, ["ls-files", "--stage", "-z"]);
  if (indexRes.status === 0) {
    for (const ent of parseLsFilesStageZ(indexRes.stdout)) {
      if (ent.stage !== "0") continue;
      if (ent.mode === "160000") continue;
      const mapped = relToTarget(ent.rel);
      if (!mapped) continue;
      const exists = fs.existsSync(mapped.abs);
      if (exists && !knownPaths.has(mapped.abs)) continue;
      const content = readBlob(ent.sha);
      if (content == null) continue;
      events.push({
        source: "git-index",
        session: null,
        timestamp: headTimestamp,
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
    for (const sha of shas) {
      const source = commitSet.get(sha);
      const label = source === "git-stash" ? "git stash" : "git reflog";
      const ts = commitTime(sha);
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
          if (source !== "git-stash" && !knownPaths.has(mapped.abs)) continue;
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

  // A path dropped by a `reset:` reflog entry whose pre-reset commit is unreachable: this is
  // the only reflog history we report by name (an intentional deletion is not a reset).
  const resetLog = git(repoRoot, ["reflog", "show", "--all", "--date=unix", "--format=%H%x00%gD%x00%gs"]);
  if (resetLog.status === 0) {
    const groups = new Map();
    for (const line of String(resetLog.stdout).split("\n")) {
      if (!line) continue;
      const [sha, selector, subject] = line.split("\0");
      const m = /^(.*)@\{(\d+)\}$/.exec(selector || "");
      if (!m || !sha) continue;
      const ref = m[1];
      const time = Number(m[2]) * 1000;
      if (!groups.has(ref)) groups.set(ref, []);
      groups.get(ref).push({ sha, time, subject: subject || "" });
    }
    const handledResets = new Set();
    for (const entries of groups.values()) {
      for (let i = 0; i < entries.length; i++) {
        const cur = entries[i];
        if (!/^reset:/.test(cur.subject)) continue;
        const prev = entries[i + 1];
        if (!prev || prev.sha === cur.sha) continue;
        const key = `${prev.sha}|${cur.sha}|${cur.time}`;
        if (handledResets.has(key)) continue;
        handledResets.add(key);
        const reachable = git(repoRoot, ["for-each-ref", "--contains", prev.sha, "--format=%(refname)"]);
        if (reachable.status !== 0 || String(reachable.stdout).trim()) continue;
        const oldTree = git(repoRoot, ["ls-tree", "-r", "-z", prev.sha]);
        if (oldTree.status !== 0) continue;
        const newTree = git(repoRoot, ["ls-tree", "-r", "-z", cur.sha]);
        const newPaths = new Set(newTree.status === 0 ? parseLsTreeZ(newTree.stdout).map((e) => e.rel) : []);
        for (const ent of parseLsTreeZ(oldTree.stdout)) {
          if (newPaths.has(ent.rel)) continue;
          const mapped = relToTarget(ent.rel);
          if (!mapped || fs.existsSync(mapped.abs)) continue;
          const content = readBlob(ent.sha);
          if (content == null) continue;
          const command = `git reset: ${cur.subject.replace(/^reset:\s*/, "")}`;
          const prevTime = commitTime(prev.sha);
          events.push({
            source: "git-reflog",
            session: null,
            timestamp: prevTime ?? cur.time,
            file: null,
            line: null,
            cwd: repoRoot,
            path: mapped.abs,
            kind: "full",
            subkind: "git",
            content,
            label: "git reflog reset",
            description: "git reflog reset",
            gitRef: cur.sha,
            gitObject: ent.sha,
          });
          events.push({
            source: "git-reflog",
            session: null,
            timestamp: cur.time,
            file: null,
            line: null,
            cwd: repoRoot,
            path: mapped.abs,
            kind: "delete",
            description: "git reset",
            command,
          });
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
    const ts = type === "commit" ? commitTime(sha) : null;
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
        timestamp: type === "commit" && Number.isFinite(ts) && ts > 0 ? ts : null,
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
    if (type === "blob" && !mappedUnreachableBlobs.has(sha)) {
      unnamedGitObjects.push({ sha, type });
    }
  }

  // Sibling worktrees: read copies for paths missing in the target.
  const wtRes = git(targetRoot, ["worktree", "list", "--porcelain"]);
  if (wtRes.status === 0) {
    const wtPaths = [];
    for (const block of String(wtRes.stdout).split(/\n\s*\n/)) {
      const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
      if (!lines.length || lines.includes("bare")) continue;
      const head = lines.find((l) => l.startsWith("worktree "));
      if (head) wtPaths.push(head.slice("worktree ".length).trim());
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
              if (st.size > MAX_WORKTREE_CONTENT_BYTES) {
                skippedWorktreeFiles++;
                continue;
              }
              const buf = fs.readFileSync(full);
              const content = isUtf8(buf) ? buf.toString("utf8") : buf;
              events.push({
                source: "git-worktree",
                session: null,
                timestamp: null,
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

  if (unreadableBlobs) {
    warnings.push(`Git (${unreadableBlobs} blob${unreadableBlobs === 1 ? "" : "s"} could not be read: too large, missing, or filtered)`);
  }
  if (skippedWorktreeFiles) {
    warnings.push(`Git worktree (${skippedWorktreeFiles} file${skippedWorktreeFiles === 1 ? "" : "s"} over the size limit not copied)`);
  }

  return {
    events,
    status: { name: "Git", scanned: true, detail: scannedFiles ? "ok" : "no recoverable git objects", files: scannedFiles },
    warnings,
    unnamedGitObjects,
    repoRoot,
  };
}
