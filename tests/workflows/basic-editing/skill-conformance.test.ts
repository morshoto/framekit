import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AgentVideoRuntime, type ContextRevision } from "@framekit/runtime";
import { FcpxmlDocumentAdapter, FinalCutLiveAdapter } from "@framekit/final-cut";
import {
  createAddMarkerSkill,
  createFailingVerificationEngine,
  createMetadataOnlyCapabilities,
  createSkillConformanceAdapter,
  runAddMarkerSkillConformance,
} from "@framekit/testkit";
import { createMcpServer } from "../../../apps/mcp-server/src/server.js";

const FCPXML_FIXTURE = `<?xml version="1.0"?><fcpxml version="1.11"><resources><format id="format-main" frameDuration="1/24s" /></resources><library><event><project uid="conformance-project" name="Conformance"><sequence format="format-main" duration="2s"><spine><gap name="Black" offset="0s" duration="2s" /></spine></sequence></project></event></library></fcpxml>`;

function textFrom(value: unknown): string {
  const content = (value as { content?: Array<{ type?: string; text?: string }> }).content;
  assert.equal(content?.[0]?.type, "text");
  return content?.[0]?.text ?? "";
}

async function createFcpxmlAdapter(): Promise<FcpxmlDocumentAdapter> {
  const directory = await mkdtemp(join(tmpdir(), "framekit-skill-conformance-"));
  const path = join(directory, "fixture.fcpxml");
  await writeFile(path, FCPXML_FIXTURE);
  return new FcpxmlDocumentAdapter(path);
}

function createMetadataOnlyLiveAdapter(): FinalCutLiveAdapter {
  const metadataOnly = createMetadataOnlyCapabilities();
  return new FinalCutLiveAdapter({
    request: async (request) => ({
      version: 1,
      id: request.id,
      ok: true,
      result: {
        identity: { name: "Final Cut Pro", version: "test", backend: "workflow-extension-ipc" },
        capabilities: metadataOnly,
      },
    }),
  });
}

