import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isUtf8 } from "node:buffer";

export function sha256(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export function toPosix(p) {
  return p.split(path.sep).join("/");
}

export function fromPosix(p) {
  return p.split("/").join(path.sep);
}

export function isInside(root, abs) {
  const rel = path.relative(path.resolve(root), path.resolve(abs));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function relPath(root, abs) {
  return toPosix(path.relative(path.resolve(root), path.resolve(abs)));
}

export function escapeControl(str) {
  const s = String(str ?? "");
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp === 0x0a) out += "\\n";
    else if (cp === 0x0d) out += "\\r";
    else if (cp === 0x09) out += "\\t";
    else if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) out += `\\x${cp.toString(16).padStart(2, "0")}`;
    else if (cp === 0x2028 || cp === 0x2029) out += `\\u${cp.toString(16)}`;
    else out += ch;
  }
  return out;
}

export function redactSecrets(input) {
  let s = String(input ?? "");
  s = s.replace(/\b(?:github_pat_[A-Za-z0-9_]{20,})\b/g, "[redacted]");
  s = s.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, "[redacted]");
  s = s.replace(/\bglpat-[A-Za-z0-9_-]{16,}\b/g, "[redacted]");
  s = s.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, "[redacted]");
  s = s.replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[redacted]");
  s = s.replace(/(\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/:@]+:)([^@\s]+)@/g, "$1[redacted]@");
  s = s.replace(
    /(\b[A-Za-z0-9_]*(?:_KEY|SECRET|PASSWORD|PASSWD|TOKEN|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL)[A-Za-z0-9_]*\s*[=:]\s*)(["']?)([^\s"'`;|&]{6,})\2/gi,
    (match, prefix, quote, value) => {
      const name = prefix.replace(/\s*[=:]\s*$/, "");
      if (/(?:FILE|PATH|DIR|DIRECTORY)$/i.test(name)) return match;
      if (/^(?:\/|~|\.\/)/.test(value)) return match;
      return `${prefix}${quote}[redacted]${quote}`;
    },
  );
  s = s.replace(/(\bcurl\b[^\n;|&]*?\s-u\s+[^\s:]+:)(\S+)/gi, "$1[redacted]");
  s = s.replace(/(\bmysql\b[^\n;|&]*?\s-p)(\S+)/gi, "$1[redacted]");
  s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [redacted]");
  s = s.replace(/((?:api[_-]?key|access[_-]?token|token|secret|password|passwd|authorization)\s*[=:]\s*)(["']?)[^\s"'`;|&]{6,}\2/gi, "$1[redacted]");
  s = s.replace(/([?&](?:token|key|apikey|api_key|access_token|secret|password)=)[^&\s]+/gi, "$1[redacted]");
  s = s.replace(/(--(?:password|token|api-key|secret)\s+)(\S+)/gi, "$1[redacted]");
  return s;
}

export function stripHeredocs(command) {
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

export function displayCommand(cmd, max = 100) {
  let s = escapeControl(redactSecrets(stripHeredocs(cmd || "")));
  if (s.length > max) s = s.slice(0, max - 1) + "…";
  return s;
}

export function shellQuote(s) {
  const str = String(s ?? "");
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(str)) return str;
  return "'" + str.replace(/'/g, "'\\''") + "'";
}

export function parseSince(value, now = Date.now()) {
  if (value == null || value === "") return null;
  const v = String(value).trim();
  const rel = /^(\d+(?:\.\d+)?)(s|m|h|d|w)$/i.exec(v);
  if (rel) {
    const n = Number(rel[1]);
    const mult = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[rel[2].toLowerCase()];
    return now - Math.round(n * mult);
  }
  const t = Date.parse(v);
  if (Number.isFinite(t)) return t;
  throw new Error(`invalid --since value: ${value}`);
}

export function parseTime(value) {
  if (value == null) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return value < 1e12 ? Math.round(value * (value > 1e10 ? 1 : 1)) : Math.round(value);
  }
  if (typeof value === "string") {
    const s = value.trim();
    if (!s) return null;
    if (/^\d+(?:\.\d+)?$/.test(s)) {
      const n = Number(s);
      if (n > 1e11) return Math.round(n);
      if (n > 1e8) return Math.round(n * 1000);
      return Math.round(n * 1000);
    }
    const t = Date.parse(s);
    if (Number.isFinite(t)) return t;
  }
  return null;
}

export function formatLocalTime(ms) {
  if (!Number.isFinite(ms)) return "unknown time";
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function timeAgo(thenMs, refMs = Date.now()) {
  if (!Number.isFinite(thenMs)) return "";
  const diff = Math.max(0, refMs - thenMs);
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} min ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} h ago`;
  return `${Math.floor(diff / 86_400_000)} d ago`;
}

export function readTextFile(file) {
  try {
    const buf = fs.readFileSync(file);
    return isUtf8(buf) ? buf.toString("utf8") : buf;
  } catch {
    return null;
  }
}

export function expandHome(p, home = os.homedir()) {
  if (!p) return p;
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p;
}

export function resolveMaybeRelative(baseDir, p, home = os.homedir()) {
  if (!p || typeof p !== "string") return null;
  const expanded = expandHome(p, home);
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(baseDir || process.cwd(), expanded);
}

export function stripAnsi(s) {
  return String(s ?? "").replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
}

export function normalizeNewlines(s) {
  return String(s ?? "").replace(/\r\n/g, "\n");
}

export function parseJsonLine(line) {
  try {
    const v = JSON.parse(line);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

export function listFiles(dir, predicate = () => true) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listFiles(full, predicate));
    else if (ent.isFile() && predicate(full)) out.push(full);
  }
  return out;
}

export function mkdirPrivate(dir) {
  fs.mkdirSync(dir, { recursive: false, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
}

export function ensurePrivateDir(dir) {
  const missing = [];
  let cur = path.resolve(dir);
  while (!fs.existsSync(cur)) {
    missing.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (missing.length) {
    // Only create under a parent that already exists; refuse following symlinks in the tail.
    for (const d of missing.reverse()) {
      if (fs.existsSync(d)) {
        const st = fs.lstatSync(d);
        if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`refusing non-directory or symlink: ${d}`);
        continue;
      }
      mkdirPrivate(d);
    }
  }
}
