import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PACKAGES } from "./version.mjs";

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;

function usage() {
  console.error(`Usage: npm run release -- <patch|minor|major|X.Y.Z> [options]

Options:
  --dry-run        Print the computed version and plan without modifying files
  --skip-tests     Skip npm test (still runs release:check, build, and typecheck)
  --push           Push main and the vX.Y.Z tag to origin
  --publish-gh     Push and create a published GitHub Release (triggers npm publish workflow)
  --message <msg>  Custom commit subject suffix (default: "vX.Y.Z")
  --allow-branch   Allow running outside main (not recommended for npm releases)`);
}

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { stdio: "inherit", ...opts });
}

function capture(cmd, args) {
  return execFileSync(cmd, args, { encoding: "utf8" }).trim();
}

function bumpVersion(current, spec) {
  if (SEMVER_RE.test(spec)) return spec;
  const match = current.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) throw new Error(`Cannot parse current version: ${current}`);
  let [, major, minor, patch] = match.map(Number);
  if (spec === "patch") patch += 1;
  else if (spec === "minor") { minor += 1; patch = 0; }
  else if (spec === "major") { major += 1; minor = 0; patch = 0; }
  else throw new Error(`Invalid bump or semver: ${spec}`);
  return `${major}.${minor}.${patch}`;
}

const argv = process.argv.slice(2);
let spec;
let dryRun = false;
let skipTests = false;
let push = false;
let publishGh = false;
let allowBranch = false;
let customMessage;

for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === "--dry-run") dryRun = true;
  else if (arg === "--skip-tests") skipTests = true;
  else if (arg === "--push") push = true;
  else if (arg === "--publish-gh") { publishGh = true; push = true; }
  else if (arg === "--allow-branch") allowBranch = true;
  else if (arg === "--message") {
    customMessage = argv[++i];
    if (!customMessage) { usage(); process.exit(1); }
  } else if (arg === "-h" || arg === "--help") {
    usage();
    process.exit(0);
  } else if (!arg.startsWith("-") && !spec) {
    spec = arg;
  } else {
    console.error(`Unknown argument: ${arg}`);
    usage();
    process.exit(1);
  }
}

if (!spec) {
  usage();
  process.exit(1);
}

const rootPkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
const currentVersion = rootPkg.version;
const nextVersion = bumpVersion(currentVersion, spec);
const tag = `v${nextVersion}`;

if (nextVersion === currentVersion) {
  console.error(`Target version ${nextVersion} is identical to current version ${currentVersion}.`);
  process.exit(1);
}

const branch = capture("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
if (!allowBranch && branch !== "main") {
  console.error(`Refusing to release from branch "${branch}" (expected "main"; pass --allow-branch to override).`);
  process.exit(1);
}

const dirty = capture("git", ["status", "--porcelain"]);
if (dirty) {
  console.error("Working tree is not clean. Commit or stash changes before running release.");
  process.exit(1);
}

const existingTag = capture("git", ["tag", "-l", tag]);
if (existingTag === tag) {
  console.error(`Git tag ${tag} already exists locally.`);
  process.exit(1);
}

const commitTitle = customMessage ? `${tag}: ${customMessage}` : `release: ${tag}`;
const filesToStage = [
  "package.json",
  ...(fs.existsSync("package-lock.json") ? ["package-lock.json"] : []),
  ...PACKAGES.filter(({ dir }) => dir !== ".").map(({ dir }) => path.posix.join(dir, "package.json")),
  ...PACKAGES.filter(({ manifest }) => Boolean(manifest)).map(({ manifest }) => manifest),
];

console.log(`Release plan: ${currentVersion} -> ${nextVersion} (${tag}) on branch ${branch}`);
console.log(`Commit: ${commitTitle}`);
console.log(`Files: ${filesToStage.length} manifests + lockfile`);
console.log(`Checks: release:check, build, typecheck${skipTests ? " (skipping npm test)" : ", test"}`);
console.log(`Publish: push=${push}, gh-release=${publishGh}`);

if (dryRun) {
  console.log("[dry-run] No files modified.");
  process.exit(0);
}

if (push) {
  const remoteTag = capture("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`]);
  if (remoteTag) {
    console.error(`Git tag ${tag} already exists on origin.`);
    process.exit(1);
  }
}

run("node", ["scripts/version.mjs", nextVersion]);
run("node", ["scripts/check-release-version.mjs"], { env: { ...process.env, RELEASE_TAG: tag } });
run("npm", ["run", "build"]);
run("npm", ["run", "typecheck"]);
if (!skipTests) {
  run("npm", ["test"]);
}

run("git", ["add", "--", ...filesToStage]);
run("git", ["commit", "-m", commitTitle]);
run("git", ["tag", "-a", tag, "-m", commitTitle]);

if (push) {
  run("git", ["push", "origin", branch, tag]);
}

if (publishGh) {
  run("gh", ["release", "create", tag, "--title", tag, "--generate-notes"]);
  console.log(`Published GitHub Release ${tag}. Monitor npm publish workflow with: gh run list --workflow=release.yml`);
} else if (!push) {
  console.log(`\nCreated commit and tag ${tag} locally. Next steps:`);
  console.log(`  git push origin ${branch} ${tag}`);
  console.log(`  gh release create ${tag} --title "${tag}" --generate-notes`);
} else {
  console.log(`\nPushed ${branch} and ${tag}. To publish to npm, run:`);
  console.log(`  gh release create ${tag} --title "${tag}" --generate-notes`);
}
