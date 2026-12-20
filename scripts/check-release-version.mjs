import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PACKAGES } from "./version.mjs";

const rootPkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
const expectedVersion = rootPkg.version;
assert.match(expectedVersion, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, `Invalid root version: ${expectedVersion}`);

const releaseTag = process.env.RELEASE_TAG?.trim();
if (releaseTag) {
  assert.equal(releaseTag, `v${expectedVersion}`, `Release tag ${releaseTag} does not match package version v${expectedVersion}`);
}

// Ensure every workspace package under packages/* is registered in scripts/version.mjs PACKAGES.
const listedDirs = new Set(PACKAGES.map(({ dir }) => dir));
if (fs.existsSync("packages")) {
  for (const entry of fs.readdirSync("packages", { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.posix.join("packages", entry.name);
    if (fs.existsSync(path.join(dir, "package.json"))) {
      assert.ok(listedDirs.has(dir), `Workspace ${dir} is missing from PACKAGES in scripts/version.mjs`);
    }
  }
}

for (const { dir, manifest } of PACKAGES) {
  const pkgPath = path.join(dir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  assert.equal(pkg.version, expectedVersion, `${pkgPath} version ${pkg.version} !== ${expectedVersion}`);
  assert.equal(pkg.publishConfig?.access, "public", `${pkgPath} missing publishConfig.access = "public"`);
  assert.ok(pkg.repository?.url, `${pkgPath} missing repository.url`);
  for (const section of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    const deps = pkg[section];
    if (!deps || typeof deps !== "object") continue;
    for (const [depName, depVersion] of Object.entries(deps)) {
      if (depName.startsWith("@unblocklabs/ooda-")) {
        assert.equal(
          depVersion,
          expectedVersion,
          `${pkgPath} ${section}.${depName} pin ${depVersion} !== ${expectedVersion}`,
        );
      }
    }
  }
  if (manifest) {
    const m = JSON.parse(fs.readFileSync(manifest, "utf8"));
    assert.equal(m.version, expectedVersion, `${manifest} version ${m.version} !== ${expectedVersion}`);
  }
}

// Verify package-lock.json matches root and every workspace package version.
if (fs.existsSync("package-lock.json")) {
  const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
  assert.equal(lock.version, expectedVersion, `package-lock.json version ${lock.version} !== ${expectedVersion}`);
  assert.equal(lock.packages?.[""]?.version, expectedVersion, `package-lock.json packages[""].version !== ${expectedVersion}`);
  for (const { dir } of PACKAGES) {
    if (dir === ".") continue;
    const lockEntry = lock.packages?.[dir];
    assert.ok(lockEntry, `package-lock.json missing workspace entry for ${dir}`);
    assert.equal(lockEntry.version, expectedVersion, `package-lock.json packages[${dir}].version ${lockEntry.version} !== ${expectedVersion}`);
  }
}

console.log(`release:check OK — all ${PACKAGES.length} packages, manifests, and package-lock.json synced at v${expectedVersion}`);