async function withMcpClient<T>(runtime: AgentVideoRuntime, fn: (client: Client) => Promise<T>): Promise<T> {
  const server = createMcpServer(runtime);
  const client = new Client({ name: "skill-conformance-mcp", version: "0.0.2" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

test("neutral add-marker Skill passes the complete in-memory conformance lifecycle", async () => {
  const adapter = createSkillConformanceAdapter("conformance-memory");
  const runtime = new AgentVideoRuntime(adapter);
  const result = await runAddMarkerSkillConformance(runtime);
  assert.equal(result.operationType, "add-marker");
  assert.equal(result.status, "VERIFIED");
  assert.equal(result.markerName, "Conformance");
  assert.equal(runtime.getTransaction(result.transactionId).status, "VERIFIED");
});

test("the same add-marker Skill runs through the FCPXML adapter when artifact capabilities match", async () => {
  const adapter = await createFcpxmlAdapter();
  const capabilities = await adapter.getCapabilities();
  assert.equal(capabilities.editor.timelineArtifactWrite, true);
  assert.equal(capabilities.editor.semanticOperations?.["add-marker"], true);
  const runtime = new AgentVideoRuntime(adapter);
  const result = await runAddMarkerSkillConformance(runtime);
  assert.equal(result.operationType, "add-marker");
  assert.equal(result.status, "VERIFIED");
  assert.equal(result.markerName, "Conformance");
  assert.equal(runtime.getTransaction(result.transactionId).status, "VERIFIED");
});

test("expired, reused, unknown, and stale preview tokens are rejected for the fixture Skill", async () => {
  let now = 1_000;
  const adapter = createSkillConformanceAdapter("conformance-tokens");
  const runtime = new AgentVideoRuntime(adapter, { now: () => now, previewTtlMs: 10 });
  runtime.registerSkill(createAddMarkerSkill());
  const before = await runtime.inspectProject();

  await assert.rejects(runtime.executeSkill("skill-preview-unknown"), /SKILL_PREVIEW_TOKEN_INVALID/);

  const expired = await runtime.previewSkill({
    skillId: "fixture.add-marker",
    version: "0.0.2",
    baseRevision: before.revision,
    input: { name: "Expired", start: 0 },
  });
  now = 1_011;
  await assert.rejects(runtime.executeSkill(expired.previewToken), /SKILL_PREVIEW_TOKEN_EXPIRED/);

  now = 2_000;
  const first = await runtime.previewSkill({
    skillId: "fixture.add-marker",
    version: "0.0.2",
    baseRevision: before.revision,
    input: { name: "Once", start: 0.5 },
  });
  const stale = await runtime.previewSkill({
    skillId: "fixture.add-marker",
    version: "0.0.2",
    baseRevision: before.revision,
    input: { name: "Stale", start: 1.5 },
  });
  const executed = await runtime.executeSkill(first.previewToken);
  assert.equal(executed.status, "VERIFIED");

  await assert.rejects(runtime.executeSkill(first.previewToken), /SKILL_PREVIEW_TOKEN_INVALID/);
  await assert.rejects(runtime.executeSkill(stale.previewToken), /STALE_CONTEXT/);
});

test("verification failure rolls back the complete transaction on in-memory and FCPXML adapters", async () => {
  for (const createAdapter of [
    async () => createSkillConformanceAdapter("conformance-rollback"),
    createFcpxmlAdapter,
  ]) {
    const adapter = await createAdapter();
    const runtime = new AgentVideoRuntime(adapter, {
      verificationEngine: createFailingVerificationEngine("forced conformance failure"),
    });
    runtime.registerSkill(createAddMarkerSkill());
    const before = await runtime.inspectProject();
    const preview = await runtime.previewSkill({
      skillId: "fixture.add-marker",
      version: "0.0.2",
      baseRevision: before.revision,
      input: { name: "Rollback", start: 1 },
    });
    const execution = await runtime.executeSkill(preview.previewToken);
    assert.equal(execution.status, "ROLLED_BACK");
    assert.equal(execution.rollback.attempted, true);
    assert.equal(execution.rollback.succeeded, true);
    assert.equal(execution.rollback.transactionIds.length, 1);
    assert.equal(execution.verification?.passed, false);
    assert.deepEqual((await runtime.inspectProject()).timeline.markers, before.timeline.markers);
  }
});

test("Skill handler verification failure rolls back the complete transaction", async () => {
  const adapter = createSkillConformanceAdapter("conformance-handler-rollback");
  const runtime = new AgentVideoRuntime(adapter);
  const baseSkill = createAddMarkerSkill();
  runtime.registerSkill({
    ...baseSkill,
    handler: {
      ...baseSkill.handler,
      verify: () => [{
        name: "marker-policy",
        passed: false,
        status: "failed",
        detail: "handler verification failed",
      }],
    },
  });
  const before = await runtime.inspectProject();
  const preview = await runtime.previewSkill({
    skillId: "fixture.add-marker",
    version: "0.0.2",
    baseRevision: before.revision,
    input: { name: "Handler Rollback", start: 1 },
  });
  const execution = await runtime.executeSkill(preview.previewToken);
  assert.equal(execution.status, "ROLLED_BACK");
  assert.equal(execution.rollback.attempted, true);
  assert.equal(execution.rollback.succeeded, true);
  assert.equal(execution.rollback.transactionIds.length, 1);
  assert.deepEqual((await runtime.inspectProject()).timeline.markers, before.timeline.markers);
});

test("metadata-only live mode reports the fixture Skill as unavailable", async () => {
  const runtime = new AgentVideoRuntime(createMetadataOnlyLiveAdapter());
  runtime.registerSkill(createAddMarkerSkill());
  const inspection = await runtime.inspectSkillAvailability("fixture.add-marker");
  assert.equal(inspection.availability.available, false);
  assert.equal(inspection.availability.context.backend, "workflow-extension-ipc");
  assert.ok(inspection.availability.reasonCodes.length > 0);

  await assert.rejects(
    runtime.previewSkill({
      skillId: "fixture.add-marker",
      version: "0.0.2",
      baseRevision: { id: "rev-0", sequence: 0, timestamp: "2026-01-01T00:00:00.000Z" },
      input: { name: "Blocked", start: 1 },
    }),
    /SKILL_REQUIREMENTS_UNMET/,
  );
});

test("generic MCP release gate exercises discovery, parity, token checks, rollback, and fail-closed live mode", async () => {
  // Steps 1-6: Register, discover via MCP, resolve requirements, preview without mutation,
  // execute with preview token, and verify transaction on both in-memory and FCPXML adapters.
  for (const createAdapter of [
    async () => createSkillConformanceAdapter("conformance-mcp-memory"),
    createFcpxmlAdapter,
  ]) {
    let now = 10_000;
    const runtime = new AgentVideoRuntime(await createAdapter(), { now: () => now, previewTtlMs: 25 });
    runtime.registerSkill(createAddMarkerSkill());

    await withMcpClient(runtime, async (client) => {
      const listed = JSON.parse(textFrom(await client.callTool({ name: "skill.list", arguments: {} }))) as Array<{
        id: string;
        version: string;
        availability: { available: boolean };
      }>;
      const entry = listed.find((skill) => skill.id === "fixture.add-marker");
      assert.equal(entry?.version, "0.0.2");
      assert.equal(entry?.availability.available, true);

      const inspected = JSON.parse(textFrom(await client.callTool({
        name: "skill.inspect",
        arguments: { skill: "fixture.add-marker", version: "0.0.2" },
      }))) as { id: string; version: string; availability: { available: boolean } };
      assert.equal(inspected.id, "fixture.add-marker");
      assert.equal(inspected.availability.available, true);

      const before = JSON.parse(textFrom(await client.callTool({ name: "project.inspect", arguments: {} }))) as {
        revision: ContextRevision;
        timeline: { markers: Array<{ name: string }> };
      };

      const preview = JSON.parse(textFrom(await client.callTool({
        name: "skill.preview",
        arguments: {
          skill: "fixture.add-marker",
          version: "0.0.2",
          arguments: { baseRevision: before.revision, name: "MCP Conformance", start: 1 },
        },
      }))) as { previewToken: string; plan: { operations: Array<{ type: string }> } };
      assert.equal(preview.plan.operations[0]?.type, "add-marker");
      assert.deepEqual(JSON.parse(textFrom(await client.callTool({ name: "project.inspect", arguments: {} }))), before);

      // Prepare an expired token and a stale token before executing the valid preview.
      const stalePreview = JSON.parse(textFrom(await client.callTool({
        name: "skill.preview",
        arguments: {
          skill: "fixture.add-marker",
          version: "0.0.2",
          arguments: { baseRevision: before.revision, name: "Stale", start: 1.5 },
        },
      }))) as { previewToken: string };

      const missingToken = await client.callTool({ name: "skill.execute", arguments: {} });
      assert.equal(missingToken.isError, true);

      const unknownToken = await client.callTool({
        name: "skill.execute",
        arguments: { previewToken: "skill-preview-unknown" },
      });
      assert.equal(unknownToken.isError, true);
      assert.equal(JSON.parse(textFrom(unknownToken)).code, "SKILL_PREVIEW_TOKEN_INVALID");

      const execution = JSON.parse(textFrom(await client.callTool({
        name: "skill.execute",
        arguments: { previewToken: preview.previewToken },
      }))) as {
        status: string;
        transactionIds: string[];
        rollback: { attempted: boolean; succeeded: boolean };
      };
      assert.equal(execution.status, "VERIFIED");
      assert.equal(execution.transactionIds.length, 1);
      assert.equal(execution.rollback.attempted, false);

      const after = JSON.parse(textFrom(await client.callTool({ name: "project.inspect", arguments: {} }))) as {
        revision: ContextRevision;
        timeline: { markers: Array<{ name: string }> };
      };
      assert.equal(after.timeline.markers[0]?.name, "MCP Conformance");

      // Reused token after successful execution fails closed.
      const reusedToken = await client.callTool({
        name: "skill.execute",
        arguments: { previewToken: preview.previewToken },
      });
      assert.equal(reusedToken.isError, true);
      assert.equal(JSON.parse(textFrom(reusedToken)).code, "SKILL_PREVIEW_TOKEN_INVALID");

      // Stale token fails closed after revision changed.
      const staleResult = await client.callTool({
        name: "skill.execute",
        arguments: { previewToken: stalePreview.previewToken },
      });
      assert.equal(staleResult.isError, true);
      assert.equal(JSON.parse(textFrom(staleResult)).code, "STALE_CONTEXT");

      // Expired token fails closed after TTL elapses.
      const expirablePreview = JSON.parse(textFrom(await client.callTool({
        name: "skill.preview",
        arguments: {
          skill: "fixture.add-marker",
          version: "0.0.2",
          arguments: { baseRevision: after.revision, name: "Expiring", start: 0.5 },
        },
      }))) as { previewToken: string };
      now += 30;
      const expiredResult = await client.callTool({
        name: "skill.execute",
        arguments: { previewToken: expirablePreview.previewToken },
      });
      assert.equal(expiredResult.isError, true);
      assert.equal(JSON.parse(textFrom(expiredResult)).code, "SKILL_PREVIEW_TOKEN_EXPIRED");
    });
  }

  // Step 7: Verification failure rolls back the complete transaction via MCP.
  const rollbackRuntime = new AgentVideoRuntime(createSkillConformanceAdapter("conformance-mcp-rollback"), {
    verificationEngine: createFailingVerificationEngine("forced mcp rollback"),
  });
  rollbackRuntime.registerSkill(createAddMarkerSkill());
  await withMcpClient(rollbackRuntime, async (client) => {
    const before = JSON.parse(textFrom(await client.callTool({ name: "project.inspect", arguments: {} }))) as {
      revision: ContextRevision;
      timeline: { markers: unknown[] };
    };
    const preview = JSON.parse(textFrom(await client.callTool({
      name: "skill.preview",
      arguments: {
        skill: "fixture.add-marker",
        version: "0.0.2",
        arguments: { baseRevision: before.revision, name: "MCP Rollback", start: 1 },
      },
    }))) as { previewToken: string };
    const execution = JSON.parse(textFrom(await client.callTool({
      name: "skill.execute",
      arguments: { previewToken: preview.previewToken },
    }))) as {
      status: string;
      rollback: { attempted: boolean; succeeded: boolean; transactionIds: string[] };
    };
    assert.equal(execution.status, "ROLLED_BACK");
    assert.equal(execution.rollback.attempted, true);
    assert.equal(execution.rollback.succeeded, true);
    assert.equal(execution.rollback.transactionIds.length, 1);
    const after = JSON.parse(textFrom(await client.callTool({ name: "project.inspect", arguments: {} }))) as {
      timeline: { markers: unknown[] };
    };
    assert.deepEqual(after.timeline.markers, before.timeline.markers);
  });

  // Step 8: Metadata-only live backend reports unavailable and fails closed via MCP.
  const liveRuntime = new AgentVideoRuntime(createMetadataOnlyLiveAdapter());
  liveRuntime.registerSkill(createAddMarkerSkill());
  await withMcpClient(liveRuntime, async (client) => {
    const listed = JSON.parse(textFrom(await client.callTool({ name: "skill.list", arguments: {} }))) as Array<{
      id: string;
      availability: { available: boolean; reasonCodes: string[] };
    }>;
    const listedFixture = listed.find((skill) => skill.id === "fixture.add-marker");
    assert.equal(listedFixture?.availability.available, false);
    assert.ok((listedFixture?.availability.reasonCodes.length ?? 0) > 0);

    const inspected = JSON.parse(textFrom(await client.callTool({
      name: "skill.inspect",
      arguments: { skill: "fixture.add-marker", version: "0.0.2" },
    }))) as { availability: { available: boolean; reasonCodes: string[]; context: { backend: string } } };
    assert.equal(inspected.availability.available, false);
    assert.equal(inspected.availability.context.backend, "workflow-extension-ipc");
    assert.ok(inspected.availability.reasonCodes.length > 0);

    const blockedPreview = await client.callTool({
      name: "skill.preview",
      arguments: {
        skill: "fixture.add-marker",
        version: "0.0.2",
        arguments: {
          baseRevision: { id: "rev-0", sequence: 0, timestamp: "2026-01-01T00:00:00.000Z" },
          name: "Blocked",
          start: 1,
        },
      },
    });
    assert.equal(blockedPreview.isError, true);
    const error = JSON.parse(textFrom(blockedPreview)) as {
      code: string;
      availability?: { available: boolean; reasonCodes: string[] };
    };
    assert.equal(error.code, "SKILL_REQUIREMENTS_UNMET");
    assert.equal(error.availability?.available, false);
    assert.ok((error.availability?.reasonCodes.length ?? 0) > 0);
  });
});
