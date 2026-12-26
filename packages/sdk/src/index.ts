// SPDX-License-Identifier: Apache-2.0
const tool = "headless.edit.preview";

export interface PluginManifest {
  id: string;
  apiVersion: 1;
  requires: readonly [typeof tool];
}

export interface PreviewRequest {
  projectId: string;
  sequenceId: string;
  expectedRevision: { id: string; sequence: number; timestamp: string };
  operations: readonly { type: "add-title"; title: {
    id: string;
    text: string;
    startTime: Time;
    durationTime: Time;
    lane: number;
  } }[];
}

export interface Time { value: string; timescale: string }

export interface PreviewResult {
  before: { timeline: Record<string, unknown> };
  after: { timeline: Record<string, unknown> };
}

/** Structural subset of a connected upstream MCP Client. The host owns its lifetime. */
export interface McpClient {
  getServerVersion(): { name: string; version: string } | undefined;
  listTools(params: { cursor?: string }): Promise<{
    tools: { name: string; inputSchema: Record<string, unknown> }[];
    nextCursor?: string;
  }>;
  callTool(request: { name: string; arguments: Record<string, unknown> }): Promise<unknown>;
}

export class SdkError extends Error {
  constructor(readonly code: "UNSUPPORTED_VERSION" | "MISSING_CAPABILITY" | "INVALID_REQUEST" |
    "TOOL_ERROR" | "INVALID_RESPONSE" | "TRANSPORT_ERROR", cause?: unknown) {
    super(code, { cause });
    this.name = "SdkError";
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function time(value: Time, allowZero: boolean) {
  return text(value?.value) && (allowZero && value.value === "0" || /^[1-9]\d*$/.test(value.value))
    && text(value.timescale) && /^[1-9]\d*$/.test(value.timescale);
}

function argumentsFor(request: PreviewRequest) {
  const revision = request?.expectedRevision;
  if (!text(request?.projectId) || !text(request.sequenceId) || !text(revision?.id)
    || !Number.isSafeInteger(revision.sequence) || revision.sequence < 0 || !text(revision.timestamp)
    || !Array.isArray(request.operations) || !request.operations.length) throw new SdkError("INVALID_REQUEST");

  const operations = Array.from(request.operations, operation => {
    const title = operation?.title;
    if (operation?.type !== "add-title" || !text(title?.id) || !text(title.text)
      || !time(title.startTime, true) || !time(title.durationTime, false)
      || !Number.isSafeInteger(title.lane) || title.lane < 1) throw new SdkError("INVALID_REQUEST");
    const { id, text: content, lane, startTime, durationTime } = title;
    return { type: "add-title", title: { id, text: content, lane,
      startTime: { value: startTime.value, timescale: startTime.timescale },
      durationTime: { value: durationTime.value, timescale: durationTime.timescale } } };
  });
  const { id, sequence, timestamp } = revision;
  return { projectId: request.projectId, sequenceId: request.sequenceId, expectedRevision: { id, sequence, timestamp }, operations };
}

function parse(result: unknown): PreviewResult {
  if (record(result) && result.isError) throw new SdkError("TOOL_ERROR", result);
  if (record(result) && Array.isArray(result.content)) {
    const item = result.content.find(entry => entry?.type === "text");
    if (text(item?.text)) {
      let data;
      try { data = JSON.parse(item.text); } catch (cause) { throw new SdkError("INVALID_RESPONSE", cause); }
      if (record(data?.before?.timeline) && record(data?.after?.timeline)) {
        return { before: { timeline: data.before.timeline }, after: { timeline: data.after.timeline } };
      }
    }
  }
  throw new SdkError("INVALID_RESPONSE");
}

async function transport<T>(send: () => Promise<T>) {
  try { return await send(); } catch (cause) { throw new SdkError("TRANSPORT_ERROR", cause); }
}

// Accept only constraints satisfied by every v1 request. New validation
// keywords require explicit support, including on nested revision fields.
function keywords(schema: Record<string, unknown>, ...allowed: string[]) {
  return Object.keys(schema).every(key => ["type", "title", "description", ...allowed].includes(key));
}

function supportsString(schema: unknown) {
  return record(schema) && schema.type === "string" && keywords(schema, "minLength")
    && (schema.minLength === undefined || schema.minLength === 0 || schema.minLength === 1);
}

function supportsSequence(schema: unknown) {
  return record(schema) && schema.type === "integer" && keywords(schema, "minimum", "maximum")
    && (schema.minimum === undefined || schema.minimum === 0)
    && (schema.maximum === undefined || schema.maximum === Number.MAX_SAFE_INTEGER);
}

function supportsOperations(schema: unknown) {
  if (!record(schema) || schema.type !== "array" || !keywords(schema, "items")) return false;
  const { items } = schema;
  return items === undefined || items === true || (record(items) && Object.keys(items).length === 0);
}

function supportsObject(schema: unknown, fields: Record<string, (field: unknown) => boolean>) {
  if (!record(schema) || schema.type !== "object"
    || !keywords(schema, "$schema", "properties", "required", "additionalProperties")) return false;
  const { properties, required, additionalProperties, $schema } = schema;
  return ($schema === undefined || $schema === "https://json-schema.org/draft/2020-12/schema")
    && (additionalProperties === undefined || typeof additionalProperties === "boolean")
    && record(properties) && Array.isArray(required) && required.length === Object.keys(fields).length
    && Object.entries(fields).every(([key, check]) => required.includes(key) && check(properties[key]));
}

function supportsPreview(schema: unknown) {
  return supportsObject(schema, {
    projectId: supportsString,
    sequenceId: supportsString,
    expectedRevision: field => supportsObject(field, {
      id: supportsString, sequence: supportsSequence, timestamp: supportsString,
    }),
    operations: supportsOperations,
  });
}

/** Negotiate a JSON manifest before exposing the sole supported read-only operation. */
export async function discover(client: McpClient, manifest: unknown) {
  const server = client.getServerVersion();
  if (!record(manifest) || manifest.apiVersion !== 1 || server?.name !== "framekit"
    || !/^0\.3\.(?:[4-9]|[1-9]\d+)$/.test(server.version)) throw new SdkError("UNSUPPORTED_VERSION");
  if (!text(manifest.id) || !Array.isArray(manifest.requires) || manifest.requires.length !== 1
    || manifest.requires[0] !== tool) throw new SdkError("MISSING_CAPABILITY");

  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await transport(() => client.listTools({ cursor }));
    const schema = page.tools.find(entry => entry.name === tool)?.inputSchema;
    if (supportsPreview(schema)) {
      return {
        serverVersion: server.version,
        capabilities: [tool] as const,
        async preview(request: PreviewRequest): Promise<PreviewResult> {
          const args = argumentsFor(request);
          return parse(await transport(() => client.callTool({ name: tool, arguments: args })));
        },
      };
    }
    cursor = page.nextCursor;
    if (!cursor || seen.has(cursor)) break;
    seen.add(cursor);
  } while (true);
  throw new SdkError("MISSING_CAPABILITY");
}
