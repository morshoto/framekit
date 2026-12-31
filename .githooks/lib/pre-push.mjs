import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { assertRepositoryConfig } from "../../scripts/check-git-config.mjs";
import { loadTestSuiteManifest } from "../../scripts/test-suites.mjs";

function changedPaths(updates) {
  const paths = new Set();
  for (const line of updates.trim().split("\n")) {
    const [, local, , remote] = line.split(" ");
    if (/^0+$/.test(local)) continue;
    // New branches and missing remote objects have no reliable local base.
    if (/^0+$/.test(remote)) return null;
    try {
      const diff = execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", remote, local, "--"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      for (const path of diff.split("\0")) if (path) paths.add(path);
    } catch {
      return null;
    }
  }
  return paths;
}

async function affectedUnits(paths) {
  const { tests } = await loadTestSuiteManifest();
  const units = tests.filter(test => test.tags.includes("unit"));
  if (!paths) return units;
  const { FRAMEKIT_PACKAGES: packages, FRAMEKIT_BOUNDARY_POLICY: policy } = await import("../../scripts/boundary-policy.mjs");
  const affected = new Set();
  const selected = new Set();
  for (const path of paths) {
    if (path.endsWith(".md")) continue;
    const test = units.find(test => test.path === path);
    if (test) {
      selected.add(test);
      continue;
    }
    const owner = packages.find(pkg => path.startsWith(pkg.root + "/src/"));
    if (!owner) return units;
    affected.add(owner.id);
  }
  // Visit transitive consumers, including allowed exceptions to package boundaries.
  for (const id of affected) {
    for (const pkg of packages) {
      if (policy.allowedDependencies[pkg.id].includes(id)) affected.add(pkg.id);
    }
    for (const edge of policy.exceptions) {
      if (edge.kind !== "allowed-package-edge" || edge.target !== id) continue;
      const consumer = packages.find(pkg => edge.source.startsWith(pkg.root + "/"));
      if (!consumer) return units;
      affected.add(consumer.id);
    }
  }
  for (const { id, root } of packages) {
    if (!affected.has(id)) continue;
    const matches = units.filter(test => test.dependsOn.some(dir =>
      dir === root || dir.startsWith(root + "/") || root.startsWith(dir + "/")));
    if (!matches.length) return units;
    for (const test of matches) selected.add(test);
  }
  return [...selected];
}

assertRepositoryConfig();
const paths = changedPaths(readFileSync(0, "utf8"));
const tests = await affectedUnits(paths);
if (tests.length) {
  const pinned = JSON.parse(readFileSync("package.json", "utf8")).packageManager;
  if ("pnpm@" + execFileSync("pnpm", ["--version"], { encoding: "utf8" }).trim() !== pinned) {
    throw new Error("Enter the repository's Nix shell to use " + pinned);
  }
  execFileSync("pnpm", ["run", "build", "--incremental", "--tsBuildInfoFile", "dist/hooks.tsbuildinfo"], { stdio: "inherit" });
  execFileSync("pnpm", ["run", "test", "unit", ...tests.flatMap(test => ["--file", test.path])], { stdio: "inherit" });
}
