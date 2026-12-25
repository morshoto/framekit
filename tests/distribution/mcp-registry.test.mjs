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
