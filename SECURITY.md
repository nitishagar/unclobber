# Security policy

unclobber reads local agent logs, editor history, git objects and shell history, and writes
only inside a new side folder during `restore`. It makes no network calls and sends no
telemetry. Problems worth reporting include: a write outside the recovery folder, a path
escape or symlink follow, executing log content, leaking recovered file contents or secrets
into a report, or a crash on hostile input.

## Supported versions

unclobber is pre-1.0. Only the latest release receives fixes.

## Reporting a vulnerability

Use GitHub private vulnerability reporting:

1. Open https://github.com/nitishagar/unclobber/security/advisories/new
2. Describe the issue, the version, and a minimal repro.

Please do not open a public issue for a security problem, and do not include real logs,
secrets or private source in a report; redact them or use a generated fixture.
Reports are acknowledged as soon as a maintainer can, and a fix and advisory are prepared
before public disclosure.
