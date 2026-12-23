# Changelog

Notable changes, in the style of [Keep a Changelog](https://keepachangelog.com/) and
[Semantic Versioning](https://semver.org/).

## [0.1.0] - Unreleased

Not yet published to npm.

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
