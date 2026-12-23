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

if (problems.length) {
  for (const p of problems) console.error(`release: ${p}`);
  process.exit(1);
}
console.log(`release: ${tag} matches package ${pkg.version} and repository ${expectedRepo}`);
