import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AgentVideoRuntime } from "@framekit/runtime";
import { InMemoryEditorAdapter } from "@framekit/testkit";
import { createMcpServer } from "../../../apps/mcp-server/src/server.js";
import { CLI_COMMANDS, formatCliHelp } from "../../../apps/cli/src/main.js";
import {
  buildExampleCall,
  checkReferenceDocs,
  extractInputParameters,
  extractMcpToolDefinitions,
  groupMcpTools,
  renderCliReferenceMdx,
  renderMcpToolsMdx,
  toolAnchor,
  writeReferenceDocs,
  type McpToolDocDefinition,
} from "../../../scripts/generate-reference-docs.js";

async function listLiveMcpTools(): Promise<Array<{ name: string; description?: string; inputSchema: Record<string, unknown> }>> {
  const runtime = new AgentVideoRuntime(new InMemoryEditorAdapter({
    projectId: "docs-ref-project",
    projectName: "Docs Reference",
    timelineId: "docs-ref-timeline",
    timelineName: "Main",
    clips: [],
  }));
  const server = createMcpServer(runtime);
  const client = new Client({ name: "docs-ref-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    return tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema as Record<string, unknown>,
    }));
  } finally {
    await client.close();
    await server.close();
  }
}

describe("reference docs generator (#801)", () => {
  it("extracts every MCP tool exposed by the live server without executing tools", async () => {
    const liveTools = await listLiveMcpTools();
    const extracted = await extractMcpToolDefinitions();

    assert.equal(extracted.length, liveTools.length);
    assert.ok(extracted.length >= 136, `expected at least 136 tools, got ${extracted.length}`);
    assert.deepEqual(
      extracted.map((tool) => tool.name),
      liveTools.map((tool) => tool.name).sort((a, b) => a.localeCompare(b)),
    );
  });

  it("extracts input parameter tables and builds minimal example calls from JSON schemas", () => {
    const schema = {
      type: "object",
      required: ["projectId", "mode"],
      properties: {
        projectId: { type: "string", description: "Target project identifier." },
        mode: { type: "string", enum: ["preview", "apply"], description: "Execution mode." },
        limit: { type: "integer", description: "Maximum number of items." },
        tags: { type: "array", items: { type: "string" }, description: "Optional filter tags." },
        options: {
          type: "object",
          properties: {
            dryRun: { type: "boolean" },
          },
          description: "Additional options.",
        },
      },
    };

    const params = extractInputParameters(schema);
    assert.deepEqual(
      params.map((p) => ({ name: p.name, type: p.type, required: p.required })),
      [
        { name: "projectId", type: "string", required: true },
        { name: "mode", type: '"preview" | "apply"', required: true },
        { name: "limit", type: "integer", required: false },
        { name: "tags", type: "string[]", required: false },
        { name: "options", type: "object", required: false },
      ],
    );

    const example = buildExampleCall({
      name: "demo.action",
      description: "Run a demo action.",
      inputSchema: schema,
    });
    assert.deepEqual(example, {
      tool: "demo.action",
      arguments: {
        projectId: "<projectId>",
        mode: "preview",
      },
    });
  });

  it("renders grouped MCP Tools MDX with anchors, inputs, examples, and required cross-links", () => {
    const tools: McpToolDocDefinition[] = [
      {
        name: "connection.status",
        description: "Inspect editor connection readiness.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "headless.project.create",
        description: "Create a headless project with <custom> {metadata}.",
        inputSchema: {
          type: "object",
          required: ["name"],
          properties: {
            name: { type: "string", description: "Project display name." },
          },
        },
      },
    ];

    const groups = groupMcpTools(tools);
    assert.deepEqual(groups.map((group) => group.key), ["connection", "headless"]);

    const mdx = renderMcpToolsMdx(tools, "en");
    assert.match(mdx, /2 tools/);
    assert.match(mdx, /\/en\/docs\/editing-capabilities\//);
    assert.match(mdx, /\/en\/docs\/headless-editing\//);
    assert.match(mdx, /\/en\/docs\/final-cut-pro\//);
    assert.match(mdx, new RegExp(`#${toolAnchor("connection.status")}`));
    assert.match(mdx, new RegExp(`#${toolAnchor("headless.project.create")}`));
    assert.match(mdx, /### `connection\.status`/);
    assert.match(mdx, /### `headless\.project\.create`/);
    assert.match(mdx, /Project display name\./);
    assert.match(mdx, /"tool": "headless\.project\.create"/);
    // MDX-unsafe raw angle brackets / braces outside code must be escaped.
    assert.doesNotMatch(mdx, /with <custom> \{metadata\}/);
  });

  it("renders CLI reference MDX from CLI_COMMANDS and keeps formatCliHelp aligned", () => {
    const helpText = formatCliHelp();
    assert.match(helpText, /framekit export folder/);
    assert.match(helpText, /framekit connect finalcut/);
    assert.match(helpText, /framekit doctor runtime/);
    assert.match(helpText, /framekit support report/);
    assert.match(helpText, /framekit doctor finalcut/);
    assert.match(helpText, /framekit doctor dev/);
    assert.match(helpText, /framekit mcp/);

    const mdx = renderCliReferenceMdx(CLI_COMMANDS, "en");
    for (const command of CLI_COMMANDS) {
      assert.ok(mdx.includes(command.usage), `expected CLI reference to include ${command.usage}`);
    }
  });

  it("detects stale or drifted reference docs when a tool is added or renamed", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "framekit-ref-docs-"));
    try {
      await mkdir(join(tempRoot, "apps/docs/content/docs/en"), { recursive: true });
      await mkdir(join(tempRoot, "apps/docs/content/docs/ja"), { recursive: true });

      const baseTools: McpToolDocDefinition[] = [
        {
          name: "connection.status",
          description: "Inspect connection status.",
          inputSchema: { type: "object", properties: {} },
        },
      ];
      await writeReferenceDocs(tempRoot, { tools: baseTools, commands: CLI_COMMANDS });

      const cleanCheck = await checkReferenceDocs(tempRoot, { tools: baseTools, commands: CLI_COMMANDS });
      assert.equal(cleanCheck.ok, true);
      assert.deepEqual(cleanCheck.errors, []);

      // Simulate adding a new tool without regenerating docs.
      const addedTools: McpToolDocDefinition[] = [
        ...baseTools,
        {
          name: "editor.inspect",
          description: "Inspect editor capabilities.",
          inputSchema: { type: "object", properties: {} },
        },
      ];
      const addedCheck = await checkReferenceDocs(tempRoot, { tools: addedTools, commands: CLI_COMMANDS });
      assert.equal(addedCheck.ok, false);
      assert.ok(addedCheck.errors.some((error) => error.includes("mcp-tools.mdx")));

      // Simulate renaming a tool without regenerating docs.
      const renamedTools: McpToolDocDefinition[] = [
        {
          name: "connection.health",
          description: "Inspect connection status.",
          inputSchema: { type: "object", properties: {} },
        },
      ];
      const renamedCheck = await checkReferenceDocs(tempRoot, { tools: renamedTools, commands: CLI_COMMANDS });
      assert.equal(renamedCheck.ok, false);
      assert.ok(renamedCheck.errors.some((error) => error.includes("mcp-tools.mdx")));

      // Simulate manual drift in CLI reference.
      await writeFile(join(tempRoot, "apps/docs/content/docs/en/cli.mdx"), "# Stale CLI\n", "utf8");
      const staleCliCheck = await checkReferenceDocs(tempRoot, { tools: baseTools, commands: CLI_COMMANDS });
      assert.equal(staleCliCheck.ok, false);
      assert.ok(staleCliCheck.errors.some((error) => error.includes("cli.mdx")));
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("committed reference docs match the live server tool registry and CLI definitions", async () => {
    const repoRoot = join(import.meta.dirname, "../../..");
    const check = await checkReferenceDocs(repoRoot);
    assert.equal(check.ok, true, check.errors.join("\n"));

    const enMcp = await readFile(join(repoRoot, "apps/docs/content/docs/en/mcp-tools.mdx"), "utf8");
    const liveTools = await listLiveMcpTools();
    for (const tool of liveTools) {
      assert.ok(enMcp.includes(`### \`${tool.name}\``), `missing section for tool ${tool.name}`);
    }
  });
});

it("documents guided rough-cut examples and shared approval requirements", async () => {
  const tools = await extractMcpToolDefinitions();
  const preview = tools.find(tool => tool.name === "headless.rough-cut.preview")!;
  const execute = tools.find(tool => tool.name === "headless.rough-cut.execute")!;
  assert.deepEqual(Object.keys(buildExampleCall(preview).arguments), ["guided"]);
  const status = tools.find(tool => tool.name === "connection.status")!;
  assert.deepEqual(buildExampleCall(status).arguments, { runtimeOnly: true });
  for (const locale of ["en", "ja"] as const) {
    const rendered = renderMcpToolsMdx([preview, status], locale);
    for (const token of ["runtimeOnly", "outputIntent.render", "targetLibraryPath", "planDigest", "storyboardCursor"]) {
      assert.ok(rendered.includes(token), token);
    }
  }
  const planner = tools.find(tool => tool.name === "rough-cut.plan")!;
  const example = buildExampleCall(planner);
  assert.ok(example.arguments.projectId);
  const { frameReviewSchema } = await import("../../../apps/mcp-server/src/frame-review.js");
  assert.deepEqual(frameReviewSchema.parse(example.arguments.frameReview).actions, ["grind", "pour"]);
  for (const locale of ["en", "ja"] as const) {
    const page = renderMcpToolsMdx([preview, planner], locale);
    for (const token of ["lastVerifiedStage", "guidedPlanDigest", "mp4-fcpxml", "manual", "optionalActions", "excludedLabels", "maxShots", "durationMet", "sourceMotion", "indexOnly", "positions", "candidateId", "indexId", "storyboardCursor", "targetSeconds", "observation", "observations", "batchId", "reviewProposal", "frameReview", "nextCursor"]) {
      assert.ok(page.includes(token), token);
    }
  }
  assert.deepEqual(Object.keys(buildExampleCall(execute).arguments).sort(), ["approved", "planDigest"]);
  assert.deepEqual(extractInputParameters(execute.inputSchema).filter(p => p.required).map(p => p.name).sort(), ["approved", "planDigest"]);
});

it("generates redacted delivery guidance in both locales", async () => {
  const tools = await extractMcpToolDefinitions();
  for (const locale of ["en", "ja"] as const) {
    const page = renderMcpToolsMdx(tools, locale);
    assert.match(page, /framekit\/delivery/);
    assert.match(page, /"retryScope": "observation-only"/);
    assert.match(page, /"retryScope": "same-job-after-gates"/);
    assert.ok(page.includes('"retryScope": "same-job-open-and-verify"'));
  }
});

it("publishes matching advisory workflow examples for disconnected, partial and ready clients", async () => {
  const tools = await extractMcpToolDefinitions();
  for (const locale of ["en", "ja"] as const) {
    const content = renderMcpToolsMdx(tools, locale);
    const examples = [...content.matchAll(/```json\n([\s\S]*?)\n```/g)]
      .map(match => JSON.parse(match[1]!)).filter(example => example.workflowCapabilities);
    assert.deepEqual(examples.map(example => example.scenario), ["disconnected", "partial", "ready"]);
    assert.deepEqual(examples.map(example => example.workflowCapabilities.operations.import.status), ["blocked", "unknown", "ready"]);
    for (const example of examples) {
      assert.equal(example.workflowCapabilities.advisory, true);
      assert.deepEqual(Object.keys(example.workflowCapabilities.operations).sort(),
        ["import", "jobInspection", "nativeEditing", "planning", "recoveryInspection", "render", "search", "xmlGeneration", "xmlValidation"]);
    }
  }
});

it("documents installed delivery calls in both locales", async () => {
  const tools = await extractMcpToolDefinitions();
  for (const locale of ["en", "ja"] as const) {
    const content = renderMcpToolsMdx(tools, locale);
    const calls = [...content.matchAll(/```json\n([\s\S]*?)\n```/g)]
      .map(match => JSON.parse(match[1]!)).filter(example => example.tool === "connection.delivery");
    assert.deepEqual(calls.map(call => call.arguments), [
      {}, { action: "change", destination: "final-cut", remember: true },
      { destination: "mp4", projectDestination: "mp4-fcpxml" }, { action: "reset" },
    ]);
  }
});
