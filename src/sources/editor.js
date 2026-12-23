import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isInside, listFiles, parseJsonLine, parseTime, readTextFile } from "../util.js";

function resourceToPath(resource) {
  if (!resource || typeof resource !== "string") return null;
  try {
    if (resource.startsWith("file://")) return fileURLToPath(resource);
  } catch {}
  if (resource.startsWith("file:")) {
    try {
      return decodeURIComponent(resource.replace(/^file:\/\//, ""));
    } catch {
      return null;
    }
  }
  return path.isAbsolute(resource) ? resource : null;
}

export function scanEditor({ targetRoot, realRoot, home = os.homedir() } = {}) {
  const xdg = process.env.XDG_CONFIG_HOME ? path.resolve(process.env.XDG_CONFIG_HOME) : path.join(home, ".config");
  const candidates = [
    { dir: path.join(xdg, "Code", "User", "History"), source: "vscode-history", label: "VS Code history" },
    { dir: path.join(xdg, "Cursor", "User", "History"), source: "cursor-history", label: "Cursor history" },
    { dir: path.join(xdg, "VSCodium", "User", "History"), source: "vscode-history", label: "VSCodium history" },
    { dir: path.join(xdg, "Code - OSS", "User", "History"), source: "vscode-history", label: "VS Code history" },
    { dir: path.join(home, ".vscode-server", "data", "User", "History"), source: "vscode-history", label: "VS Code history" },
    { dir: path.join(home, ".cursor-server", "data", "User", "History"), source: "cursor-history", label: "Cursor history" },
  ];
  const roots = [...new Set([targetRoot, realRoot].filter(Boolean))];
  const events = [];
  let foundRoot = false;
  let scannedFiles = 0;
  for (const c of candidates) {
    if (!fs.existsSync(c.dir)) continue;
    foundRoot = true;
    const entriesFiles = listFiles(c.dir, (f) => path.basename(f) === "entries.json").sort();
    for (const entriesPath of entriesFiles) {
      const raw = readTextFile(entriesPath);
      if (!raw) continue;
      const parsed = parseJsonLine(raw);
      if (!parsed || !Array.isArray(parsed.entries)) continue;
      const abs = resourceToPath(parsed.resource);
      if (!abs || !roots.some((r) => isInside(r, abs))) continue;
      const dir = path.dirname(entriesPath);
      for (let i = 0; i < parsed.entries.length; i++) {
        const entry = parsed.entries[i];
        if (!entry || typeof entry.id !== "string") continue;
        if (entry.id.includes("/") || entry.id.includes("\\") || entry.id.includes("..")) continue;
        const contentPath = path.join(dir, entry.id);
        const content = readTextFile(contentPath);
        if (content == null) continue;
        const ts = parseTime(entry.timestamp);
        events.push({
          source: c.source,
          session: null,
          timestamp: ts,
          file: entriesPath,
          line: i + 1,
          cwd: null,
          path: abs,
          kind: "full",
          subkind: "history",
          content,
          label: c.label,
          description: c.label,
          entryId: entry.id,
          backupFile: contentPath,
        });
        scannedFiles++;
      }
    }
  }
  if (!foundRoot) {
    return {
      events,
      status: { name: "Editor history", scanned: false, detail: "no history found", files: 0 },
      warnings: ["VS Code/Cursor history (none found)"],
    };
  }
  return {
    events,
    status: { name: "Editor history", scanned: true, detail: scannedFiles ? "ok" : "no history for this project", files: scannedFiles },
    warnings: scannedFiles ? [] : ["VS Code/Cursor history (no entries for this project)"],
  };
}
