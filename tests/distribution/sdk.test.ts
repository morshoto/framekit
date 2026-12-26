import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { discover, SdkError } from "../../packages/sdk/src/index.js";

const exec = promisify(execFile);
const name = "headless.edit.preview";
const manifest = { apiVersion: 1, id: "test", requires: [name] } as const;
const inputSchema = { type: "object", properties: {
  projectId: { type: "string" }, sequenceId: { type: "string" }, operations: { type: "array" },
  expectedRevision: { type: "object", required: ["id", "sequence", "timestamp"],
    properties: { id: { type: "string" }, sequence: { type: "integer" }, timestamp: { type: "string" } } },
}, required: ["projectId", "sequenceId", "expectedRevision", "operations"] };

test("reject unsupported contracts before any tool call", async () => {
  const calls: string[] = [];
  const failure = { isError: true, content: [{ type: "text", text: "stale revision" }] };
  function client(version = "0.3.5", tools = [{ name, inputSchema }]) {
    return {
      getServerVersion: () => ({ name: "framekit", version }),
      listTools: async () => ({ tools }),
      callTool: async (request: { name: string }) => { calls.push(request.name); return failure; },
    };
  }
  for (const version of ["0.3.3", "0.4.0", "0.3.5-beta", "0.3.04", "unknown"]) {
    await assert.rejects(discover(client(version), manifest), { code: "UNSUPPORTED_VERSION" });
  }
  const { properties } = inputSchema;
  const revision = properties.expectedRevision;
  const incompatible = [
    { ...inputSchema, allOf: [false] },
    { ...inputSchema, properties: { ...properties, projectId: { type: "string", maxLength: 0 } } },
    { ...inputSchema, properties: { ...properties, expectedRevision: { ...revision, additionalProperties: false,
      properties: { ...revision.properties, sequence: { type: "integer", maximum: -1 } } } } },
    { ...inputSchema, properties: { ...properties, expectedRevision: { ...revision, not: {} } } },
    { ...inputSchema, required: ["projectId"] },
    { ...inputSchema, properties: { ...properties, operations: { type: "string" } } },
    { ...inputSchema, properties: { ...properties,
      expectedRevision: { ...properties.expectedRevision, required: ["digest"] } } },
  ];
  for (const tools of [[], ...incompatible.map(inputSchema => [{ name, inputSchema }])]) {
    await assert.rejects(discover(client("0.3.4", tools), manifest), { code: "MISSING_CAPABILITY" });
  }
  await assert.rejects(discover(client(), { ...manifest, apiVersion: 2 }), { code: "UNSUPPORTED_VERSION" });
  await assert.rejects(discover(client(), { ...manifest, requires: ["headless.edit.execute"] }), { code: "MISSING_CAPABILITY" });
  const sdk = await discover(client(), manifest);
  await assert.rejects(sdk.preview({} as never), { code: "INVALID_REQUEST" });
  assert.deepEqual(calls, []);
  const target = { projectId: "demo", sequenceId: "main", expectedRevision: { id: "r", sequence: 0, timestamp: "2026-01-01T00:00:00Z" } };
  await assert.rejects(sdk.preview({ ...target, operations: [{ type: "execute" }] } as never), { code: "INVALID_REQUEST" });
  assert.deepEqual(calls, []);
  await assert.rejects(sdk.preview({ ...target, operations: [{ type: "add-title", title: {
    id: "title", text: "Demo", startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" }, lane: 1,
  } }] }), error => error instanceof SdkError && error.code === "TOOL_ERROR" && error.cause === failure);
  assert.deepEqual(calls, [name]);
});

test("reject restrictive operation schemas during discovery", async () => {
  let calls = 0;
  for (const constraint of [{ items: { type: "string" } }, { maxItems: 0 }, { items: false },
    { minItems: 2 }, { prefixItems: [false] }, { contains: { type: "number" } }]) {
    const properties = { ...inputSchema.properties, operations: { type: "array", ...constraint } };
    const client = {
      getServerVersion: () => ({ name: "framekit", version: "0.3.4" }),
      listTools: async () => ({ tools: [{ name, inputSchema: { ...inputSchema, properties } }] }),
      callTool: async () => { calls++; },
    };
    await assert.rejects(discover(client, manifest), { code: "MISSING_CAPABILITY" });
  }
  assert.equal(calls, 0);
});

test("packed SDK runs a clean external plugin without changing the headless project", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "framekit-sdk-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { stdout } = await exec("npm", ["pack", "--json", "--pack-destination", cwd], { cwd: resolve("packages/sdk") });
  const [pack] = JSON.parse(stdout);
  assert.deepEqual(pack.files.map((file: { path: string }) => file.path).sort(),
    ["LICENSE", "NOTICE", "dist/index.d.ts", "dist/index.js", "package.json"]);
  await cp("examples/sdk-preview", cwd, { recursive: true });
  await writeFile(join(cwd, "package.json"), '{"type":"module","private":true}');
  await exec("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", pack.filename, "@modelcontextprotocol/sdk@1.32.2"], { cwd });
  const root = join(cwd, "node_modules/@morshoto/framekit-sdk");
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  assert.equal(pkg.license, "Apache-2.0");
  for (const key of ["dependencies", "optionalDependencies", "peerDependencies", "bundledDependencies"]) assert.equal(pkg[key], undefined);
  for (const path of ["dist/index.js", "dist/index.d.ts"]) {
    assert.doesNotMatch(await readFile(join(root, path), "utf8"), /@framekit\/|@morshoto\/framekit|\brequire\(|\bimport\b/);
  }
  assert.match(await readFile(join(root, "NOTICE"), "utf8"), /Apache-2.0/);
  assert.match(await readFile(join(root, "LICENSE"), "utf8"), /END OF TERMS AND CONDITIONS/);
  assert.match(await readFile(join(cwd, "LICENSE"), "utf8"), /Permission is hereby granted/);
  await exec(resolve("node_modules/.bin/tsc"), ["--strict", "--skipLibCheck", "--module", "nodenext", "--target", "es2022", "plugin.ts"], { cwd });
  const run = (version: string) => exec(process.execPath, ["run.mjs", resolve("bin/framekit.mjs"), version], { cwd });
  await assert.rejects(run("2"), /UNSUPPORTED_VERSION/);
  assert.match((await run("1")).stdout, /Preview verified.*unchanged/);
});
