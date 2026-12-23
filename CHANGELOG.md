# Changelog

Notable changes, in the style of [Keep a Changelog](https://keepachangelog.com/) and
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-23

First release of `unclobber`, a read-only rescue command for files a coding agent
deleted or overwrote. It scans the agent's own logs, Claude file history, git,
editor local history and shell history, labels what survives FULL / PARTIAL /
GONE with a likely cause, and can restore copies into a **new side folder**
(mode 0700, files 0600) with verified SHA-256 hashes and a `RECOVERY.md` manifest.
Commands: scan, `show <path>`, `restore [path...]` with `--out` and
`--include-partial`; global `--since`, `--session`, `--json`; exit codes 0/1/2.
It also installs as a Claude Code plugin and marketplace from this repository.

Honest limits: editor and server history use Linux paths in v1; FULL is the last
known content, not a guarantee of the final unsaved keystrokes; a whole-file
rewrite is reported as overwritten and the old copy is written only to the side
folder; there is no in-place restore, automatic merge or LLM-guessed content, no
disk carving, database or cloud recovery, and no macOS/Windows adapters, other
agents, TUI, web UI or accounts yet.
