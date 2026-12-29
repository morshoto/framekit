import { isNativePath } from "./staged-native-changes.mjs";
import { loadTestSuiteManifest, selectTestFiles } from "../../scripts/test-suites.mjs";

export async function selectChanges(changes, full) {
  const all = reason => ({ all: true, docs: true, build: true, boundaries: true, reason });
  if (full) return all("full validation requested");
  const selected = new Set();
  const sources = [];
  let docs = false, prose = false, native = false, manifest;
  for (const { status, path } of changes) {
    if (!["A", "M"].includes(status)) return all(`structural change: ${path}`);
    if (isNativePath(path)) {
      native = true;
    } else if (/^(README|CONTRIBUTING|CHANGELOG)\.md$|^docs\/.+\.md$/.test(path)) {
      prose = true;
    } else if (/^apps\/docs\/(src|content|public|test|stories)\//.test(path)) {
      docs = true;
    } else if (/\.test\.(ts|mjs)$/.test(path)) {
      manifest ??= await loadTestSuiteManifest();
      if (!manifest.tests.some(test => test.path === path)) return all(`unregistered test: ${path}`);
      selected.add(path);
    } else if (path.includes("/src/") && path.endsWith(".ts")) {
      sources.push(path);
    } else {
      return all(`shared or unknown input: ${path}`);
    }
  }

  if (native) {
    manifest ??= await loadTestSuiteManifest();
    const files = selectTestFiles(manifest, "native");
    if (!files.length) return all("no reviewed native tests");
    for (const file of files) selected.add(file);
  }
  let consumers = [];
  if (sources.length) {
    manifest ??= await loadTestSuiteManifest();
    const affected = await affectedTests(sources, manifest.tests);
    if (!affected) return all("unknown package or missing test coverage");
    consumers = affected.packages;
    for (const file of affected.files) selected.add(file);
  }
  const reasons = [
    prose && "Markdown links",
    docs && "Docs site",
    native && "native suite",
    consumers.length && `affected packages: ${consumers.join(", ")}`,
    selected.size && `${selected.size} reviewed test files`,
  ].filter(Boolean);
  return {
    files: [...selected].sort(), docs, prose, boundaries: sources.length > 0,
    build: sources.length > 0 || [...selected].some(file => file.endsWith(".ts")),
    reason: reasons.join(" · ") || "No staged paths",
  };
}

async function affectedTests(paths, tests) {
  const { FRAMEKIT_PACKAGES: packages, FRAMEKIT_BOUNDARY_POLICY: policy } = await import("../../scripts/boundary-policy.mjs");
  const affected = new Set();
  for (const path of paths) {
    const owner = packages.find(pkg => path.startsWith(pkg.root + "/src/"));
    if (!owner) return;
    affected.add(owner.id);
  }
  // A Set iterator also visits newly added consumers, including transitive ones.
  for (const dependency of affected) {
    for (const pkg of packages) {
      if (policy.allowedDependencies[pkg.id].includes(dependency)) affected.add(pkg.id);
    }
    for (const edge of policy.exceptions) {
      if (edge.kind === "allowed-package-edge" && edge.target === dependency) {
        const consumer = packages.find(pkg => edge.source.startsWith(pkg.root + "/"));
        if (!consumer) return;
        affected.add(consumer.id);
      }
    }
  }
  const files = new Set();
  for (const { id, root } of packages) {
    if (!affected.has(id)) continue;
    const matches = tests.filter(test => test.dependsOn.some(dir =>
      dir === root || dir.startsWith(root + "/") || root.startsWith(dir + "/")));
    if (!matches.length) return;
    for (const test of matches) files.add(test.path);
  }
  return { files, packages: [...affected] };
}
