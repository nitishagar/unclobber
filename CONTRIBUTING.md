# Contributing

Thanks for helping. unclobber is a small, zero-dependency Node CLI.

## Setup

```sh
git clone https://github.com/nitishagar/unclobber.git
cd unclobber
npm test        # node:test suite
npm run check   # syntax checks + full suite (what CI runs)
```

Node 20 or newer is required. There is nothing to install: the project has no runtime or
development dependencies, and new dependencies are not accepted.

## One test

```sh
node --test --test-name-pattern="Claude Code" tests/claude.test.js
```

## Writing tests

- Use the fixture helpers in `tests/helpers.js`; they generate logs, editor history and git
  repos under a temporary directory.
- Never run the CLI against your real home directory, and never commit real agent logs,
  session files or shell history. Set `HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
  `XDG_CONFIG_HOME` and `HISTFILE` to generated fixtures, as `makeWorkspace()` does.
- Recovery changes need a fixture that shows the file being lost and recovered, plus the
  before/after label and hash.

## Pull requests

- Keep the change focused; explain what could not be tested.
- Plain, imperative commit subjects ("Fix restore of nested paths"). No generated-by or
  co-author trailers.
- `npm run check` must pass. CI runs it on Node 20, 22 and 24.
- Do not include recovered file contents, secrets or raw logs in an issue, PR or test.

## Security

Do not open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).

## Conduct

By participating you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).
