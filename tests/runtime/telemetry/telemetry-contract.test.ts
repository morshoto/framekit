import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import {
  TELEMETRY_FORBIDDEN_ATTRIBUTE_KEYS,
  TELEMETRY_METRIC_REGISTRY,
  TELEMETRY_POLICY,
  TELEMETRY_SCHEMA_VERSION,
  telemetryToolFamily,
  validateTelemetryRecord,
  validateTelemetryRegistry,
  type TelemetryMetricDefinition,
  type TelemetryMetricRegistry,
  type TelemetryRecord,
} from "@framekit/runtime";

const PRODUCTION_SAFE = [
  "framekit.mcp.tool.executions",
  "framekit.mcp.tool.duration",
  "framekit.server.starts",
  "framekit.analysis.completions",
  "framekit.plan.lifecycle",
  "framekit.render.operations",
  "framekit.fcpxml.exports",
  "framekit.native.connection.failures",
  "framekit.native.operations",
];

const LOCAL_ONLY = [
  "framekit.process.cpu.time",
  "framekit.process.memory.usage",
  "framekit.qa.run.duration",
  "framekit.qa.assertions",
];

function metric(name: string): TelemetryMetricDefinition {
  const found = TELEMETRY_METRIC_REGISTRY.metrics.find((candidate) => candidate.name === name);
  assert.ok(found, `missing metric ${name}`);
  return found;
}

/** Builds a valid record for any registered metric using the first allowed value of each attribute. */
function fixture(name: string, environment: "local" | "production" = "production"): TelemetryRecord {
  const definition = metric(name);
  return {
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    metric: name,
    value: definition.instrument === "histogram" ? 0.25 : 1,
    timeBucket: environment === "production" ? "2026-12-07T23:00:00Z" : "2026-12-07T23:31:00Z",
    attributes: Object.fromEntries(
      Object.entries(definition.attributes).map(([key, attribute]) => [key, attribute.values[0]]),
    ),
  };
}

function cloneRegistry(): TelemetryMetricRegistry {
  return structuredClone(TELEMETRY_METRIC_REGISTRY) as TelemetryMetricRegistry;
}

function issueCodes(result: ReturnType<typeof validateTelemetryRecord>): string[] {
  return result.valid ? [] : result.issues.map((issue) => issue.code);
}

test("registry is versioned, JSON-serializable and internally valid", () => {
  assert.equal(TELEMETRY_SCHEMA_VERSION, 1);
  assert.equal(TELEMETRY_METRIC_REGISTRY.schemaVersion, TELEMETRY_SCHEMA_VERSION);
  assert.deepEqual(JSON.parse(JSON.stringify(TELEMETRY_METRIC_REGISTRY)), TELEMETRY_METRIC_REGISTRY);
  assert.deepEqual(validateTelemetryRegistry(TELEMETRY_METRIC_REGISTRY), []);
  const names = TELEMETRY_METRIC_REGISTRY.metrics.map((definition) => definition.name);
  assert.equal(new Set(names).size, names.length, "metric names must be unique");
  assert.deepEqual([...names].sort(), [...PRODUCTION_SAFE, ...LOCAL_ONLY].sort());
});

test("every metric declares purpose, type, unit, temporality and bounded attributes", () => {
  for (const definition of TELEMETRY_METRIC_REGISTRY.metrics) {
    assert.match(definition.name, /^framekit(\.[a-z][a-z_]*)+$/, definition.name);
    assert.ok(definition.purpose.length >= 20, `${definition.name} purpose`);
    assert.ok(["counter", "histogram", "gauge"].includes(definition.instrument), definition.name);
    assert.ok(definition.unit.length > 0, `${definition.name} unit`);
    if (definition.instrument === "gauge") {
      assert.equal(definition.temporality, "none", definition.name);
    } else {
      assert.equal(definition.temporality, "delta", definition.name);
    }
    if (definition.instrument === "histogram") {
      const buckets = definition.buckets ?? [];
      assert.ok(buckets.length > 0, `${definition.name} buckets`);
      assert.deepEqual([...buckets].sort((a, b) => a - b), buckets);
    }
    for (const [key, attribute] of Object.entries(definition.attributes)) {
      assert.ok(attribute.values.length > 0 && attribute.values.length <= 32, `${definition.name}.${key}`);
      assert.ok(attribute.description.length > 0, `${definition.name}.${key} description`);
      assert.ok(!TELEMETRY_FORBIDDEN_ATTRIBUTE_KEYS.includes(key), `${definition.name}.${key} forbidden`);
    }
  }
});

test("local-only and production-safe signals are explicitly separated", () => {
  for (const name of PRODUCTION_SAFE) assert.deepEqual(metric(name).environments, ["local", "production"], name);
  for (const name of LOCAL_ONLY) assert.deepEqual(metric(name).environments, ["local"], name);
});

