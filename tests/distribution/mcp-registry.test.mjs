import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { candidate, checkListing, checkOwnership, commandFor } from "../../scripts/mcp-registry.mjs";

const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url)));
const published = {
  ...manifest, version: "1.2.3", bin: { framekit: "bin/framekit.mjs" },
  repository: { url: "git+https://github.com/morshoto/framekit.git" },
};

test("the distributable declares the GitHub namespace", () => {
  assert.equal(manifest.mcpName, "io.github.morshoto/framekit");
  checkOwnership(published);
  for (const mcpName of [undefined, "io.github.other/framekit"]) {
    assert.throws(() => checkOwnership({ ...published, mcpName }), /mcpName/);
  }
});

test("only exact public npm identity and executable produce the headless command", () => {
  const record = candidate(published, "1.2.3");
  assert.deepEqual(commandFor(record), ["npx", "-y", "@morshoto/framekit@1.2.3", "mcp", "--headless"]);
  for (const change of [
    { name: "framekit" }, { version: "1.2.2" }, { bin: { framekit: "other" } },
    { repository: { url: "https://github.com/other/framekit.git" } },
    { mcpName: "io.github.other/framekit" },
  ]) assert.throws(() => candidate({ ...published, ...change }, "1.2.3"));
  assert.throws(() => candidate(published, "latest"));
});

test("public lookup must be active, latest and match npm and the complete invocation", () => {
  const expected = candidate(published, "1.2.3");
  const entry = () => ({
    server: structuredClone(expected),
    _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true } },
  });
  checkListing(entry(), expected);
  for (const mutate of [
    e => e.server.version = "1.2.2",
    e => e.server.name = "io.github.other/framekit",
    e => e.server.packages[0].version = "1.2.2",
    e => e.server.packages[0].packageArguments.pop(),
    e => e.server.packages[0].runtimeArguments = [{ type: "positional", value: "--other" }],
    e => e.server.packages[0].transport.type = "http",
    e => e._meta["io.modelcontextprotocol.registry/official"].status = "deleted",
    e => e._meta["io.modelcontextprotocol.registry/official"].isLatest = false,
  ]) {
    const changed = entry();
    mutate(changed);
    assert.throws(() => checkListing(changed, expected));
  }
});

test("published install guidance ties the canonical release to npm and the peeled tag", async () => {
  const { publishedCommand } = await import("../../scripts/verify-published-install.mjs");
  const sha = "a".repeat(40);
  const tag = "v0.3.5";
  const { artifactNotesFor } = await import("../../.github/release/scope.mjs");
  const release = { id: 123, name: tag, tag_name: tag, draft: false, prerelease: false, target_commitish: sha, assets: [],
    body: `<!-- Framekit formatted release notes -->\n\n## Summary\n\n${artifactNotesFor(tag)}\n\n## Changelog\n` };
  const version = tag.slice(1);
  const pkg = { ...published, version, gitHead: sha, dist: { integrity: "sha512-" + "a".repeat(86) + "==",
    attestations: { provenance: { predicateType: "https://slsa.dev/provenance/v1" } } } };
  const registry = { name: pkg.name, "dist-tags": { latest: version }, versions: { [version]: pkg } };
  const evidence = { release, latest: release, sha, original: { ...manifest, version }, registry };
  assert.equal(publishedCommand(evidence), `npx -y ${manifest.name}@${version} mcp --headless`);
  for (const change of [
    { latest: { ...release, id: 124 } }, { latest: { ...release, tag_name: "temporary" } },
    { sha: "b".repeat(40) }, { release: { ...release, draft: true } },
    { original: { ...manifest, version: "0.3.3" } },
    { registry: { ...registry, "dist-tags": { latest: "0.3.3" } } },
    { registry: { ...registry, versions: { [version]: { ...pkg, gitHead: "b".repeat(40) } } } },
    { registry: { ...registry, versions: { [version]: { ...pkg, dist: {} } } } },
  ]) assert.throws(() => publishedCommand({ ...evidence, ...change }));
});

test("English and Japanese install commands agree across the README, guide and portal", async () => {
  const { checkInstallPages, readInstallPages } = await import("../../scripts/verify-published-install.mjs");
  const pages = await readInstallPages();
  const command = checkInstallPages(pages);
  const stale = new Map([...pages].map(([file, source]) => [file, source.replace(command, command.replace(/@\d+\.\d+\.\d+ /, "@0.0.1 "))]));
  assert.throws(() => checkInstallPages(stale), /install command/);
  for (const [file, source] of pages) {
    const wrongSummary = source.replace(/v\d+\.\d+\.\d+(?=[^`]*```sh\r?\nnpx )/, "v0.0.1");
    assert.throws(() => checkInstallPages(new Map(pages).set(file, wrongSummary), command), /install command/);
    for (const replacement of ["", command.replace("--headless", "--live"), command.replace(/@\d+\.\d+\.\d+ /, "@latest ")]) {
      const changed = new Map(pages).set(file, source.replace(command, replacement));
      assert.throws(() => checkInstallPages(changed, command), /install command/);
    }
  }
});
