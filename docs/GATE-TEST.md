# Research brief and go/no-go context

## The gap

After a coding agent wipes uncommitted work there is no popular tool that scans the
whole project and brings back what the agent's own logs, git and the editor still
hold. Related demand evidence (23 Dec 2026 research): Codex `/undo` issue 515
thumbs-up, `/rewind` issue 236, Claude Code loss reports, a prior Claude-only
recovery tool at 99 Hacker News points. Closest tools: lostpatch, claude-file-recovery,
codex-rewind — each has a narrower scope or needs installing before the accident.

## The four-hour test (from the research brief)

1. Throwaway repo; run Claude Code and Codex over ~30 uncommitted files (mix of
   untouched/read/written/edited/shell-changed); save hashes elsewhere; delete files.
2. Score byte-exact recovery using every available source vs asking the agent to
   restore from its logs.
3. Go only if combined sources beat asking the agent by at least 20 percentage
   points with zero wrong files labelled Full; otherwise stop.

## What was done here

- Initial specification direction from a fresh Claude Code session (`docs/SPEC.md`).
- Implemented the CLI, sources, reconstruction, restore and skill.
- Automated fixture suite creates Claude Code (JSONL + file-history snapshots), Codex
  (rollout JSONL incl. apply_patch and gzip), git (HEAD/index/reflog/worktree/checkout
  overwrite), VS Code/Cursor history, shell-history and safety fixtures.
- Real Claude Code compatibility check (23 Dec 2026): a live `claude -p` session
  in a throwaway project created `src/created.js` and `src/deleted_by_agent.js`,
  then deleted the second with a `rm` Bash call. `unclobber --json` reported
  `lost: 1, full: 1, partial: 0, gone: 0` for `src/deleted_by_agent.js`, recovered
  as a Claude `Write` with the matching `rm` command as the cause. The live log
  is not committed.

- Local end-to-end check with a live Claude session: two lost/overwritten files were
  reported (both Full), `show` printed evidence without contents, and `restore`
  wrote a `0700` side folder with `0600` files, exact content hashes and `RECOVERY.md`.
- Claude UX review of the CLI and landing page led to fixes: restore now accounts
  for Gone files and exits 1 when anything is skipped, the report shows deleted vs
  overwritten with per-file causes and exact next commands, heredoc bodies are
  stripped from displayed commands, and the landing page passed Playwright +
  axe WCAG A/AA checks at desktop and mobile widths.

The full external comparison against `lostpatch` / `claude-file-recovery` and the
"ask the agent" baseline was not run offline; it remains the owner's go/no-go gate
before heavy promotion.
