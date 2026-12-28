import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertMcpServerVersion } from "./mcp-version.mjs";

const local = JSON.parse(await readFile(new URL("../package.json", import.meta.url)));
const schema = "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json";
const repo = local.repository.url.replace(/\.git$/, "");
const registry = "https://registry.modelcontextprotocol.io/v0.1/servers";
const lookup = registry + "/" + encodeURIComponent(local.mcpName) + "/versions/latest";

export function checkOwnership(pkg) {
  assert.equal(pkg.mcpName, local.mcpName, "Published npm mcpName must match the GitHub identity");
}

export function candidate(pkg, version) {
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(pkg.name, local.name);
  assert.equal(pkg.version, version, "Requested version must be npm latest");
  assert.equal(pkg.repository.url.replace(/^git\+/, "").replace(/\.git$/, ""), repo);
  assert.deepEqual(pkg.bin, { framekit: local.bin.framekit.replace(/^\.\//, "") });
  if (pkg.mcpName !== undefined) checkOwnership(pkg);
  return {
    $schema: schema,
    name: local.mcpName,
    description: "Headless video editing with Framekit. Uses local project files and media.",
    repository: { url: repo, source: "github" },
    version,
    packages: [{
      registryType: "npm", registryBaseUrl: "https://registry.npmjs.org",
      identifier: pkg.name, version, transport: { type: "stdio" },
      packageArguments: ["mcp", "--headless"].map(value => ({ type: "positional", value })),
    }],
  };
}

export function commandFor({ packages: [pkg] }) {
  return ["npx", "-y", pkg.identifier + "@" + pkg.version, ...pkg.packageArguments.map(arg => arg.value)];
}

export function checkListing(entry, expected) {
  const status = entry._meta["io.modelcontextprotocol.registry/official"];
  assert.equal(status.status, "active");
  assert.equal(status.isLatest, true);
  assert.deepEqual(entry.server, expected);
}

async function get(url, allowMissing = false) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (allowMissing && response.status === 404) return null;
  if (!response.ok) throw new Error(url + " returned " + response.status);
  return response.json();
}

async function smoke(record) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const cwd = await mkdtemp(join(tmpdir(), "framekit-registry-"));
  const client = new Client({ name: "registry-check", version: "1.0.0" });
  try {
    const command = commandFor(record);
    const transport = new StdioClientTransport({
      command: "env", cwd, stderr: "ignore",
      args: ["-i", "HOME=" + cwd, "PATH=" + process.env.PATH, "npm_config_cache=" + join(cwd, "cache"),
        "npm_config_registry=https://registry.npmjs.org", ...command],
    });
    await client.connect(transport, { timeout: 120000 });
    const version = assertMcpServerVersion(client.getServerVersion()?.version, record.version);
    const { tools } = await client.listTools();
    assert.ok(tools.some(tool => tool.name === "headless.project.create"));
    console.log(JSON.stringify({ command, initialize: version, tools: tools.length }));
  } finally {
    await client.close();
    await rm(cwd, { recursive: true, force: true });
  }
}

async function main(version, mode) {
  const { default: Ajv } = await import("ajv");
  assert.ok(["check", "prepare", "verify"].includes(mode), "Use VERSION check|prepare|verify");
  const pkg = await get("https://registry.npmjs.org/" + encodeURIComponent(local.name) + "/latest");
  const record = candidate(pkg, version);
  const validate = new Ajv({ strict: false, validateFormats: false }).compile(await get(schema));
  assert.ok(validate(record), JSON.stringify(validate.errors));
  const existing = await get(lookup, true);
  console.log(JSON.stringify({ schema, lookup, listed: !!existing, ownership: pkg.mcpName === local.mcpName }));
  if (existing) checkListing(existing, record);
  if (mode === "verify") assert.ok(existing, "Public listing unavailable or pending");
  if (mode === "prepare") assert.ok(!existing, "Already listed");
  await smoke(record);
  checkOwnership(pkg);
  if (mode === "prepare") {
    await writeFile("server.json", JSON.stringify(record, null, 2) + "\n", { flag: "wx" });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(...process.argv.slice(2));
}
