/**
 * Assert the packed tarball contains what a user needs and nothing else.
 *
 * The tarball is the only artefact anyone installs, so a missing entry file or a
 * stray test is a failure tests cannot catch. Reads `npm pack --dry-run --json`
 * rather than a hand-kept file list, so the check cannot drift from package.json.
 */
import { execFileSync } from "node:child_process";

const REQUIRED = [
  "package.json",
  "README.md",
  "LICENSE",
  "CHANGELOG.md",
  // Both entries: the library a caller imports, and the file `pi.extensions` points at. A tarball
  // missing the extension entry installs cleanly and adds no tool, which is the failure this
  // script exists to catch.
  "dist/index.js",
  "dist/index.d.ts",
  "dist/extension.js",
];
const FORBIDDEN = [
  /^test\//,
  /^src\//,
  /^scripts\//,
  /node_modules\//,
  /^\.github\//,
  /\.tsbuildinfo$/,
];

interface PackResult {
  files: Array<{ path: string }>;
}

function isPackResult(value: unknown): value is PackResult {
  if (typeof value !== "object" || value === null) return false;
  const files: unknown = (value as { files?: unknown }).files;
  return (
    Array.isArray(files) &&
    files.every((f: unknown) => typeof f === "object" && f !== null)
  );
}

/** npm <12 returns an array; npm >=12 returns an object keyed by package name. */
function firstPackResult(parsed: unknown): PackResult | undefined {
  const candidates: unknown[] = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" && parsed !== null
      ? Object.values(parsed)
      : [];
  return candidates.find(isPackResult);
}

const raw = execFileSync("npm", ["pack", "--dry-run", "--json"], {
  encoding: "utf8",
});
const entry = firstPackResult(JSON.parse(raw));
if (!entry) {
  console.error("package:verify: npm pack returned no package");
  process.exit(1);
}
const files = entry.files.map((f) => f.path);

const missing = REQUIRED.filter((r) => !files.includes(r));
const forbidden = files.filter((p) => FORBIDDEN.some((re) => re.test(p)));

if (missing.length > 0)
  console.error(`package:verify: missing ${missing.join(", ")}`);
if (forbidden.length > 0)
  console.error(`package:verify: unexpected ${forbidden.join(", ")}`);

if (missing.length > 0 || forbidden.length > 0) process.exit(1);
console.log(
  `package:verify: ${files.length} files, entry present, no sources or tests`,
);
