import { fromJsonSchema, McpServer, type CallToolResult, type ServerContext, type jsonSchemaValidator } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { formatInputError } from "./input-error.js";
import { addRecoveryGuidance, recoverThrownToolError } from "./recovery-guidance.js";

/** Validate before invoking the callback while retaining an accurate discovery schema. */
type ToolSchema = z.ZodType | z.ZodRawShape;
type ToolInput<Schema extends ToolSchema> = Schema extends z.ZodType ? z.output<Schema> : Schema extends z.ZodRawShape ? z.output<z.ZodObject<Schema>> : never;

/** Preserve the object discovery constraints emitted by the v1 SDK. */
function preserveObjectConstraints(value: unknown, isToolRoot = false): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const schema = value as Record<string, unknown>;
  // The SDK client validator ignores 2020-12 prefixItems but honors items:false.
  // A fixed one-element tuple has an equivalent representation in both drafts.
  if (schema.type === "array" && schema.minItems === 1 && schema.maxItems === 1
    && Array.isArray(schema.prefixItems) && schema.prefixItems.length === 1 && schema.items === false) {
    schema.items = schema.prefixItems[0];
    delete schema.prefixItems;
  }
  if (schema.type === "object" && schema.properties && typeof schema.properties === "object"
    && (!isToolRoot || Object.keys(schema.properties).length > 0)) {
    if (schema.additionalProperties === undefined) schema.additionalProperties = false;
    else if (schema.additionalProperties && typeof schema.additionalProperties === "object"
      && !Array.isArray(schema.additionalProperties) && Object.keys(schema.additionalProperties).length === 0) {
      schema.additionalProperties = true;
    }
  }
  for (const key of ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]) {
    const map = schema[key];
    if (map && typeof map === "object" && !Array.isArray(map)) {
      for (const child of Object.values(map)) preserveObjectConstraints(child);
    }
  }
  for (const key of ["items", "additionalProperties", "propertyNames", "not", "if", "then", "else", "contains"]) {
    preserveObjectConstraints(schema[key]);
  }
  for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"]) {
    if (Array.isArray(schema[key])) for (const child of schema[key]) preserveObjectConstraints(child);
  }
}

export function registerValidatedTool<Schema extends ToolSchema>(
  server: McpServer,
  name: string,
  config: { inputSchema: Schema; description?: string; reuseDefinitions?: boolean; modeKeys?: string[] },
  callback: (input: ToolInput<Schema>, context: ServerContext) => Promise<CallToolResult>,
): void {
  const schema = config.inputSchema instanceof z.ZodType ? config.inputSchema : z.object(config.inputSchema);
  const generated = z.toJSONSchema(schema, { io: "input", reused: config.reuseDefinitions ? "ref" : "inline" });
  preserveObjectConstraints(generated, true);
  const { oneOf, ...rest } = generated;
  const branches = oneOf ?? generated.anyOf;
  const definitions = generated.$defs;
  // With referenced alternatives, advertise the concise form at the root,
  // leaving it open to legacy inputs. The two strict branches below enforce
  // exactly one input form. Combining the fields here encourages mixed calls.
  const compact = config.reuseDefinitions && definitions && branches?.[0];
  const preferred = compact && typeof compact === "object" && compact.$ref?.startsWith("#/$defs/")
    ? definitions[compact.$ref.slice(8)] : undefined;
  const variants = new Map<string, Map<string, unknown>>();
  for (const branch of branches ?? []) {
    if (typeof branch !== "object" || !branch || !("properties" in branch)) continue;
    for (const [key, value] of Object.entries(branch.properties ?? {})) {
      if (key === "type") continue;
      const schemas = variants.get(key) ?? new Map<string, unknown>();
      schemas.set(JSON.stringify(value), value);
      variants.set(key, schemas);
    }
  }
  const properties = Object.fromEntries([...variants].map(([key, schemas]) => {
    const alternatives = [...schemas.values()];
    return [key, alternatives.length === 1 ? alternatives[0] : { anyOf: alternatives }];
  }));
  const advertisedFields = preferred && typeof preferred === "object" ? preferred.properties : properties;
  const jsonSchema = branches ? { ...rest, type: "object" as const, properties: advertisedFields, anyOf: branches } : generated;
  const passthrough: jsonSchemaValidator = {
    getValidator: (() => (data: unknown) => ({ valid: true, data, errorMessage: undefined })) as jsonSchemaValidator["getValidator"],
  };
  const advertised = fromJsonSchema<unknown>(jsonSchema as Parameters<typeof fromJsonSchema>[0], passthrough);
  server.registerTool(name, { description: config.description, inputSchema: advertised }, async (input, context) => {
    const result = await schema.safeParseAsync(input);
    context.mcpReq.signal.throwIfAborted();
    if (!result.success) {
      // An all-optional search branch can hide a missing field in a review request.
      // Keep validation authoritative and narrow only the recovery message.
      const mode = config.modeKeys?.find(key => input && typeof input === "object" && Object.hasOwn(input, key));
      const selected = mode && schema instanceof z.ZodUnion
        ? schema.options.find(branch => branch instanceof z.ZodObject && Object.hasOwn(branch.shape, mode))
        : undefined;
      const detail = selected instanceof z.ZodObject ? await selected.safeParseAsync(input) : undefined;
      const message = formatInputError(detail?.error?.issues ?? result.error.issues, input);
      return addRecoveryGuidance(name, { isError: true, content: [{ type: "text", text: JSON.stringify({ code: "INPUT_INVALID", message }) }] }, input);
    }
    try {
      return addRecoveryGuidance(name, await callback(result.data as ToolInput<Schema>, context), result.data);
    } catch (error) {
      context.mcpReq.signal.throwIfAborted();
      const response = recoverThrownToolError(name, error, result.data);
      if (response) return response;
      throw error;
    }
  });
}
