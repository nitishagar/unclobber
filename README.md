# unclobber

**Your agent deleted your files. Run this.**

`unclobber` is a read-only rescue command for files a coding agent (Claude Code or
Codex) deleted or overwrote *before* you had a chance to install anything. Run it
in the damaged folder after the accident:

```sh
npx unclobber
```

It scans what the agent's own logs, Claude file history, git (HEAD, index, reflog,
stash, worktrees, unreachable objects), VS Code/Cursor local history and shell
history still hold, prints one screen of what can come back, and can copy the
recovered files into a **new side folder**. It never writes to your project, never
overwrites files and never sends anything over the network.

```
60 files lost. 41 recoverable, 12 partial, 7 gone.
Likely cause: rm -rf src/   Claude Code, session 6125cd58, 2026-12-23 14:02:11
FULL     src/auth.ts       Claude Write + 2 edits   3 min before loss
PARTIAL  src/db.ts         Read lines 1-200 only    41 min before loss
GONE     src/new.ts        seen in ls output only
Not scanned: Codex (no sessions found)
Nothing was changed. Next: npx unclobber restore
```

## Usage

```sh
npx unclobber [dir]                 # scan and report (default: cwd)
npx unclobber show <path>           # versions, sources and evidence for one file
npx unclobber restore [path...]     # copy to a new side folder; no paths = all Full
  --out <new-dir>                   # default: ../<project>.unclobber-<timestamp>/
  --include-partial                 # also write Partial files as <file>.partial
```

Global flags: `--since <ISO time|2h|30m>`, `--session <id>`, `--json`, `-h`, `-v`.

Exit codes: `0` nothing lost or everything lost is Full · `1` some file is Partial
or Gone · `2` scan/restore/usage error.

Restoring writes only inside its new output directory (mode `0700`, files `0600`),
re-reads every file to verify its SHA-256, and writes `RECOVERY.md` with the source,
time and hash of each copy. `--out` is refused if it exists or is inside the project.
There is no `--in-place` and no automatic copy-back; you compare the side folder and
copy what you choose:

```sh
diff -r "/path/to/project" "/path/to/project.unclobber-20261223-140211"
```

## What it reads

| Source | Where | Gives |
|---|---|---|
| Claude Code logs | `$CLAUDE_CONFIG_DIR` or `~/.claude/projects/**/*.jsonl` | `Write`/`Edit`/`MultiEdit`, `Read` fragments, `Bash` commands and outputs |
| Claude file history | `~/.claude/file-history/<session>/` mapped by `file-history-snapshot` records | complete pre-edit snapshots |
| Codex logs | `$CODEX_HOME` or `~/.codex/sessions/**/*.jsonl(.gz)` and `archived_sessions` | `apply_patch` Add/Update/Delete File, shell commands and outputs |
| Git | HEAD, index, reflog, stash, unreachable trees/objects, sibling worktrees | committed/staged/reflog versions, worktree copies, unnamed loose objects outside totals |
| VS Code / Cursor local history | `~/.config/{Code,Cursor,VSCodium,...}/User/History` and VS Code/Cursor server history | saved versions with timestamps |
| Shell history | `$HISTFILE`, `~/.bash_history`, `~/.zsh_history` | possible cause only (never content) |

Missing or unreadable sources are reported as `Not scanned`, never fatal. Logs are
data: nothing in a log is executed. Terminal control characters are escaped in
reports; likely secrets in commands are redacted. Reports and `--json` never include
file contents — only paths, commands, evidence pointers (file/line/time), hashes and
sizes.

## Labels

- **FULL** — complete content (Write, snapshot, editor history, git object) with no
  failed later edit. It is the last known content, not a guarantee of the final
  unsaved keystrokes.
- **PARTIAL** — fragments such as `Read` output, a shell `cat`/`sed` fragment, or a
  later patch that no longer matched exactly. Restore only with `--include-partial`
  and check `.partial` before using it.
- **GONE** — the path is known to have existed (for example from `ls` output) but no
  content survives with the available evidence.

A file is considered lost when it is missing and evidence shows it existed, or when
a destructive event (whole-file `Write`, `rm`, `mv`, `git clean/reset/checkout/restore`,
`>` truncation, etc.) replaced content that is still on disk. Intentional changes can
look like accidents too, so `unclobber` shows the cause and the old content is only
written to the side folder; the working file is left alone.

## Safety invariants (tested)

1. Scanning is read-only for the project, `.git`, logs and editor history.
2. Restore writes only inside a newly created side folder (exclusive create; no
   overwrite; rejects `..`, absolute paths, symlinks and an output folder inside the
   project).
3. No network calls and no telemetry; the tool's only subprocess is `git`, using
   read-only commands with `GIT_OPTIONAL_LOCKS=0` and never `fsck --lost-found`.
4. Log contents are data, never executed; terminal control characters are escaped.
5. Likely secrets in commands are redacted; file contents never appear in reports,
   JSON or `RECOVERY.md`.

## Skill

`skills/unclobber/SKILL.md` ships in this repo so the agent that caused the loss can
run the same scan itself (`unclobber --json`), explain the report, and ask before
restoring into a side folder. It tells the agent to stop writing, never copy files
back, and never run `git gc`, `git clean`, `git reset` or `git stash`.

## Development

Node 20+, zero runtime dependencies.

```sh
npm test          # node:test suite (fixtures for Claude, Codex, git, editor, shell)
npm run check     # syntax checks + full tests
npm pack --dry-run
```

The initial specification direction came from a Claude Code session on 23 Dec 2026
and is saved verbatim at [`docs/SPEC.md`](docs/SPEC.md). The research brief and
go/no-go framing are summarised in [`docs/GATE-TEST.md`](docs/GATE-TEST.md).

## Not in v1

No live protection, hooks, daemons, snapshots or `/undo`; no in-place restore,
automatic merging or LLM-guessed contents; no disk carving, database or cloud
recovery; no macOS/Windows-specific adapters, other agents, TUI, web UI or accounts.

## License

MIT. See [LICENSE](LICENSE).
