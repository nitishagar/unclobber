import path from "node:path";
import { expandHome, formatLocalTime, isInside } from "./util.js";

function stripHeredocs(command) {
  const lines = String(command || "").split("\n");
  const kept = [];
  let delimiter = null;
  for (const line of lines) {
    if (delimiter !== null) {
      if (line.trim() === delimiter) delimiter = null;
      continue;
    }
    kept.push(line);
    const m = /(?<!<)<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/.exec(line);
    if (m) delimiter = m[1];
  }
  return kept.join("\n");
}

function splitSegments(command) {
  const segments = [];
  let tokens = [];
  let cur = "";
  let quote = null;
  const pushToken = () => {
    if (cur.length) {
      tokens.push(cur);
      cur = "";
    }
  };
  const pushSegment = () => {
    pushToken();
    if (tokens.length) segments.push(tokens);
    tokens = [];
  };
  const s = stripHeredocs(command);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = s[i + 1];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < s.length) {
        cur += next;
        i++;
      } else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      cur += next;
      i++;
      continue;
    }
    if (ch === "\n" || ch === ";") {
      pushSegment();
      continue;
    }
    if (ch === "&" && next === "&") {
      pushSegment();
      i++;
      continue;
    }
    if (ch === "|") {
      pushSegment();
      if (next === "|") i++;
      continue;
    }
    if (ch === ">" || ch === "<") {
      pushToken();
      if (next === ch) {
        tokens.push(ch + ch);
        i++;
      } else {
        tokens.push(ch);
      }
      continue;
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    cur += ch;
  }
  pushSegment();
  return segments;
}

function looksLikeAssignment(tok) {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok);
}

function makeTarget(token, cwd, mode, recursive, home) {
  if (!token) return null;
  let raw = token;
  if (raw === "~" || raw.startsWith("~/")) raw = expandHome(raw, home);
  raw = raw.replace(/^['"]|['"]$/g, "");
  if (!raw || raw === "/dev/null" || raw.startsWith("/dev/fd/") || raw.startsWith("&")) return null;
  const globIdx = raw.search(/[*?[]/);
  if (globIdx >= 0) {
    const pre = raw.slice(0, globIdx);
    if (!pre) return { path: cwd, prefix: true, mode, recursive: true };
    const absPrefix = path.resolve(cwd, pre);
    return { path: absPrefix, prefix: true, mode, recursive: true };
  }
  if (raw.endsWith("/")) raw = raw.slice(0, -1) || "/";
  return { path: path.resolve(cwd, raw), mode, recursive };
}

function addTarget(targets, token, cwd, mode, recursive, home) {
  const t = makeTarget(token, cwd, mode, recursive, home);
  if (t) targets.push(t);
}

function parseGit(tokens, startIdx, cwd, home, relativeCwdForGit) {
  // Returns { subcommand, args, gitCwd, consumedTo }
  let gitCwd = cwd;
  let i = startIdx;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t === "-C" && i + 1 < tokens.length) {
      gitCwd = path.resolve(cwd, expandHome(tokens[i + 1], home));
      i += 2;
      continue;
    }
    if ((t === "--git-dir" || t === "--work-tree") && i + 1 < tokens.length) {
      i += 2;
      continue;
    }
    if (t === "-c" && i + 1 < tokens.length) {
      i += 2;
      continue;
    }
    if (t.startsWith("-")) {
      i++;
      continue;
    }
    return { subcommand: t, args: tokens.slice(i + 1), gitCwd };
  }
  return null;
}

function addOverwriteRedirects(tokens, cwd, targets, home) {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === ">") {
      const target = tokens[i + 1];
      if (target && !target.startsWith("&")) addTarget(targets, target, cwd, "overwrite", false, home);
    }
  }
}

