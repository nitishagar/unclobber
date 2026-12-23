---
name: unclobber
description: Recover files an agent deleted or overwrote from its own logs, Claude file history, git, and editor local history. Use when a user says "you deleted my files", "undo that rm", "recover the overwritten file", "I lost uncommitted work", or after a failed clean-up/reset.
---

# unclobber — after-the-accident file recovery

If you may have deleted or overwritten a user's files, **stop writing to the
project immediately**. Do not run `git gc`, `git clean`, `git reset`, `git stash`,
or anything that mutates files or git objects. Do not recreate files from memory.

Run the read-only scan first:

```sh
npx unclobber --json
```

(If the repo is local and the command is not installed, use
`node path/to/unclobber/bin/unclobber.js --json`; never use `npm install` in the
damaged project.)

Then:

1. Read the JSON report. Summarise in plain language: number of files lost, how many
   are Full / Partial / Gone, the likely cause (command, agent, session, time), and
   each file's path and evidence. Do not dump file contents — the report has none.
2. Never claim a file is recovered until the user approves a restore. A `Partial`
   file is a fragment or an edit whose base no longer matched; a `Gone` file has no
   content available.
3. If the user wants the files back, copy them into a **new side folder**, never
   into the project:

   ```sh
   npx unclobber restore
   # use the timestamped side folder it prints; add --include-partial only if the user accepts .partial files
   ```

   The command verifies SHA-256 hashes and writes `RECOVERY.md`. Report the output
   directory and the `diff -r` command. Do not copy files back into the project
   unless the user explicitly asks, and even then do it as a separate step after
   showing the diff.
4. If sources are missing, say which ones (`Not scanned`) and ask the user whether
   they have a worktree, stash, editor history, or a still-open session; do not
   invent content or guess file bodies.
5. For a single file's versions and evidence:

   ```sh
   npx unclobber show <path>
   ```

Safety: the scan only reads; restore only writes inside its new side folder; reports
redact likely secrets and escape control characters in commands/paths.
