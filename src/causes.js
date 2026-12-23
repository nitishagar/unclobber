import fs from "node:fs";
import path from "node:path";
import { formatLocalTime, isInside, stripHeredocs } from "./util.js";

const QUOTE_MARK = "\u0000";

function splitSegments(command) {
  const segments = [];
  let tokens = [];
  let cur = "";
  let quote = null;
  let quoted = false;
  const pushToken = () => {
    if (cur.length) {
      tokens.push(quoted ? cur + QUOTE_MARK : cur);
      cur = "";
      quoted = false;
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
      if (ch === quote) {
        if (quote === "'") cur += "'";
        else cur += "\u0003";
        quote = null;
        quoted = true;
      } else if (quote === "'") {
        cur += ch;
      } else if (ch === "\\" && i + 1 < s.length) {
        cur += "\u0004" + next;
        i++;
      } else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      quoted = true;
      cur += ch === "'" ? "'" : "\u0002";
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

function plain(tok) {
  return String(tok ?? "").replace(/[\u0000-\u0004]/g, "").replace(/^'+|'+$/g, "");
}

// Expand only what is certain: ~, $HOME/${HOME} and literal assignments recorded
// earlier in the event. Single-quoted spans stay literal; anything unresolved is null.
function expandToken(token, vars, home) {
  const s = String(token ?? "");
  let out = "";
  const literal = [];
  const append = (text, isLiteral) => {
    for (const ch of String(text)) {
      out += ch;
      literal.push(isLiteral);
    }
  };
  let i = 0;
  let inDouble = false;
  while (i < s.length) {
    const ch = s[i];
    if (ch === QUOTE_MARK) {
      i++;
      continue;
    }
    if (ch === "\u0002") {
      inDouble = true;
      i++;
      continue;
    }
    if (ch === "\u0003") {
      inDouble = false;
      i++;
      continue;
    }
    if (ch === "\u0004" && i + 1 < s.length) {
      append(s[i + 1], true);
      i += 2;
      continue;
    }
    if (ch === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) return null;
      append(s.slice(i + 1, end), true);
      i = end + 1;
      continue;
    }
    if (ch === "~" && out === "" && !inDouble) {
      if (i + 1 === s.length || s[i + 1] === "/") {
        append(home, true);
        i++;
        continue;
      }
      return null;
    }
    if (ch === "`" || (ch === "$" && s[i + 1] === "(") || (ch === "<" && s[i + 1] === "(")) return null;
    if (ch === "$") {
      const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}|^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(s.slice(i));
      if (!m) return null;
      const name = m[1] || m[2];
      if (vars && vars.has(name) && vars.get(name) != null) append(vars.get(name), true);
      else if (name === "HOME") append(home, true);
      else return null;
      i += m[0].length;
      continue;
    }
    append(ch, inDouble);
    i++;
  }
  if (!out || inDouble) return null;
  for (let k = 0; k < out.length; k++) {
    if (!literal[k] && /[$\u0000`()<>\n]/.test(out[k])) return null;
  }
  return out;
}

function applyAssignment(tok, env) {
  const s = String(tok);
  const eq = s.indexOf("=");
  if (eq <= 0) return;
  const name = s.slice(0, eq).replace(/[^A-Za-z0-9_]/g, "");
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return;
  env.vars.set(name, expandToken(s.slice(eq + 1), env.vars, env.home));
}

function makeTarget(token, cwd, mode, recursive, env) {
  if (!token) return null;
  const raw = expandToken(token, env.vars, env.home);
  if (raw == null) return null;
  if (raw === "/dev/null" || raw.startsWith("/dev/fd/") || raw.startsWith("&")) return null;
  if (raw.startsWith("|") || raw.startsWith(";")) return null;
  if (cwd == null && !path.isAbsolute(raw)) return null;
  const globIdx = raw.search(/[*?[]/);
  if (globIdx >= 0) {
    const pre = raw.slice(0, globIdx);
    if (!pre) return cwd == null ? null : { path: cwd, prefix: true, mode, recursive: true };
    const absPrefix = path.isAbsolute(pre) ? path.resolve(pre) : cwd == null ? null : path.resolve(cwd, pre);
    if (absPrefix == null) return null;
    return { path: absPrefix, prefix: true, mode, recursive: true };
  }
  let rawPath = raw;
  if (rawPath.endsWith("/")) rawPath = rawPath.slice(0, -1) || "/";
  const abs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cwd, rawPath);
  return { path: abs, mode, recursive };
}

function addTarget(targets, token, cwd, mode, recursive, env) {
  const t = makeTarget(token, cwd, mode, recursive, env);
  if (t) targets.push(t);
  return t;
}

function resolveMvDest(srcAbs, destAbs, destTok, srcCount) {
  let isDir = false;
  try {
    if (fs.existsSync(destAbs)) isDir = fs.statSync(destAbs).isDirectory();
  } catch {}
  if (!isDir && (String(destTok || "").endsWith("/") || srcCount > 1)) isDir = true;
  return isDir ? path.join(destAbs, path.basename(srcAbs)) : destAbs;
}

function parseGit(tokens, startIdx, cwd, env) {
  // Returns { subcommand, args, gitCwd, consumedTo }
  let gitCwd = cwd;
  let i = startIdx;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t === "-C" && i + 1 < tokens.length) {
      const dest = expandToken(tokens[i + 1], env.vars, env.home);
      if (dest == null) gitCwd = null;
      else if (path.isAbsolute(dest)) gitCwd = path.resolve(dest);
      else gitCwd = gitCwd == null ? null : path.resolve(gitCwd, dest);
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

function addOverwriteRedirects(tokens, cwd, targets, env) {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === ">" || tokens[i] === ">>") {
      const target = tokens[i + 1];
      if (target && !target.startsWith("&")) addTarget(targets, target, cwd, tokens[i] === ">" ? "overwrite" : "append", false, env);
    }
  }
}

export function parseCauses(event, { home } = {}) {
  const command = String(event.command || "");
  if (!command.trim()) return [];
  const baseCwd = event.cwd || process.cwd();
  const env = { home, vars: new Map() };
  const targets = [];
  const causes = [];
  const segments = splitSegments(command);
  let cwd = baseCwd;
  let oldCwd = null;
  const cwdStack = [];
  const varsStack = [];
  const dirStack = [];
  let pendingPop = false;

  for (const seg0 of segments) {
    if (pendingPop) {
      if (cwdStack.length) cwd = cwdStack.pop();
      if (varsStack.length) env.vars = varsStack.pop();
      pendingPop = false;
    }
    let seg = seg0;
    if (seg.length && /^\(+/.test(seg[0])) {
      cwdStack.push(cwd);
      varsStack.push(new Map(env.vars));
      seg = seg.slice();
      seg[0] = seg[0].replace(/^\(+/, "");
      if (!seg[0]) seg.shift();
    }
    if (seg.length && /\)+$/.test(seg[seg.length - 1]) && (cwdStack.length || dirStack.length)) {
      pendingPop = true;
      seg = seg.slice();
      seg[seg.length - 1] = seg[seg.length - 1].replace(/\)+$/, "");
      if (!seg[seg.length - 1]) seg.pop();
    }
    if (!seg.length) continue;
    addOverwriteRedirects(seg, cwd, targets, env);
    let idx = 0;
    const keywords = ["sudo", "command", "builtin", "time", "env", "export", "local", "declare", "typeset"];
    while (idx < seg.length && (looksLikeAssignment(seg[idx]) || keywords.includes(plain(seg[idx])))) {
      if (looksLikeAssignment(seg[idx])) applyAssignment(seg[idx], env);
      idx++;
    }
    if (idx < seg.length) {
    const cmd = path.basename(plain(seg[idx]));
    const args = seg.slice(idx + 1);
    const nonFlags = args.filter((a) => !plain(a).startsWith("-") && a !== ">" && a !== ">>");

    if (cmd === "cd" || cmd === "pushd") {
      const dash = args.some((a) => plain(a) === "-");
      const destTok = args.find((a) => !plain(a).startsWith("-"));
      if (cmd === "pushd") dirStack.push(cwd);
      if (dash) {
        const prev = oldCwd;
        oldCwd = cwd;
        cwd = prev;
        continue;
      }
      if (destTok == null) {
        if (cmd === "cd") {
          oldCwd = cwd;
          cwd = env.home;
        }
        continue;
      }
      const dest = expandToken(destTok, env.vars, env.home);
      const prev = cwd;
      if (dest == null) cwd = null;
      else if (path.isAbsolute(dest)) cwd = path.resolve(dest);
      else if (cwd != null) cwd = path.resolve(cwd, dest);
      oldCwd = prev;
      continue;
    }
    if (cmd === "popd") {
      cwd = dirStack.length ? dirStack.pop() : null;
      continue;
    }
    if (cmd === "rm" || cmd === "rmdir" || cmd === "unlink" || cmd === "shred") {
      for (const a of nonFlags) addTarget(targets, a, cwd, "delete", true, env);
      continue;
    }
    if (cmd === "mv") {
      if (nonFlags.length >= 2) {
        const destTok = nonFlags[nonFlags.length - 1];
        const destT = makeTarget(destTok, cwd, "overwrite", false, env);
        for (const a of nonFlags.slice(0, -1)) {
          const t = addTarget(targets, a, cwd, "delete", true, env);
          if (t && destT && !t.prefix && !destT.prefix) t.movedTo = resolveMvDest(t.path, destT.path, destTok, nonFlags.length - 1);
        }
        if (destT) targets.push(destT);
      }
      continue;
    }
    if (cmd === "tee") {
      const append = args.includes("-a") || args.includes("--append");
      for (const a of nonFlags) addTarget(targets, a, cwd, append ? "append" : "overwrite", false, env);
      continue;
    }
    if (cmd === "cp") {
      if (nonFlags.length >= 2) addTarget(targets, nonFlags[nonFlags.length - 1], cwd, "overwrite", false, env);
      continue;
    }
    if (cmd === "truncate") {
      for (const a of nonFlags) addTarget(targets, a, cwd, "overwrite", false, env);
      continue;
    }
    if (cmd === "dd") {
      for (const a of args) {
        const m = /^of=(.+)$/.exec(a);
        if (m) addTarget(targets, m[1], cwd, "overwrite", false, env);
      }
      continue;
    }
    if (cmd === "sed" || cmd === "perl") {
      // -i may be clustered (-pi, -Ei, -ni) or have a suffix (-i.bak); it is an in-place EDIT,
      // not an overwrite of the whole file.
      const inPlace = args.some((a) => /^-[A-Za-z]*i/.test(a) || a === "--in-place" || a.startsWith("--in-place="));
      if (inPlace) {
        const files = [];
        let sawScriptFlag = false;
        for (let k = 0; k < args.length; k++) {
          const a = args[k];
          if (a === "-e" || a === "-f") {
            sawScriptFlag = true;
            k++;
            continue;
          }
          if (a.startsWith("--expression=") || a.startsWith("--file=")) {
            sawScriptFlag = true;
            continue;
          }
          if (plain(a).startsWith("-")) continue;
          files.push(a);
        }
        if (!sawScriptFlag && files.length) files.shift(); // the first non-flag is the script
        for (const a of files) addTarget(targets, a, cwd, "edit", false, env);
      }
      continue;
    }
    if (cmd === "find") {
      const bases = [];
      for (const a of args) {
        if (a.startsWith("-") || a === "!" || a === "(") break;
        bases.push(a);
      }
      const match = { names: [], inames: [], paths: [] };
      for (let k = 0; k < args.length; k++) {
        if (args[k] === "-name" && args[k + 1]) match.names.push(plain(args[k + 1]));
        else if (args[k] === "-iname" && args[k + 1]) match.inames.push(plain(args[k + 1]));
        else if (args[k] === "-path" && args[k + 1]) match.paths.push(plain(args[k + 1]));
      }
      const hasMatch = match.names.length || match.inames.length || match.paths.length;
      const addFind = (b) => {
        const t = addTarget(targets, b, cwd, "delete", true, env);
        if (t && hasMatch) t.match = match;
      };
      const deletes = args.includes("-delete") || args.some((a) => /(?:^|\/)(rm|unlink)$/.test(a));
      if (deletes) {
        if (!bases.length) addFind(".");
        for (const b of bases) addFind(b);
      }
      continue;
    }
    if (cmd === "xargs") {
      const depth = event._xargsDepth || 0;
      if (depth < 3) {
        const start = args.findIndex((a) => !a.startsWith("-") && !/^\d+$/.test(a) && a !== "{}");
        if (start >= 0) {
          const subCommand = args.slice(start).filter((a) => a !== "{}").join(" ");
          const subCauses = parseCauses({ ...event, command: subCommand, _xargsDepth: depth + 1 }, { home });
          if (subCauses.length) for (const c of subCauses) targets.push(...c.targets);
          else if (/^\s*(?:sudo\s+)?rm\b/.test(subCommand)) addTarget(targets, ".", cwd, "delete", true, env);
        }
      }
      continue;
    }
    if (cmd === "git") {
      const g = parseGit(seg, idx + 1, cwd, env);
      if (!g) continue;
      const { subcommand, args: gargs, gitCwd } = g;
      const addGitChange = (p) => {
        const t = addTarget(targets, p, gitCwd, "both", true, env);
        if (t) t.explicitChange = true;
      };
      if (subcommand === "clean") {
        const force = gargs.some((a) => /^-[A-Za-z]*f/.test(a) || a === "--force");
        if (force) {
          const paths = gargs.filter((a) => !a.startsWith("-"));
          if (paths.length) for (const p of paths) addTarget(targets, p, gitCwd, "delete", true, env);
          else addTarget(targets, ".", gitCwd, "delete", true, env);
        }
      } else if (subcommand === "checkout" || subcommand === "restore") {
        if (subcommand === "checkout" && gargs.some((a) => a === "-b" || a === "-B" || a === "--orphan")) continue;
        const dashDash = gargs.indexOf("--");
        let paths = dashDash >= 0 ? gargs.slice(dashDash + 1) : [];
        if (!paths.length && subcommand === "restore") {
          for (let k = 0; k < gargs.length; k++) {
            const a = gargs[k];
            if (a === "--source" || a === "-s") {
              k++;
              continue;
            }
            if (a.startsWith("-")) continue;
            paths.push(a);
          }
        } else if (!paths.length && subcommand === "checkout") {
          paths = gargs.filter((a) => !a.startsWith("-") && (a === "." || a.includes("/") || a.includes(".")));
        }
        if (paths.length) for (const p of paths) addGitChange(p);
        else addTarget(targets, ".", gitCwd, "both", true, env);
      } else if (subcommand === "reset") {
        if (gargs.includes("--hard")) {
          const dashDash = gargs.indexOf("--");
          const paths = dashDash >= 0 ? gargs.slice(dashDash + 1) : [];
          if (paths.length) for (const p of paths) addGitChange(p);
          else addTarget(targets, ".", gitCwd, "both", true, env);
        }
      } else if (subcommand === "rm") {
        for (const p of gargs.filter((a) => !a.startsWith("-") && a !== "--")) addTarget(targets, p, gitCwd, "delete", true, env);
      } else if (subcommand === "stash") {
        const action = gargs[0] || "";
        if (["pop", "apply", "branch", "list", "show", "drop", "clear"].includes(action)) continue;
        const dashDash = gargs.indexOf("--");
        let paths = dashDash >= 0 ? gargs.slice(dashDash + 1) : [];
        if (!paths.length) {
          const ai = gargs.indexOf("push");
          if (ai >= 0) {
            for (let k = ai + 1; k < gargs.length; k++) {
              const a = gargs[k];
              if (a === "-m" || a === "--message") {
                k++;
                continue;
              }
              if (a.startsWith("-")) continue;
              paths.push(a);
            }
          }
        }
        if (paths.length) for (const p of paths) addGitChange(p);
        else addTarget(targets, ".", gitCwd, "both", true, env);
      } else if (subcommand === "apply") {
        const dry = gargs.some((a) => /^--(?:check|stat|numstat|summary)\b/.test(a));
        const includes = gargs.filter((a) => a.startsWith("--include=")).map((a) => a.slice("--include=".length));
        if (!dry) for (const p of includes) addGitChange(p);
      }
      continue;
    }
    if (cmd === "sh" || cmd === "bash" || cmd === "zsh" || cmd === "node" || cmd === "python" || cmd === "python3" || cmd === "ruby" || cmd === "perl") {
      // Script text is data: never parsed as a shell command.
      continue;
    }
    }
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
    failed: event.failed === true,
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

export function parseShellEffects(command, cwd, { home } = {}) {
  const causes = parseCauses({ command, cwd, source: "shell" }, { home });
  const changed = [];
  const renames = [];
  for (const c of causes) {
    for (const t of c.targets) {
      if (t.mode === "overwrite" || t.mode === "append" || t.mode === "edit" || (t.mode === "both" && t.explicitChange)) {
        changed.push({ path: t.path, description: t.mode === "append" ? "appended by shell command" : "changed by shell command" });
      }
      if (t.movedTo) renames.push({ fromPath: t.path, path: t.movedTo, description: "renamed by shell command" });
    }
  }
  const dedupe = (arr) => {
    const seen = new Set();
    return arr.filter((x) => {
      const key = `${x.path}|${x.fromPath || ""}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  return { changed: dedupe(changed), renames: dedupe(renames) };
}

function globToRegExp(pattern) {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") re += ".*";
    else if (ch === "?") re += ".";
    else if (ch === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end > i) {
        let cls = pattern.slice(i + 1, end);
        if (cls.startsWith("!")) cls = "^" + cls.slice(1);
        re += "[" + cls.replace(/\\/g, "\\\\") + "]";
        i = end;
      } else re += "\\[";
    } else re += /[.+^${}()|\\]/.test(ch) ? "\\" + ch : ch;
  }
  try {
    return new RegExp(re + "$");
  } catch {
    return null;
  }
}

function globMatch(pattern, value) {
  const re = globToRegExp(pattern);
  return re ? re.test(value) : false;
}

function matchesFind(match, base, abs) {
  const rel = path.relative(base, abs).split(path.sep).join("/");
  const baseName = path.basename(abs);
  if (match.names?.length && !match.names.every((p) => globMatch(p, baseName))) return false;
  if (match.inames?.length && !match.inames.every((p) => globMatch(p.toLowerCase(), baseName.toLowerCase()))) return false;
  if (match.paths?.length && !match.paths.every((p) => globMatch(p, rel) || globMatch(p, abs))) return false;
  return true;
}

export function causeMatchesTarget(cause, absPath, { modes = ["delete", "overwrite", "both"], recursive = true } = {}) {
  const abs = path.resolve(absPath);
  for (const t of cause.targets || []) {
    if (!modes.includes(t.mode)) continue;
    if (cause.type === "write") {
      if (path.resolve(t.path) === abs) return true;
      continue;
    }
    const target = path.resolve(t.path);
    let matched = false;
    if (t.prefix) matched = abs === target || abs.startsWith(target + path.sep);
    else if (abs === target) matched = true;
    else if (t.recursive !== false && (recursive || t.recursive)) {
      const rel = path.relative(target, abs);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) matched = true;
    }
    if (!matched) continue;
    if (t.match && !matchesFind(t.match, target, abs)) continue;
    return true;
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
