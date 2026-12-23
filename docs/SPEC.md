# unclobber: initial spec direction

**Survivor:** the after-the-accident file rescue command. Drop the Continue fork, which has a weaker need and no clear earning path.
**Promise:** "Your agent deleted your files. Run this. It only reads, then shows what can come back."
**User:** someone running Claude Code or Codex with few permission prompts who lost uncommitted files and had nothing installed beforehand.
**Status:** run the gate test before building the product.

## Name
- npm package, command and repo: `unclobber`. The npm registry returned 404 for it today. GitHub and trademarks are unchecked.
- Fallbacks, also 404 on npm: `unwreck`, `regrave`.

## CLI
```
npx unclobber [dir]                 # scan and report; default dir is cwd
npx unclobber show <path>           # versions, sources and evidence for one file
npx unclobber restore [path...]     # copy to side folder; no paths = all full files
  --out <new-dir>                   # default ../<project>.unclobber-<timestamp>/
  --include-partial                 # also write <file>.partial
Global: --since <ISO time|2h>  --session <id>  --json
Exit: 0 nothing lost or all full | 1 some partial or gone | 2 scan/restore error
```
Node 20+, no native dependencies. Each run rescans; there is no saved state.

## Sources (read-only)
| Source | Location | Yields | On this machine |
|---|---|---|---|
| Claude logs | `~/.claude/projects/**/*.jsonl`, including subagents | Write/Edit inputs, Read results, Bash commands | 160 files, 230 MB |
| Claude file history | `~/.claude/file-history/<session>/<hash>@vN` | pre-edit copies, mapped to paths by `file-history-snapshot` records | 131 files |
| Codex logs | `~/.codex/sessions/**/rollout-*.jsonl` | patches, shell commands and output | **no sessions directory** |
| Git | reflog, stashes, index, unreachable blobs, `git worktree list` | staged or once-committed content, sibling copies | per repo |
| VS Code | `~/.config/Code/User/History/*/entries.json` | saved versions with timestamps | 30 MB |
| Cursor | `~/.config/Cursor/User/History` | same format expected | effectively empty |
| Shell history | `~/.bash_history`, `~/.zsh_history` | possible cause only, never content | both present |

- Honour `CLAUDE_CONFIG_DIR` and `CODEX_HOME`. A missing or unreadable source is reported, not fatal.
- Codex and Cursor need generated fixtures, since there is no useful local data to test against.

## Evidence extraction
1. Stream each log and normalise to `{path, time, source, session, kind, content|patch|command}`.
2. Resolve paths against the recorded cwd; keep those under the target, including deleted subfolders.
3. Find likely causes: `rm`, `mv`, `git clean/reset/checkout/restore`, `>` redirects, `find -delete`, scripts, and whole-file Writes.
4. A file is **lost** if evidence shows it existed and it is now missing, or a destructive event replaced its content. Intentional deletes can look identical, so show the cause and let the user choose.
5. Rebuild from the newest full copy before the loss, then apply later edits only if each patch matches exactly. Strip Read line numbers; treat truncated reads as fragments.
6. Unreachable blobs often have no path. Match them by tree entry or exact content; otherwise list them as "unnamed", outside the totals.

**Labels**
- **Full:** complete content with no evidence of a later change. This means "last known", not guaranteed latest.
- **Partial:** fragments, a failed patch, or signs of a later unseen change.
- **Gone:** the path is known, but no content survives.

## Report (one screen; numbers illustrative)
```
60 files lost. 41 recoverable, 12 partial, 7 gone.
Likely cause: rm -rf src/   Claude Code, session 6125cd58, 14:02:11
FULL     src/auth.ts       Claude Write + 2 edits    3 min before loss
PARTIAL  src/db.ts         Read lines 1-200 only     41 min before loss
GONE     src/new.ts        seen in ls output only
Not scanned: Codex (no sessions found)
Nothing was changed. Next: npx unclobber restore
```
`--json` carries the same data plus evidence pointers (file, line, timestamp, SHA-256).

## Restore
- Create a new directory and refuse if it exists. Preserve relative paths and open files with exclusive create (`wx`).
- Reject absolute paths, `..` and symlink escapes. Use directory mode 0700 and file mode 0600.
- Write `RECOVERY.md` with source, time, hash and label per file; re-read and verify each hash.
- Print a `diff -r` command. The user copies files back; there is no `--in-place`.

## Skill packaging
- Ship `skills/unclobber/SKILL.md` in the same repo, calling the same CLI with `--json`.
- Triggers: "you deleted my files", "undo that rm", "recover overwritten file".
- Instructions: stop writing to the project, scan, show the report, ask before `restore`, and never copy files back or run `git gc`, `clean` or `reset`.

## Safety invariants (each has a test)
1. A scan writes nothing to the project, `.git`, logs or editor history. npx may still write its own npm cache.
2. `restore` writes only inside its new directory.
3. No network calls or telemetry from the tool.
4. Log content is data: never executed, and terminal control characters are escaped.
5. Git runs with `GIT_OPTIONAL_LOCKS=0`, only non-mutating commands, and never `fsck --lost-found`.
6. Reports show paths and commands, not file content, and redact likely secrets in commands.

## Go/no-go test
- Throwaway repo, one run each for Claude Code and Codex: 30 uncommitted files each, a mix of read, written, edited, shell-changed and untouched. Save a hashed answer key elsewhere, then have the agent delete them.
- Use a rough extraction script, not the finished CLI. Compare it with `lostpatch`, `claude-file-recovery`, and a fresh agent session asked to recover with full log access.
- Score = byte-exact files / 30, reported per agent.
- **Go** only if combined sources beat asking the agent by **at least 20 percentage points** in both runs, with zero wrong files labelled Full and no source changed.
- **Stop** otherwise. If only one agent passes, reconsider a single-agent tool rather than lowering the bar.

## Not in v1
- Live protection, hooks, daemons, snapshots, or `/undo`
- In-place restore, automatic merge, or LLM-guessed content
- Disk carving, database or cloud recovery
- macOS/Windows, other agents, TUI, web UI, accounts, or paid tier
recovery.
- macOS, Windows, other agents, or JetBrains and Vim history.
- GUI, TUI, cloud sync, accounts, or LLM-guessed file contents.
EXIT=0
