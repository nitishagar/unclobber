// Release preflight: the pushed tag must equal the package version, and the
// package must name the public repository that npm provenance will attest to.
// Usage: node .github/scripts/check-release.mjs [package.json] [tag]
// In the release workflow both arguments come from the environment.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgPath = process.argv[2] || path.join(here, "..", "..", "package.json");
const tag = process.argv[3] || process.env.GITHUB_REF_NAME || "";
const root = path.dirname(path.resolve(pkgPath));
const expectedRepo = "https://github.com/nitishagar/unclobber";
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
const problems = [];

const expectedTag = `v${pkg.version}`;
if (tag !== expectedTag) problems.push(`tag ${tag || "(none)"} does not match package version (expected ${expectedTag})`);

const rawRepo = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
if (!rawRepo) {
  problems.push(`package.json has no "repository" field; npm provenance needs ${expectedRepo}`);
} else {
  const normalized = String(rawRepo)
    .replace(/^git\+/, "")
    .replace(/^git@github\.com:/, "https://github.com/")
    .replace(/^github:/, "https://github.com/")
    .replace(/\.git$/, "");
  if (normalized !== expectedRepo) problems.push(`package.json repository ${rawRepo} does not match ${expectedRepo}`);
}

// The plugin and marketplace manifests carry their own version; keep them in step
// with the package so an install never advertises a different release.
const pluginPath = path.join(root, ".claude-plugin", "plugin.json");
if (!fs.existsSync(pluginPath)) {
  problems.push(`.claude-plugin/plugin.json is missing; cannot verify the plugin version`);
} else {
  try {
    const plugin = JSON.parse(fs.readFileSync(pluginPath, "utf8"));
    if (plugin.version && plugin.version !== pkg.version) {
      problems.push(`.claude-plugin/plugin.json version ${plugin.version} does not match package version ${pkg.version}`);
    }
  } catch (err) {
    problems.push(`.claude-plugin/plugin.json is not valid JSON: ${err.message}`);
  }
}
const marketplacePath = path.join(root, ".claude-plugin", "marketplace.json");
if (fs.existsSync(marketplacePath)) {
  try {
    const marketplace = JSON.parse(fs.readFileSync(marketplacePath, "utf8"));
    const versions = [marketplace.version, ...(marketplace.plugins || []).map((entry) => entry?.version)];
    for (const version of versions) {
      if (version && version !== pkg.version) {
        problems.push(`.claude-plugin/marketplace.json version ${version} does not match package version ${pkg.version}`);
      }
    }
  } catch (err) {
    problems.push(`.claude-plugin/marketplace.json is not valid JSON: ${err.message}`);
  }
}

if (problems.length) {
  for (const p of problems) console.error(`release: ${p}`);
  process.exit(1);
}
console.log(`release: ${tag} matches package ${pkg.version} and repository ${expectedRepo}`);
