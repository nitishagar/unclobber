import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function parseZshExtended(line) {
  const m = /^: (\d+):(\d+);(.*)$/.exec(line);
  if (!m) return null;
  return { timestamp: Number(m[1]) * 1000, command: m[3] };
}

export function scanShellHistory({ targetRoot, home = os.homedir() } = {}) {
  const histFile = process.env.HISTFILE;
  const candidates = [...new Set([histFile, path.join(home, ".bash_history"), path.join(home, ".zsh_history")].filter(Boolean))];
  const events = [];
  const warnings = [];
  let found = false;
  const targetName = path.basename(targetRoot);
  for (const file of candidates) {
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    found = true;
    const lines = raw.split("\n");
    for (let i = 0; i < lines.length; i++) {
      let line = lines[i];
      if (!line.trim()) continue;
      let timestamp = null;
      const z = parseZshExtended(line);
      if (z) {
        timestamp = z.timestamp;
        line = z.command;
      } else if (/^#\d{9,}$/.test(line)) {
        // bash HISTTIMEFORMAT timestamp marker on the following line
        const next = lines[i + 1];
        if (next) {
          timestamp = Number(line.slice(1)) * 1000;
          i++;
          line = next;
        } else continue;
      }
      if (!/\b(rm|mv|unlink|truncate|shred|find|git)\b/.test(line) && !/>/.test(line)) continue;
      // Only keep commands that reference this project by name/path or look like rm -rf dots; avoid
      // attributing unrelated shell history from other directories as the cause.
      const mentions = line.includes(targetRoot) || line.includes(targetName) || /\brm\s+-[a-zA-Z]*r[a-zA-Z]*\s+\./.test(line);
      if (!mentions) continue;
      events.push({
        source: "shell-history",
        session: null,
        timestamp,
        file,
        line: i + 1,
        cwd: targetRoot,
        path: null,
        kind: "bash",
        command: line,
        description: "Shell history",
      });
    }
  }
  if (!found) {
    return {
      events,
      status: { name: "Shell history", scanned: false, detail: "no history file", files: 0 },
      warnings: ["Shell history (no history file)"],
    };
  }
  return {
    events,
    status: { name: "Shell history", scanned: true, detail: events.length ? "ok" : "no matching entries", files: events.length },
    warnings,
  };
}
