# Changelog

Notable changes, in the style of [Keep a Changelog](https://keepachangelog.com/) and
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-23

### Fixed
- Recovery fixes from the first audit: restores stay inside the side folder and never
  abort on one unreadable file, every skipped file is reported, git copies are kept
  byte-exact (including binary blobs and no end-of-line conversion), failed tool calls
  are honoured, Codex output is unwrapped, shell changes and renames are tracked,
  paths dropped by a `git reset` are recovered from the reflog, and a file whose later
  change was not captured is labelled Partial instead of Full.
- Git evidence is isolated from the scanned repository, and labels, ordering and
  reset recovery follow the documented rules.

### Added

- `unclobber [dir]`: read-only scan for files a coding agent deleted or overwrote, with
  FULL / PARTIAL / GONE labels and a likely cause.
- Sources: Claude Code logs and file history, Codex sessions, git (HEAD, index, reflog,
  stash, worktrees, unreachable objects), VS Code/Cursor local history, shell history
  (possible cause only).
- `unclobber show <path>`: versions, sources and evidence for one file.
- `unclobber restore [path...]`: restore into a new side folder (mode 0700, files 0600),
  verify SHA-256, and write `RECOVERY.md`. Supports `--out` and `--include-partial`.
- Global flags `--since`, `--session`, `--json`; exit codes 0/1/2.
- Claude Code plugin and marketplace manifests so the skill in `skills/` installs from
  this repository.