export function parseCauses(event, { home } = {}) {
  const command = String(event.command || "");
  if (!command.trim()) return [];
  const baseCwd = event.cwd || process.cwd();
  const targets = [];
  const causes = [];
  const segments = splitSegments(command);
  let cwd = baseCwd;

  const isSafeCd = (tok) => tok && !tok.startsWith("-") && !tok.includes("$(");

  for (const seg of segments) {
    addOverwriteRedirects(seg, cwd, targets, home);
    let idx = 0;
    while (idx < seg.length && (looksLikeAssignment(seg[idx]) || ["sudo", "command", "builtin", "time", "env"].includes(seg[idx]))) idx++;
    if (idx >= seg.length) continue;
    const cmd = path.basename(seg[idx]);
    const args = seg.slice(idx + 1);
    const nonFlags = args.filter((a) => !a.startsWith("-") && a !== ">" && a !== ">>");

    if (cmd === "cd") {
      const dest = args.find((a) => !a.startsWith("-"));
      if (isSafeCd(dest)) cwd = path.resolve(cwd, expandHome(dest, home));
      continue;
    }
    if (cmd === "rm" || cmd === "rmdir" || cmd === "unlink" || cmd === "shred") {
      for (const a of nonFlags) addTarget(targets, a, cwd, "delete", true, home);
      continue;
    }
    if (cmd === "mv") {
      if (nonFlags.length >= 2) {
        for (const a of nonFlags.slice(0, -1)) addTarget(targets, a, cwd, "delete", true, home);
        addTarget(targets, nonFlags[nonFlags.length - 1], cwd, "overwrite", false, home);
      }
      continue;
    }
    if (cmd === "cp") {
      if (nonFlags.length >= 2) addTarget(targets, nonFlags[nonFlags.length - 1], cwd, "overwrite", false, home);
      continue;
    }
    if (cmd === "truncate") {
      for (const a of nonFlags) addTarget(targets, a, cwd, "overwrite", false, home);
      continue;
    }
    if (cmd === "dd") {
      for (const a of args) {
        const m = /^of=(.+)$/.exec(a);
        if (m) addTarget(targets, m[1], cwd, "overwrite", false, home);
      }
      continue;
    }
    if (cmd === "sed" || cmd === "perl") {
      const inPlace = args.some((a) => a === "-i" || a.startsWith("-i") || a === "--in-place" || a.startsWith("--in-place="));
      if (inPlace && nonFlags.length >= 2) {
        for (const a of nonFlags.slice(1)) addTarget(targets, a, cwd, "overwrite", false, home);
      }
      continue;
    }
    if (cmd === "find") {
      const bases = [];
      for (const a of args) {
        if (a.startsWith("-") || a === "!" || a === "(") break;
        bases.push(a);
      }
      const deletes = args.includes("-delete") || args.some((a) => /(?:^|\/)(rm|unlink)$/.test(a));
      if (deletes) {
        if (!bases.length) addTarget(targets, ".", cwd, "delete", true, home);
        for (const b of bases) addTarget(targets, b, cwd, "delete", true, home);
      }
      continue;
    }
    if (cmd === "git") {
      const g = parseGit(seg, idx + 1, cwd, home);
      if (!g) continue;
      const { subcommand, args: gargs, gitCwd } = g;
      if (subcommand === "clean") {
        const force = gargs.some((a) => /^-[A-Za-z]*f/.test(a) || a === "--force");
        if (force) {
          const paths = gargs.filter((a) => !a.startsWith("-"));
          if (paths.length) for (const p of paths) addTarget(targets, p, gitCwd, "delete", true, home);
          else addTarget(targets, ".", gitCwd, "delete", true, home);
        }
      } else if (subcommand === "checkout" || subcommand === "restore") {
        const dashDash = gargs.indexOf("--");
        const paths = dashDash >= 0 ? gargs.slice(dashDash + 1) : gargs.filter((a) => !a.startsWith("-") && (a === "." || a.includes("/") || a.includes(".")));
        if (subcommand === "checkout" && gargs.some((a) => a === "-b" || a === "-B" || a === "--orphan")) continue;
        if (paths.length) for (const p of paths) addTarget(targets, p, gitCwd, "both", true, home);
        else addTarget(targets, ".", gitCwd, "both", true, home);
      } else if (subcommand === "reset") {
        if (gargs.includes("--hard")) {
          const dashDash = gargs.indexOf("--");
          const paths = dashDash >= 0 ? gargs.slice(dashDash + 1) : [];
          if (paths.length) for (const p of paths) addTarget(targets, p, gitCwd, "both", true, home);
          else addTarget(targets, ".", gitCwd, "both", true, home);
        }
      } else if (subcommand === "rm") {
        for (const p of gargs.filter((a) => !a.startsWith("-") && a !== "--")) addTarget(targets, p, gitCwd, "delete", true, home);
      } else if (subcommand === "stash" && (gargs.length === 0 || ["push", "save", "u"].includes(gargs[0]) || !gargs[0].startsWith("-") && ["push","save"].includes(gargs[0]))) {
        addTarget(targets, ".", gitCwd, "both", true, home);
      }
      continue;
    }
    if (cmd === "sh" || cmd === "bash" || cmd === "zsh" || cmd === "node" || cmd === "python" || cmd === "python3" || cmd === "ruby" || cmd === "perl") {
      // Scripts can hide destructive operations; expose them as a possible cause rather than guessing content.
      continue;
    }
  }

  // Inline script calls such as node -e / python -c with unlink/rmtree patterns.
  if (/\b(?:shutil\.rmtree|fs\.rmSync|fs\.unlinkSync|os\.remove|os\.unlink|unlinkSync|rimraf|removeSync)\b/.test(command)) {
    addTarget(targets, ".", baseCwd, "both", true, home);
  }

  if (!targets.length) return [];

  // Find hooks for event time/session/evidence.
  const meta = {
    source: event.source,
    session: event.session ?? null,
    timestamp: event.timestamp ?? null,
    file: event.file ?? null,
    line: event.line ?? null,
    cwd: baseCwd,
    command,
    commandDisplay: event.commandDisplay || command,
  };
  return [{ ...meta, type: "bash", targets: dedupeTargets(targets) }];
}

