import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT } from "./helpers.js";

const REPO_URL = "https://github.com/nitishagar/unclobber";

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpdir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unclobber-install-"));
  tempDirs.push(dir);
  return dir;
}

function writeManifests(dir, { pluginVersion = "0.1.0", marketplaceVersion = null } = {}) {
  const manifestDir = path.join(dir, ".claude-plugin");
  fs.mkdirSync(manifestDir, { recursive: true });
  fs.writeFileSync(path.join(manifestDir, "plugin.json"), JSON.stringify({ name: "unclobber", version: pluginVersion }));
  const marketplace = { name: "unclobber", owner: { name: "Test" }, plugins: [{ name: "unclobber", source: "." }] };
  if (marketplaceVersion) marketplace.version = marketplaceVersion;
  fs.writeFileSync(path.join(manifestDir, "marketplace.json"), JSON.stringify(marketplace));
}

function runNode(args, opts = {}) {
  const r = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 30_000, ...opts });
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}

test("workflow: CI runs npm run check on push/PR for Node 20/22/24 with least privilege", () => {
  const y = read(".github/workflows/ci.yml");
  assert.match(y, /^on:/m);
  assert.match(y, /\bpush:/);
  assert.match(y, /\bpull_request:/);
  assert.match(y, /runs-on:\s*ubuntu-latest/);
  assert.match(y, /node:\s*\[20, 22, 24\]/);
  assert.match(y, /run:\s*npm run check/);
  assert.match(y, /permissions:\s*\n\s*contents:\s*read/);
  assert.doesNotMatch(y, /:\s*write\b/, "CI must not request write permissions");
  assert.doesNotMatch(y, /pull_request_target/);
  assert.match(y, /actions\/checkout@v\d+/);
  assert.match(y, /actions\/setup-node@v\d+/);
});

