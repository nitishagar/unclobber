import path from "node:path";
import { scanProject, exitCodeForScan, fileToJson, resultToJson } from "./scan.js";
import { formatReport, formatShow } from "./report.js";
import { restoreFromResult, formatRestore } from "./restore.js";
import { parseSince } from "./util.js";
import { VERSION } from "./version.js";

const HELP = `unclobber ${VERSION} — rescue files a coding agent deleted or overwrote

Usage:
  unclobber [dir]                 Scan and report lost files (default: cwd)
  unclobber show <path>           Versions, sources and evidence for one file
  unclobber restore [path...]     Copy recoverable files to a new side folder
    --out <new-dir>               default: ../<project>.unclobber-<timestamp>/
    --include-partial             also write Partial files as <file>.partial

Global options:
  --since <ISO time|2h|30m>       only use events at/after this time
  --session <id>                  only read matching Claude/Codex sessions
  --json                          machine-readable report (never file contents)
  -h, --help                      show this help
  -v, --version                   show version

Safety: scans only read; restore writes only inside its new side folder.
Exit codes: 0 nothing lost or all Full · 1 some Partial/Gone · 2 error

More: https://github.com/nitishagar/unclobber
`;

function parseArgs(argv) {
  const flags = { json: false, includePartial: false, since: null, session: null, out: null, help: false, version: false };
  let command = null;
  const positional = [];
  let endFlags = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!endFlags && arg === "--") {
      endFlags = true;
      continue;
    }
    if (!endFlags && arg.startsWith("--")) {
      if (arg === "--json") flags.json = true;
      else if (arg === "--include-partial") flags.includePartial = true;
      else if (arg === "--help") flags.help = true;
      else if (arg === "--version") flags.version = true;
      else if (arg === "--since" || arg === "--session" || arg === "--out") {
        if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
        const val = argv[++i];
        if (arg === "--since") flags.since = val;
        else if (arg === "--session") flags.session = val;
        else flags.out = val;
      } else if (arg.startsWith("--since=")) flags.since = arg.slice("--since=".length);
      else if (arg.startsWith("--session=")) flags.session = arg.slice("--session=".length);
      else if (arg.startsWith("--out=")) flags.out = arg.slice("--out=".length);
      else throw new Error(`unknown option: ${arg}`);
      continue;
    }
    if (!endFlags && (arg === "-h" || arg === "-v")) {
      if (arg === "-h") flags.help = true;
      else flags.version = true;
      continue;
    }
    if (!endFlags && arg.startsWith("-") && arg !== "-") throw new Error(`unknown option: ${arg}`);
    if (!command && positional.length === 0 && (arg === "show" || arg === "restore")) {
      command = arg;
      continue;
    }
    positional.push(arg);
  }
  return { command: command || "scan", positional, flags };
}

export async function main(argv = process.argv.slice(2)) {
  const { command, positional, flags } = parseArgs(argv);
  if (flags.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (flags.version) {
    process.stdout.write(`unclobber ${VERSION}\n`);
    return 0;
  }
  const since = flags.since ? parseSince(flags.since) : null;
  const session = flags.session || null;

  if (command === "scan") {
    if (positional.length > 1) throw new Error("scan takes at most one directory argument");
    const root = positional[0] ? path.resolve(positional[0]) : process.cwd();
    const result = scanProject({ root, since, session });
    if (flags.json) process.stdout.write(JSON.stringify(resultToJson(result), null, 2) + "\n");
    else process.stdout.write(formatReport(result, { cwd: process.cwd(), scanned: positional[0] || null }));
    return exitCodeForScan(result);
  }

  if (command === "show") {
    if (positional.length !== 1) throw new Error("usage: unclobber show <path>");
    const cwd = process.cwd();
    const wanted = path.resolve(cwd, positional[0]);
    const result = scanProject({ root: cwd, since, session });
    let file = result.files.find((f) => path.resolve(f.absPath) === wanted);
    if (!file) {
      const rel = positional[0].replace(/^\.\//, "").split(path.sep).join("/");
      file = result.files.find((f) => f.path === rel);
    }
    if (!file) {
      if (flags.json) {
        const out = {
          tool: "unclobber",
          version: VERSION,
          root: result.root,
          file: null,
          error: "not found",
          query: positional[0],
        };
        process.stdout.write(JSON.stringify(out, null, 2) + "\n");
      } else {
        process.stdout.write(
          `No lost versions found for ${positional[0]}. Run npx unclobber to list lost files, or check the path.\n`,
        );
      }
      return 1;
    }
    if (flags.json) {
      const out = {
        tool: "unclobber",
        version: VERSION,
        root: result.root,
        file: fileToJson(file, result.root),
      };
      process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    } else {
      process.stdout.write(formatShow(result, file));
    }
    return file.status === "Full" ? 0 : 1;
  }

  if (command === "restore") {
    const cwd = process.cwd();
    const result = scanProject({ root: cwd, since, session });
    const restored = restoreFromResult(result, {
      paths: positional,
      out: flags.out,
      includePartial: flags.includePartial,
      cwd,
    });
    if (flags.json) {
      process.stdout.write(
        JSON.stringify(
          {
            tool: "unclobber",
            version: VERSION,
            root: result.root,
            outDir: restored.outDir,
            manifestPath: restored.manifestPath,
            restored: restored.restored,
            skipped: restored.skipped,
            exitCode: restored.exitCode,
          },
          null,
          2,
        ) + "\n",
      );
    } else {
      process.stdout.write(formatRestore(restored));
    }
    return restored.exitCode;
  }

  throw new Error(`unknown command: ${command}`);
}