test("operation metrics distinguish attempted, completed and independently verified phases", () => {
  for (const name of ["framekit.render.operations", "framekit.fcpxml.exports", "framekit.native.operations"]) {
    assert.deepEqual(metric(name).attributes.phase?.values, ["attempted", "completed", "verified"], name);
  }
  assert.deepEqual(metric("framekit.plan.lifecycle").attributes.stage?.values, ["generated", "approved", "executed"]);
  assert.ok(metric("framekit.native.operations").attributes.outcome?.values.includes("uncertain"));
});

test("policy defaults off, keeps production inactive and forbids fallback", () => {
  assert.equal(TELEMETRY_POLICY.defaultMode, "off");
  assert.deepEqual(TELEMETRY_POLICY.modes, ["off", "local", "production"]);
  assert.equal(TELEMETRY_POLICY.productionActivated, false);
  assert.equal(TELEMETRY_POLICY.localToProductionFallback, false);
  assert.equal(TELEMETRY_POLICY.networkFallback, false);
  assert.equal(TELEMETRY_POLICY.exporterFailureAffectsEditing, false);
  assert.deepEqual(TELEMETRY_POLICY.productionSignals, ["metrics"]);
  assert.equal(TELEMETRY_POLICY.aggregation.productionTimeBucket, "PT1H");
  assert.ok(TELEMETRY_POLICY.aggregation.minimumReportableCount >= 10);
  assert.equal(TELEMETRY_POLICY.claims.uniqueUsers, false);
  assert.equal(TELEMETRY_POLICY.claims.retention, false);
  assert.equal(TELEMETRY_POLICY.claims.individualFunnels, false);
});

test("policy defines measurable overhead, retention and activation gates", () => {
  const { overheadBudget, retention, activationGates } = TELEMETRY_POLICY;
  assert.ok(overheadBudget.maxAddedToolLatencyP95Ms > 0);
  assert.ok(overheadBudget.maxCpuPercent > 0);
  assert.ok(overheadBudget.maxResidentMemoryMiB > 0);
  assert.ok(overheadBudget.maxExportTimeoutMs > 0);
  assert.ok(retention.localDays > 0);
  assert.ok(retention.productionAggregateDays > 0);
  assert.equal(retention.productionRawDays, 0);
  assert.equal(retention.ipAddressRetentionDays, 0);
  for (const gate of ["privacy-review", "security-review", "consent-ux", "staging-validation", "overhead-budget", "iam-review"]) {
    assert.ok(activationGates.includes(gate), gate);
  }
});

test("schema accepts a positive fixture for every metric in each permitted environment", () => {
  for (const definition of TELEMETRY_METRIC_REGISTRY.metrics) {
    for (const environment of definition.environments) {
      const result = validateTelemetryRecord(fixture(definition.name, environment), { mode: environment });
      assert.deepEqual(result, { valid: true }, `${definition.name} in ${environment}`);
    }
  }
});

test("schema rejects every record while telemetry is off", () => {
  assert.deepEqual(issueCodes(validateTelemetryRecord(fixture("framekit.server.starts"), { mode: "off" })), [
    "telemetry-disabled",
  ]);
});

test("schema rejects unknown versions, metrics, attributes and fields", () => {
  const mode = { mode: "production" } as const;
  assert.deepEqual(
    issueCodes(validateTelemetryRecord({ ...fixture("framekit.server.starts"), schemaVersion: 2 }, mode)),
    ["unsupported-schema-version"],
  );
  assert.deepEqual(
    issueCodes(validateTelemetryRecord({ ...fixture("framekit.server.starts"), metric: "framekit.unknown" }, mode)),
    ["unknown-metric"],
  );
  const extraAttribute = fixture("framekit.server.starts");
  extraAttribute.attributes.color = "blue";
  assert.deepEqual(issueCodes(validateTelemetryRecord(extraAttribute, mode)), ["unknown-attribute"]);
  const badValue = fixture("framekit.mcp.tool.executions");
  badValue.attributes.tool_family = "editor.timeline.read";
  assert.deepEqual(issueCodes(validateTelemetryRecord(badValue, mode)), ["attribute-value-not-allowed"]);
  const missing = fixture("framekit.mcp.tool.executions");
  delete missing.attributes.outcome;
  assert.deepEqual(issueCodes(validateTelemetryRecord(missing, mode)), ["missing-attribute"]);
  assert.deepEqual(
    issueCodes(validateTelemetryRecord({ ...fixture("framekit.server.starts"), message: "boom" }, mode)),
    ["unknown-field"],
  );
  assert.deepEqual(issueCodes(validateTelemetryRecord(null, mode)), ["invalid-record"]);
});

