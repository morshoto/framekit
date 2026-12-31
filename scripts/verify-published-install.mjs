import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { registryState } from "../.github/release/manual-deploy.mjs";
import { assertArtifactRelease } from "../.github/release/scope.mjs";
import { candidate, commandFor } from "./mcp-registry.mjs";

const pages = ["README.md", "README.ja.md", "docs/getting-started.md",
  "apps/docs/content/docs/en/installation.mdx", "apps/docs/content/docs/ja/installation.mdx"];

export async function readInstallPages() {
  return new Map(await Promise.all(pages.map(async file => [file, await readFile(new URL("../" + file, import.meta.url), "utf8")])));
}

// Keep deterministic documentation checks independent of registry availability.
export function checkInstallPages(files, expected) {
  for (const file of pages) {
    // The separate multi-line Claude registration example follows the plugin's floating version.
    const commands = [...(files.get(file) ?? "").matchAll(/^```sh\r?\n(npx [^\r\n]*@morshoto\/framekit\b[^\r\n]*)\r?\n```$/gm)]
      .map(match => match[1]).filter(line => line.includes(" mcp "));
    expected ??= commands[0];
    if (file.endsWith(".mdx")) {
      const verified = files.get(file)?.match(/^npm install --ignore-scripts --no-audit --no-fund (@morshoto\/framekit@\S+)$/m);
      assert.equal(expected, `npx -y ${verified?.[1]} mcp --headless`, `Verification and install command differ in ${file}`);
    }
    assert.match(expected ?? "", /^npx -y @morshoto\/framekit@\d+\.\d+\.\d+ mcp --headless$/, `Invalid install command in ${file}`);
    assert.deepEqual(commands, [expected], `Expected one matching install command in ${file}`);
    const version = expected.split("@").at(-1).split(" ")[0];
    const intro = files.get(file).split(expected)[0].trimEnd().split(/\r?\n\r?\n/).at(-2);
    assert.equal(intro?.match(/\bv\d+\.\d+\.\d+\b/)?.[0], "v" + version, `Version before install command differs in ${file}`);
  }
  return expected;
}

// Metadata association does not prove signature verification or client startup.
export function publishedCommand({ release, latest, original, sha, registry }) {
  const version = registry["dist-tags"].latest;
  const tag = "v" + version;
  assert.match(sha, /^(?!0{40}$)[a-f0-9]{40}$/);
  assert.equal(original.version, version);
  assert.equal(original.name, registry.name);
  assert.ok(Number.isSafeInteger(release.id) && release.id > 0);
  assert.equal(release.name, tag);
  assert.equal(release.target_commitish, sha);
  assertArtifactRelease(release, true, tag);
  for (const field of ["id", "tag_name", "name", "target_commitish", "draft", "prerelease"]) {
    assert.equal(latest[field], release[field], `GitHub Latest differs from canonical release: ${field}`);
  }
  assert.equal(registryState({ tag, sha }, registry, original), "published");
  return commandFor(candidate(registry.versions[version], version)).join(" ");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const api = endpoint => JSON.parse(execFileSync("gh", ["api", "repos/morshoto/framekit/" + endpoint], { encoding: "utf8" }));
  const latest = api("releases/latest");
  const tag = latest.tag_name;
  assert.match(tag, /^v\d+\.\d+\.\d+$/);
  const release = api("releases/tags/" + tag);
  const ref = api("git/ref/tags/" + tag).object;
  const commit = ref.type === "tag" ? api("git/tags/" + ref.sha).object : ref;
  assert.equal(commit.type, "commit");
  const original = JSON.parse(execFileSync("git", ["show", commit.sha + ":package.json"], { encoding: "utf8" }));
  const response = await fetch("https://registry.npmjs.org/@morshoto%2fframekit", { signal: AbortSignal.timeout(30_000) });
  assert.ok(response.ok, `npm registry returned ${response.status}`);
  const command = publishedCommand({ release, latest, original, sha: commit.sha, registry: await response.json() });
  checkInstallPages(await readInstallPages(), command);
  console.log(JSON.stringify({ tag, commit: commit.sha, releaseId: release.id, command }));
}