test("workflow: release runs only on v* tags, checks, guards tag/version and publishes via OIDC without a token", () => {
  const y = read(".github/workflows/release.yml");
  assert.match(y, /tags:\s*\n\s*-\s*["']?v\*["']?/);
  assert.doesNotMatch(y, /pull_request/);
  assert.match(y, /run:\s*npm run check/);
  assert.match(y, /node-version:\s*24/);
  assert.match(y, /id-token:\s*write/);
  assert.match(y, /contents:\s*read/);
  assert.match(y, /needs:\s*check/);
  assert.match(y, /run:\s*node \.github\/scripts\/check-release\.mjs/);
  assert.match(y, /npm view "unclobber@\$\{version\}" version/);
  assert.match(y, /if:\s*steps\.published\.outputs\.published != 'true'/);
  assert.match(y, /run:\s*npm publish\s*$/m);
  assert.doesNotMatch(y, /NPM_TOKEN|npm_token|secrets\./i, "release must not use a stored npm token");
  assert.doesNotMatch(y, /--provenance/, "trusted publishing adds provenance automatically");
});

test("workflow: release tag guard accepts a matching tag and repository", () => {
  const dir = tmpdir();
  const pkg = path.join(dir, "package.json");
  fs.writeFileSync(pkg, JSON.stringify({ name: "unclobber", version: "0.1.0", repository: { type: "git", url: `git+${REPO_URL}.git` } }));
  writeManifests(dir);
  const r = runNode([path.join(ROOT, ".github/scripts/check-release.mjs"), pkg, "v0.1.0"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /matches package 0\.1\.0/);
});

test("workflow: release tag guard refuses a mismatched tag", () => {
  const dir = tmpdir();
  const pkg = path.join(dir, "package.json");
  fs.writeFileSync(pkg, JSON.stringify({ name: "unclobber", version: "0.1.0", repository: REPO_URL }));
  writeManifests(dir);
  const r = runNode([path.join(ROOT, ".github/scripts/check-release.mjs"), pkg, "v0.1.1"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /does not match package version/);
});

test("workflow: release tag guard refuses a missing or foreign repository", () => {
  const dir = tmpdir();
  const missing = path.join(dir, "missing.json");
  fs.writeFileSync(missing, JSON.stringify({ name: "unclobber", version: "0.1.0" }));
  writeManifests(path.dirname(missing));
  const a = runNode([path.join(ROOT, ".github/scripts/check-release.mjs"), missing, "v0.1.0"]);
  assert.equal(a.status, 1);
  assert.match(a.stderr, /no "repository" field/);

  const foreign = path.join(dir, "foreign.json");
  fs.writeFileSync(foreign, JSON.stringify({ name: "unclobber", version: "0.1.0", repository: "https://github.com/someone/fork" }));
  writeManifests(path.dirname(foreign));
  const b = runNode([path.join(ROOT, ".github/scripts/check-release.mjs"), foreign, "v0.1.0"]);
  assert.equal(b.status, 1);
  assert.match(b.stderr, /does not match/);
});

test("workflow: release tag guard compares the plugin and marketplace versions", () => {
  const dir = tmpdir();
  const pkg = path.join(dir, "package.json");
  fs.writeFileSync(pkg, JSON.stringify({ name: "unclobber", version: "0.1.0", repository: REPO_URL }));
  writeManifests(dir, { pluginVersion: "0.1.1" });
  const plugin = runNode([path.join(ROOT, ".github/scripts/check-release.mjs"), pkg, "v0.1.0"]);
  assert.equal(plugin.status, 1);
  assert.match(plugin.stderr, /plugin\.json version 0\.1\.1 does not match/);

  writeManifests(dir, { marketplaceVersion: "0.1.2" });
  const market = runNode([path.join(ROOT, ".github/scripts/check-release.mjs"), pkg, "v0.1.0"]);
  assert.equal(market.status, 1);
  assert.match(market.stderr, /marketplace\.json version 0\.1\.2 does not match/);
});

test("pack contents: no tests, no .claude-plugin, SPEC and README included", () => {
  const cache = path.join(tmpdir(), "npm-cache");
  const r = run("npm", ["pack", "--dry-run", "--json"], { cwd: ROOT, env: { ...process.env, npm_config_cache: cache } });
  assert.equal(r.status, 0, r.stderr);
  const info = Object.values(JSON.parse(r.stdout))[0];
  const files = info.files.map((f) => f.path).sort();
  assert.ok(files.includes("bin/unclobber.js"), files.join(", "));
  assert.ok(files.includes("src/cli.js"));
  assert.ok(files.includes("skills/unclobber/SKILL.md"));
  assert.ok(files.includes("docs/SPEC.md"));
  assert.ok(files.includes("README.md"));
  assert.ok(files.includes("LICENSE"));
  assert.ok(files.includes("package.json"));
  assert.equal(files.some((f) => f.startsWith("tests/")), false, "tests must not be packed");
  assert.equal(files.some((f) => f.startsWith(".claude-plugin/")), false, ".claude-plugin is repo metadata, not package content");
});

test("community docs: no email addresses and the required policy text", () => {
  for (const rel of ["SECURITY.md", "CONTRIBUTING.md", "CODE_OF_CONDUCT.md"]) {
    assert.doesNotMatch(read(rel), /[\w.+-]+@[\w-]+\.[\w.]+/, `${rel} must not publish an email address`);
  }
  assert.match(read("SECURITY.md"), /private vulnerability reporting/i);
  assert.match(read("SECURITY.md"), /security\/advisories\/new/);
  assert.match(read("CODE_OF_CONDUCT.md"), /conduct/i);
  assert.match(read("CONTRIBUTING.md"), /npm run check/);
  assert.match(read("CONTRIBUTING.md"), /does not open a public issue|Do not open a public issue/i);
});

test("issue forms: bug and recovery-miss warn against raw agent logs and secrets", () => {
  for (const rel of [".github/ISSUE_TEMPLATE/bug.yml", ".github/ISSUE_TEMPLATE/recovery-miss.yml"]) {
    const t = read(rel);
    assert.match(t, /Never paste raw agent logs/i, rel);
    assert.match(t, /secrets/i, rel);
    assert.match(t, /required: true/, rel);
  }
  assert.equal(fs.existsSync(path.join(ROOT, ".github/pull_request_template.md")), true);
});

test("changelog: 0.1.0 is dated and no doc claims an npm release", () => {
  const ch = read("CHANGELOG.md");
  assert.match(ch, /0\.1\.0/);
  assert.match(ch, /2026-12-23/);
  assert.doesNotMatch(ch, /Unreleased/i);
  assert.doesNotMatch(ch, /not yet published/i);
  assert.match(ch, /First release/);
  assert.match(ch, /Honest limits/);
  const owned = ["CHANGELOG.md", "CONTRIBUTING.md", "SECURITY.md", "CODE_OF_CONDUCT.md"];
  for (const rel of owned) {
    assert.doesNotMatch(read(rel), /is available on npm|has been published to npm|npm install -g unclobber/i, rel);
  }
});

// ---- Plugin marketplace and packed-package installs -------------------------

function isolatedEnv(base) {
  const env = {
    ...process.env,
    HOME: path.join(base, "home"),
    CLAUDE_CONFIG_DIR: path.join(base, "claude"),
    XDG_CONFIG_HOME: path.join(base, "config"),
    GIT_CONFIG_GLOBAL: path.join(base, "gitconfig-none"),
    GIT_CONFIG_NOSYSTEM: "1",
    npm_config_cache: path.join(base, "npm-cache"),
  };
  fs.mkdirSync(env.HOME, { recursive: true });
  return env;
}

function has(bin, args = ["--version"]) {
  const r = spawnSync(bin, args, { encoding: "utf8", timeout: 30_000 });
  return r.status === 0;
}

function run(bin, args, { cwd, env, timeout = 120_000 } = {}) {
  const r = spawnSync(bin, args, { cwd, env, encoding: "utf8", timeout });
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}

function packTo(dir) {
  const r = run("npm", ["pack", "--pack-destination", dir], { cwd: ROOT, env: { ...process.env, npm_config_cache: path.join(dir, "npm-cache") } });
  assert.equal(r.status, 0, r.stderr);
  const tgz = fs.readdirSync(dir).find((f) => f.endsWith(".tgz"));
  assert.ok(tgz, "npm pack produced no tarball");
  return path.join(dir, tgz);
}

test("plugin: validate passes for the plugin and marketplace manifests", (t) => {
  if (!has("claude")) return t.skip("claude CLI is not installed");
  const dir = tmpdir();
  const r = run("claude", ["plugin", "validate", ".", "--strict"], { cwd: ROOT, env: isolatedEnv(dir) });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Validation passed/);
  assert.match(r.stdout, /skills: unclobber:unclobber/);
});

test("plugin: a real install into a throwaway config registers unclobber@unclobber", (t) => {
  if (!has("claude")) return t.skip("claude CLI is not installed");
  const dir = tmpdir();
  const env = isolatedEnv(dir);
  const add = run("claude", ["plugin", "marketplace", "add", "./", "--scope", "user", "--json"], { cwd: ROOT, env });
  assert.equal(add.status, 0, add.stdout + add.stderr);
  assert.match(add.stdout, /"marketplace":"unclobber"/);
  const install = run("claude", ["plugin", "install", "unclobber@unclobber", "--scope", "user", "--json"], { env });
  assert.equal(install.status, 0, install.stdout + install.stderr);
  assert.match(install.stdout, /"pluginId":"unclobber@unclobber"/);
  const list = run("claude", ["plugin", "list", "--json"], { env });
  assert.equal(list.status, 0, list.stderr);
  const found = JSON.parse(list.stdout).filter((p) => p.id === "unclobber@unclobber");
  assert.equal(found.length, 1);
  assert.equal(found[0].enabled, true);
  // The throwaway config is the only thing that changed.
  assert.equal(fs.existsSync(path.join(env.CLAUDE_CONFIG_DIR, "plugins")), true);
});

test("install: the npm pack tarball runs via npx in a clean directory", (t) => {
  const dir = tmpdir();
  const tgz = packTo(dir);
  const clean = path.join(dir, "clean");
  fs.mkdirSync(clean);
  const r = run("npm", ["exec", "--yes", `--package=${tgz}`, "--", "unclobber", "--version"], { cwd: clean, env: isolatedEnv(dir), timeout: 180_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^unclobber \d+\.\d+\.\d+$/m);
  assert.deepEqual(fs.readdirSync(clean), [], "npx must not write into the project directory");
});

test("install: npx github:nitishagar/unclobber --version", { timeout: 300_000 }, (t) => {
  const probe = spawnSync("git", ["ls-remote", REPO_URL, "HEAD"], { encoding: "utf8", timeout: 30_000 });
  if (probe.status !== 0) return t.skip("github.com is not reachable from this machine");
  const dir = tmpdir();
  const env = { ...isolatedEnv(dir), npm_config_allow_git: "all" };
  const r = run("npx", ["--yes", "github:nitishagar/unclobber", "--version"], { cwd: dir, env, timeout: 240_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^unclobber \d+\.\d+\.\d+$/m);
});