test("schema rejects forbidden identifiers and content", () => {
  const mode = { mode: "production" } as const;
  for (const key of ["user.id", "device.id", "session.id", "project.id", "file.path", "prompt", "client.address", "exception.message"]) {
    assert.ok(TELEMETRY_FORBIDDEN_ATTRIBUTE_KEYS.includes(key), key);
    const record = fixture("framekit.server.starts");
    record.attributes[key] = "value";
    assert.deepEqual(issueCodes(validateTelemetryRecord(record, mode)), ["forbidden-attribute"], key);
  }
  for (const field of ["traceId", "spanId", "logs", "arguments", "response"]) {
    assert.deepEqual(
      issueCodes(validateTelemetryRecord({ ...fixture("framekit.server.starts"), [field]: "x" }, mode)),
      ["forbidden-field"],
      field,
    );
  }
});

test("schema rejects local-only metrics in production and fine-grained time", () => {
  assert.deepEqual(
    issueCodes(validateTelemetryRecord(fixture("framekit.process.cpu.time", "production"), { mode: "production" })),
    ["local-only-metric"],
  );
  const precise = { ...fixture("framekit.server.starts"), timeBucket: "2026-12-07T23:31:07.123Z" };
  assert.deepEqual(issueCodes(validateTelemetryRecord(precise, { mode: "production" })), ["invalid-time-bucket"]);
  const minute = { ...fixture("framekit.server.starts"), timeBucket: "2026-12-07T23:31:00Z" };
  assert.deepEqual(issueCodes(validateTelemetryRecord(minute, { mode: "production" })), ["invalid-time-bucket"]);
  assert.deepEqual(validateTelemetryRecord(minute, { mode: "local" }), { valid: true });
});

test("schema rejects invalid metric values", () => {
  const mode = { mode: "production" } as const;
  for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
    const result = validateTelemetryRecord({ ...fixture("framekit.server.starts"), value }, mode);
    assert.deepEqual(issueCodes(result), ["invalid-value"], String(value));
  }
  assert.deepEqual(
    issueCodes(validateTelemetryRecord({ ...fixture("framekit.mcp.tool.duration"), value: -0.1 }, mode)),
    ["invalid-value"],
  );
  assert.deepEqual(
    issueCodes(validateTelemetryRecord({ ...fixture("framekit.server.starts"), value: "1" }, mode)),
    ["invalid-value"],
  );
});

test("registry validation reports unbounded, forbidden and incomplete definitions", () => {
  const missingPurpose = cloneRegistry();
  (missingPurpose.metrics[0] as { purpose: string }).purpose = "";
  assert.ok(validateTelemetryRegistry(missingPurpose).some((issue) => issue.code === "missing-purpose"));

  const unbounded = cloneRegistry();
  const firstAttribute = Object.values(unbounded.metrics[0]!.attributes)[0]!;
  (firstAttribute as unknown as { values: string[] }).values = [];
  assert.ok(validateTelemetryRegistry(unbounded).some((issue) => issue.code === "unbounded-attribute"));

  const forbidden = cloneRegistry();
  (forbidden.metrics[0]!.attributes as Record<string, unknown>)["user.id"] = { description: "x", values: ["a"] };
  assert.ok(validateTelemetryRegistry(forbidden).some((issue) => issue.code === "forbidden-attribute"));

  const unit = cloneRegistry();
  (unit.metrics[0] as { unit: string }).unit = "furlongs";
  assert.ok(validateTelemetryRegistry(unit).some((issue) => issue.code === "unsupported-unit"));

  const version = cloneRegistry();
  (version as { schemaVersion: number }).schemaVersion = 99;
  assert.ok(validateTelemetryRegistry(version).some((issue) => issue.code === "unsupported-schema-version"));

  const duplicate = cloneRegistry();
  (duplicate.metrics as TelemetryMetricDefinition[]).push(structuredClone(duplicate.metrics[0]!));
  assert.ok(validateTelemetryRegistry(duplicate).some((issue) => issue.code === "duplicate-metric"));
});

test("checked-in machine-readable registry JSON matches runtime contract", async () => {
  const raw = await readFile(
    resolve("packages/runtime/src/telemetry/metric-registry.v1.json"),
    "utf8",
  );
  const parsed = JSON.parse(raw);
  assert.deepEqual(validateTelemetryRegistry(parsed), []);
  assert.deepEqual(parsed, TELEMETRY_METRIC_REGISTRY);
});

test("tool names map to bounded families without leaking raw names", () => {
  assert.equal(telemetryToolFamily("editor.timeline.read"), "editor");
  assert.equal(telemetryToolFamily("headless.project.create"), "headless");
  assert.equal(telemetryToolFamily("skill.execute"), "skill");
  assert.equal(telemetryToolFamily("/workspace/media/private.fcpxml"), "other");
  assert.equal(telemetryToolFamily(""), "other");
  const families = metric("framekit.mcp.tool.executions").attributes.tool_family!.values;
  for (const name of ["editor.timeline.read", "artifact.x", "unknown.tool"]) {
    assert.ok(families.includes(telemetryToolFamily(name)), name);
  }
});
