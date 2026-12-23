import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

// One source of truth: the version published in package.json.
export const VERSION = require("../package.json").version;