function dedupeTargets(targets) {
  const seen = new Set();
  const out = [];
  for (const t of targets) {
    const key = `${t.path}|${t.mode}|${t.recursive ? 1 : 0}|${t.prefix ? 1 : 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

export function causeMatchesTarget(cause, absPath, { modes = ["delete", "overwrite", "both"], recursive = true } = {}) {
  for (const t of cause.targets || []) {
    if (!modes.includes(t.mode)) continue;
    if (cause.type === "write") {
      if (path.resolve(t.path) === path.resolve(absPath)) return true;
      continue;
    }
    if (t.prefix) {
      if (path.resolve(absPath).startsWith(t.path)) return true;
    } else if (path.resolve(absPath) === path.resolve(t.path)) {
      return true;
    } else if ((recursive || t.recursive) && t.recursive !== false) {
      const rel = path.relative(t.path, absPath);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return true;
    }
  }
  return false;
}

export function describeCause(cause) {
  if (!cause) return "";
  if (cause.type === "write") return `${cause.sourceLabel || "agent"} Write ${cause.pathRelative || cause.path}`;
  return cause.commandDisplay ? cause.commandDisplay : cause.command;
}

export function causeSummary(cause) {
  if (!cause) return null;
  return {
    type: cause.type,
    command: cause.type === "write" ? `write ${cause.pathRelative || cause.path}` : cause.commandDisplay || cause.command,
    source: cause.source || null,
    sourceLabel: cause.sourceLabel || null,
    session: cause.session || null,
    timestamp: cause.timestamp ?? null,
    time: cause.timestamp ? formatLocalTime(cause.timestamp) : null,
    file: cause.file || null,
    line: cause.line ?? null,
  };
}

export { splitSegments };
