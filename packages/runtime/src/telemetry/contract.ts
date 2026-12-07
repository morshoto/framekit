export const TELEMETRY_SCHEMA_VERSION = 1 as const;

export type TelemetryMode = "off" | "local" | "production";
export type TelemetryEnvironment = "local" | "production";
export type TelemetryInstrument = "counter" | "histogram" | "gauge";
export type TelemetryTemporality = "delta" | "none";

export const TELEMETRY_SUPPORTED_UNITS = Object.freeze([
  "{execution}",
  "{start}",
  "{completion}",
  "{operation}",
  "{export}",
  "{failure}",
  "{assertion}",
  "s",
  "By",
] as const);

export type TelemetryUnit = (typeof TELEMETRY_SUPPORTED_UNITS)[number];

export const TELEMETRY_TOOL_FAMILIES = Object.freeze([
  "artifact",
  "audio",
  "color",
  "connection",
  "context",
  "edit",
  "editing",
  "editor",
  "headless",
  "media",
  "music",
  "observation",
  "project",
  "session",
  "skill",
  "speech",
  "timeline",
  "visual",
  "other",
] as const);

export type TelemetryToolFamily = (typeof TELEMETRY_TOOL_FAMILIES)[number];

export const TELEMETRY_FORBIDDEN_ATTRIBUTE_KEYS: readonly string[] = Object.freeze([
  "user.id",
  "user.name",
  "user.email",
  "device.id",
  "host.name",
  "host.id",
  "session.id",
  "project.id",
  "project.name",
  "library.name",
  "sequence.id",
  "sequence.name",
  "media.path",
  "file.path",
  "file.name",
  "prompt",
  "client.address",
  "network.peer.address",
  "ip",
  "exception.message",
  "exception.stacktrace",
  "raw.arguments",
  "raw.response",
  "log.body",
]);

export const TELEMETRY_FORBIDDEN_RECORD_FIELDS: readonly string[] = Object.freeze([
  "traceId",
  "spanId",
  "logs",
  "arguments",
  "response",
  "prompt",
  "exception",
  "stack",
  "ip",
  "userId",
  "deviceId",
  "sessionId",
  "projectId",
]);

const ALLOWED_RECORD_FIELDS = new Set([
  "schemaVersion",
  "metric",
  "value",
  "timeBucket",
  "attributes",
]);

const FORBIDDEN_ATTRIBUTE_KEY_SET = new Set(TELEMETRY_FORBIDDEN_ATTRIBUTE_KEYS);
const FORBIDDEN_RECORD_FIELD_SET = new Set(TELEMETRY_FORBIDDEN_RECORD_FIELDS);
const SUPPORTED_UNIT_SET = new Set<string>(TELEMETRY_SUPPORTED_UNITS);
const TOOL_FAMILY_SET = new Set<string>(TELEMETRY_TOOL_FAMILIES);

export interface TelemetryAttributeDefinition {
  readonly description: string;
  readonly values: readonly string[];
}

export interface TelemetryMetricDefinition {
  readonly name: string;
  readonly purpose: string;
  readonly instrument: TelemetryInstrument;
  readonly unit: TelemetryUnit;
  readonly temporality: TelemetryTemporality;
  readonly environments: readonly TelemetryEnvironment[];
  readonly buckets?: readonly number[];
  readonly attributes: Readonly<Record<string, TelemetryAttributeDefinition>>;
}

export interface TelemetryPolicy {
  readonly defaultMode: "off";
  readonly modes: readonly TelemetryMode[];
  readonly productionActivated: false;
  readonly localToProductionFallback: false;
  readonly networkFallback: false;
  readonly exporterFailureAffectsEditing: false;
  readonly productionSignals: readonly ["metrics"];
  readonly aggregation: {
    readonly localTimeBucket: "PT1M";
    readonly productionTimeBucket: "PT1H";
    readonly minimumReportableCount: number;
    readonly maxAttributesPerMetric: number;
    readonly maxValuesPerAttribute: number;
    readonly maxSeriesPerMetric: number;
  };
  readonly overheadBudget: {
    readonly maxAddedToolLatencyP95Ms: number;
    readonly maxCpuPercent: number;
    readonly maxResidentMemoryMiB: number;
    readonly maxExportTimeoutMs: number;
  };
  readonly retention: {
    readonly localDays: number;
    readonly productionAggregateDays: number;
    readonly productionRawDays: 0;
    readonly ipAddressRetentionDays: 0;
  };
  readonly activationGates: readonly string[];
  readonly claims: {
    readonly uniqueUsers: false;
    readonly retention: false;
    readonly individualFunnels: false;
  };
}

export interface TelemetryMetricRegistry {
  readonly schemaVersion: typeof TELEMETRY_SCHEMA_VERSION;
  readonly policy: TelemetryPolicy;
  readonly forbiddenAttributeKeys: readonly string[];
  readonly metrics: readonly TelemetryMetricDefinition[];
}

export interface TelemetryRecord {
  schemaVersion: number;
  metric: string;
  value: number;
  timeBucket: string;
  attributes: Record<string, string>;
}

export interface TelemetryValidationIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export type TelemetryValidationResult =
  | { readonly valid: true }
  | { readonly valid: false; readonly issues: readonly TelemetryValidationIssue[] };

export interface ValidateTelemetryRecordOptions {
  readonly mode: TelemetryMode;
  readonly registry?: TelemetryMetricRegistry;
}

const EDITOR_MODES = [
  "fixture",
  "fcpxml",
  "headless",
  "final_cut_native",
  "simulated_native",
  "unknown",
] as const;

const QA_SUITES = [
  "unit",
  "contract",
  "integration",
  "fixture_e2e",
  "headless",
  "simulated_native",
  "headed_native",
  "other",
] as const;

const OPERATION_PHASES = ["attempted", "completed", "verified"] as const;

export const TELEMETRY_POLICY: TelemetryPolicy = deepFreeze({
  defaultMode: "off",
  modes: ["off", "local", "production"],
  productionActivated: false,
  localToProductionFallback: false,
  networkFallback: false,
  exporterFailureAffectsEditing: false,
  productionSignals: ["metrics"],
  aggregation: {
    localTimeBucket: "PT1M",
    productionTimeBucket: "PT1H",
    minimumReportableCount: 20,
    maxAttributesPerMetric: 6,
    maxValuesPerAttribute: 32,
    maxSeriesPerMetric: 256,
  },
  overheadBudget: {
    maxAddedToolLatencyP95Ms: 2,
    maxCpuPercent: 1,
    maxResidentMemoryMiB: 20,
    maxExportTimeoutMs: 2000,
  },
  retention: {
    localDays: 7,
    productionAggregateDays: 90,
    productionRawDays: 0,
    ipAddressRetentionDays: 0,
  },
  activationGates: [
    "privacy-review",
    "security-review",
    "consent-ux",
    "staging-validation",
    "overhead-budget",
    "iam-review",
  ],
  claims: {
    uniqueUsers: false,
    retention: false,
    individualFunnels: false,
  },
});

export const TELEMETRY_METRIC_REGISTRY: TelemetryMetricRegistry = deepFreeze<TelemetryMetricRegistry>({
  schemaVersion: TELEMETRY_SCHEMA_VERSION,
  policy: TELEMETRY_POLICY,
  forbiddenAttributeKeys: TELEMETRY_FORBIDDEN_ATTRIBUTE_KEYS,
  metrics: [
    {
      name: "framekit.mcp.tool.executions",
      purpose: "Count MCP tool invocations by bounded tool family, outcome, and editor mode.",
      instrument: "counter",
      unit: "{execution}",
      temporality: "delta",
      environments: ["local", "production"],
      attributes: {
        tool_family: {
          description: "Bounded MCP tool namespace family.",
          values: [...TELEMETRY_TOOL_FAMILIES],
        },
        outcome: {
          description: "Coarse terminal outcome of the MCP tool invocation.",
          values: ["ok", "invalid_input", "unavailable", "failed", "cancelled"],
        },
        editor_mode: {
          description: "Configured runtime editor backend category.",
          values: [...EDITOR_MODES],
        },
      },
    },
    {
      name: "framekit.mcp.tool.duration",
      purpose: "Measure MCP tool execution latency distribution by bounded tool family and outcome.",
      instrument: "histogram",
      unit: "s",
      temporality: "delta",
      environments: ["local", "production"],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
      attributes: {
        tool_family: {
          description: "Bounded MCP tool namespace family.",
          values: [...TELEMETRY_TOOL_FAMILIES],
        },
        outcome: {
          description: "Coarse terminal outcome of the MCP tool invocation.",
          values: ["ok", "invalid_input", "unavailable", "failed", "cancelled"],
        },
      },
    },
    {
      name: "framekit.server.starts",
      purpose: "Count Framekit MCP server startups by transport, editor mode, and installation channel.",
      instrument: "counter",
      unit: "{start}",
      temporality: "delta",
      environments: ["local", "production"],
      attributes: {
        transport: {
          description: "MCP transport mechanism.",
          values: ["stdio", "other"],
        },
        editor_mode: {
          description: "Configured runtime editor backend category.",
          values: [...EDITOR_MODES],
        },
        install_channel: {
          description: "Package execution origin without local paths.",
          values: ["source", "npm", "other"],
        },
      },
    },
    {
      name: "framekit.analysis.completions",
      purpose: "Count completed media, speech, audio, and visual analysis operations by outcome.",
      instrument: "counter",
      unit: "{completion}",
      temporality: "delta",
      environments: ["local", "production"],
      attributes: {
        analysis_kind: {
          description: "Category of analysis performed.",
          values: ["speech", "audio", "visual", "media", "other"],
        },
        outcome: {
          description: "Coarse terminal outcome of the analysis operation.",
          values: ["ok", "unavailable", "failed", "cancelled"],
        },
      },
    },
    {
      name: "framekit.plan.lifecycle",
      purpose: "Track aggregate editing plan generation, approval, and execution counts.",
      instrument: "counter",
      unit: "{operation}",
      temporality: "delta",
      environments: ["local", "production"],
      attributes: {
        stage: {
          description: "Lifecycle stage of the editing plan.",
          values: ["generated", "approved", "executed"],
        },
        outcome: {
          description: "Coarse outcome at the recorded lifecycle stage.",
          values: ["ok", "rejected", "unavailable", "failed"],
        },
      },
    },
    {
      name: "framekit.render.operations",
      purpose: "Distinguish attempted, completed, and independently verified render operations.",
      instrument: "counter",
      unit: "{operation}",
      temporality: "delta",
      environments: ["local", "production"],
      attributes: {
        phase: {
          description: "Verification boundary phase for the render operation.",
          values: [...OPERATION_PHASES],
        },
        outcome: {
          description: "Coarse outcome for the recorded render phase.",
          values: ["ok", "unavailable", "failed", "cancelled"],
        },
        backend: {
          description: "Render backend category.",
          values: ["headless", "final_cut_native", "fixture", "other"],
        },
      },
    },
    {
      name: "framekit.fcpxml.exports",
      purpose: "Distinguish attempted, completed, and independently verified FCPXML export operations.",
      instrument: "counter",
      unit: "{export}",
      temporality: "delta",
      environments: ["local", "production"],
      attributes: {
        phase: {
          description: "Verification boundary phase for the FCPXML export.",
          values: [...OPERATION_PHASES],
        },
        outcome: {
          description: "Coarse outcome for the recorded export phase.",
          values: ["ok", "invalid_input", "failed"],
        },
      },
    },
    {
      name: "framekit.native.connection.failures",
      purpose: "Count Final Cut native bridge connection failures by coarse bounded failure reason.",
      instrument: "counter",
      unit: "{failure}",
      temporality: "delta",
      environments: ["local", "production"],
      attributes: {
        reason: {
          description: "Bounded classification of the native connection failure.",
          values: [
            "socket_unavailable",
            "timeout",
            "protocol_error",
            "capability_unavailable",
            "bridge_disconnected",
            "other",
          ],
        },
      },
    },
    {
      name: "framekit.native.operations",
      purpose: "Distinguish attempted, completed, uncertain, and independently verified native operations.",
      instrument: "counter",
      unit: "{operation}",
      temporality: "delta",
      environments: ["local", "production"],
      attributes: {
        phase: {
          description: "Verification boundary phase for the native operation.",
          values: [...OPERATION_PHASES],
        },
        outcome: {
          description: "Coarse outcome including explicit uncertainty when native state is unverified.",
          values: ["ok", "uncertain", "unavailable", "failed", "cancelled"],
        },
      },
    },
    {
      name: "framekit.process.cpu.time",
      purpose: "Measure local process CPU consumption for contributor profiling and regression detection.",
      instrument: "counter",
      unit: "s",
      temporality: "delta",
      environments: ["local"],
      attributes: {
        cpu_mode: {
          description: "Process CPU execution mode.",
          values: ["user", "system"],
        },
      },
    },
    {
      name: "framekit.process.memory.usage",
      purpose: "Observe local process memory footprint for contributor profiling and overhead budgeting.",
      instrument: "gauge",
      unit: "By",
      temporality: "none",
      environments: ["local"],
      attributes: {
        memory_kind: {
          description: "Node.js process memory category.",
          values: ["rss", "heap_used", "heap_total", "external"],
        },
      },
    },
    {
      name: "framekit.qa.run.duration",
      purpose: "Measure local automated QA suite execution duration for regression tracking.",
      instrument: "histogram",
      unit: "s",
      temporality: "delta",
      environments: ["local"],
      buckets: [0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300],
      attributes: {
        suite: {
          description: "Automated QA suite category.",
          values: [...QA_SUITES],
        },
        outcome: {
          description: "Aggregate suite run result.",
          values: ["pass", "fail", "error", "skipped"],
        },
      },
    },
    {
      name: "framekit.qa.assertions",
      purpose: "Count local automated QA assertion outcomes by suite category.",
      instrument: "counter",
      unit: "{assertion}",
      temporality: "delta",
      environments: ["local"],
      attributes: {
        suite: {
          description: "Automated QA suite category.",
          values: [...QA_SUITES],
        },
        outcome: {
          description: "Assertion result category.",
          values: ["pass", "fail", "skipped"],
        },
      },
    },
  ],
});

const METRIC_NAME_PATTERN = /^framekit(\.[a-z][a-z_]*)+$/;
const MINUTE_BUCKET_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):00Z$/;
const HOUR_BUCKET_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):00:00Z$/;

export function telemetryToolFamily(toolName: string): TelemetryToolFamily {
  if (typeof toolName !== "string" || toolName.length === 0) return "other";
  const prefix = toolName.split(".")[0] ?? "";
  return TOOL_FAMILY_SET.has(prefix) ? (prefix as TelemetryToolFamily) : "other";
}

export function validateTelemetryRegistry(registry: unknown): readonly TelemetryValidationIssue[] {
  const issues: TelemetryValidationIssue[] = [];
  if (!isPlainObject(registry)) {
    return [{ code: "invalid-registry", path: "$", message: "Telemetry registry must be an object." }];
  }

  if (registry.schemaVersion !== TELEMETRY_SCHEMA_VERSION) {
    issues.push({
      code: "unsupported-schema-version",
      path: "$.schemaVersion",
      message: `Expected schemaVersion ${TELEMETRY_SCHEMA_VERSION}.`,
    });
  }

  if (!Array.isArray(registry.metrics) || registry.metrics.length === 0) {
    issues.push({
      code: "invalid-metrics",
      path: "$.metrics",
      message: "Telemetry registry must define a non-empty metrics array.",
    });
    return issues;
  }

  const seenNames = new Set<string>();
  const maxValues = TELEMETRY_POLICY.aggregation.maxValuesPerAttribute;

  for (let index = 0; index < registry.metrics.length; index += 1) {
    const metric = registry.metrics[index];
    const basePath = `$.metrics[${index}]`;
    if (!isPlainObject(metric)) {
      issues.push({ code: "invalid-metric", path: basePath, message: "Metric definition must be an object." });
      continue;
    }

    if (typeof metric.name !== "string" || !METRIC_NAME_PATTERN.test(metric.name)) {
      issues.push({
        code: "invalid-metric-name",
        path: `${basePath}.name`,
        message: "Metric name must match framekit.<segment> naming.",
      });
    } else if (seenNames.has(metric.name)) {
      issues.push({
        code: "duplicate-metric",
        path: `${basePath}.name`,
        message: `Duplicate metric definition: ${metric.name}.`,
      });
    } else {
      seenNames.add(metric.name);
    }

    if (typeof metric.purpose !== "string" || metric.purpose.trim().length < 20) {
      issues.push({
        code: "missing-purpose",
        path: `${basePath}.purpose`,
        message: "Metric definition must include a clear purpose.",
      });
    }

    if (metric.instrument !== "counter" && metric.instrument !== "histogram" && metric.instrument !== "gauge") {
      issues.push({
        code: "unsupported-instrument",
        path: `${basePath}.instrument`,
        message: "Instrument must be counter, histogram, or gauge.",
      });
    }

    if (typeof metric.unit !== "string" || !SUPPORTED_UNIT_SET.has(metric.unit)) {
      issues.push({
        code: "unsupported-unit",
        path: `${basePath}.unit`,
        message: `Unsupported metric unit: ${String(metric.unit)}.`,
      });
    }

    const expectedTemporality = metric.instrument === "gauge" ? "none" : "delta";
    if (metric.temporality !== expectedTemporality) {
      issues.push({
        code: "invalid-temporality",
        path: `${basePath}.temporality`,
        message: `Instrument ${String(metric.instrument)} must use temporality ${expectedTemporality}.`,
      });
    }

    if (metric.instrument === "histogram") {
      if (
        !Array.isArray(metric.buckets) ||
        metric.buckets.length === 0 ||
        !metric.buckets.every(
          (bucket, bucketIndex) =>
            typeof bucket === "number" &&
            Number.isFinite(bucket) &&
            bucket > 0 &&
            (bucketIndex === 0 || bucket > (metric.buckets as number[])[bucketIndex - 1]!),
        )
      ) {
        issues.push({
          code: "invalid-buckets",
          path: `${basePath}.buckets`,
          message: "Histogram metrics must define strictly increasing positive buckets.",
        });
      }
    }

    if (
      !Array.isArray(metric.environments) ||
      metric.environments.length === 0 ||
      !metric.environments.every((env) => env === "local" || env === "production")
    ) {
      issues.push({
        code: "invalid-environments",
        path: `${basePath}.environments`,
        message: "Metric must explicitly declare allowed environments.",
      });
    }

    if (!isPlainObject(metric.attributes)) {
      issues.push({
        code: "invalid-attributes",
        path: `${basePath}.attributes`,
        message: "Metric attributes must be an object.",
      });
      continue;
    }

    for (const [key, definition] of Object.entries(metric.attributes)) {
      const attrPath = `${basePath}.attributes.${key}`;
      if (FORBIDDEN_ATTRIBUTE_KEY_SET.has(key)) {
        issues.push({
          code: "forbidden-attribute",
          path: attrPath,
          message: `Attribute key is forbidden by privacy policy: ${key}.`,
        });
      }
      if (!isPlainObject(definition)) {
        issues.push({
          code: "invalid-attribute-definition",
          path: attrPath,
          message: "Attribute definition must be an object.",
        });
        continue;
      }
      if (typeof definition.description !== "string" || definition.description.trim().length === 0) {
        issues.push({
          code: "missing-attribute-description",
          path: `${attrPath}.description`,
          message: "Attribute definition must include a description.",
        });
      }
      if (
        !Array.isArray(definition.values) ||
        definition.values.length === 0 ||
        definition.values.length > maxValues ||
        !definition.values.every((value) => typeof value === "string" && value.length > 0)
      ) {
        issues.push({
          code: "unbounded-attribute",
          path: `${attrPath}.values`,
          message: `Attribute ${key} must declare 1 to ${maxValues} bounded string values.`,
        });
      }
    }
  }

  return issues;
}

export function validateTelemetryRecord(
  record: unknown,
  options: ValidateTelemetryRecordOptions,
): TelemetryValidationResult {
  if (options.mode === "off") {
    return {
      valid: false,
      issues: [
        {
          code: "telemetry-disabled",
          path: "$",
          message: "Telemetry records are rejected while telemetry mode is off.",
        },
      ],
    };
  }

  if (!isPlainObject(record)) {
    return {
      valid: false,
      issues: [
        {
          code: "invalid-record",
          path: "$",
          message: "Telemetry record must be a plain object.",
        },
      ],
    };
  }

  const registry = options.registry ?? TELEMETRY_METRIC_REGISTRY;
  const issues: TelemetryValidationIssue[] = [];

  for (const field of Object.keys(record)) {
    if (FORBIDDEN_RECORD_FIELD_SET.has(field)) {
      issues.push({
        code: "forbidden-field",
        path: `$.${field}`,
        message: `Telemetry record field is forbidden by privacy policy: ${field}.`,
      });
    } else if (!ALLOWED_RECORD_FIELDS.has(field)) {
      issues.push({
        code: "unknown-field",
        path: `$.${field}`,
        message: `Unknown telemetry record field: ${field}.`,
      });
    }
  }

  if (record.schemaVersion !== registry.schemaVersion) {
    issues.push({
      code: "unsupported-schema-version",
      path: "$.schemaVersion",
      message: `Unsupported telemetry schemaVersion: ${String(record.schemaVersion)}.`,
    });
  }

  const definition =
    typeof record.metric === "string"
      ? registry.metrics.find((candidate) => candidate.name === record.metric)
      : undefined;

  if (!definition) {
    issues.push({
      code: "unknown-metric",
      path: "$.metric",
      message: `Unknown telemetry metric: ${String(record.metric)}.`,
    });
    return { valid: false, issues };
  }

  if (!definition.environments.includes(options.mode)) {
    issues.push({
      code: "local-only-metric",
      path: "$.metric",
      message: `Metric ${definition.name} is not permitted in ${options.mode} mode.`,
    });
  }

  if (!isValidMetricValue(record.value, definition)) {
    issues.push({
      code: "invalid-value",
      path: "$.value",
      message: `Invalid value for ${definition.instrument} metric ${definition.name}.`,
    });
  }

  if (!isValidTimeBucket(record.timeBucket, options.mode)) {
    issues.push({
      code: "invalid-time-bucket",
      path: "$.timeBucket",
      message: `Time bucket must match ${options.mode === "production" ? "UTC hour (PT1H)" : "UTC minute (PT1M)"} granularity.`,
    });
  }

  if (!isPlainObject(record.attributes)) {
    issues.push({
      code: "invalid-attributes",
      path: "$.attributes",
      message: "Telemetry attributes must be a plain object.",
    });
  } else {
    for (const [key, value] of Object.entries(record.attributes)) {
      const attrPath = `$.attributes.${key}`;
      if (FORBIDDEN_ATTRIBUTE_KEY_SET.has(key)) {
        issues.push({
          code: "forbidden-attribute",
          path: attrPath,
          message: `Forbidden attribute key: ${key}.`,
        });
        continue;
      }
      const attrDefinition = definition.attributes[key];
      if (!attrDefinition) {
        issues.push({
          code: "unknown-attribute",
          path: attrPath,
          message: `Unknown attribute key for ${definition.name}: ${key}.`,
        });
        continue;
      }
      if (typeof value !== "string" || !attrDefinition.values.includes(value)) {
        issues.push({
          code: "attribute-value-not-allowed",
          path: attrPath,
          message: `Attribute value for ${key} is outside the bounded enumeration.`,
        });
      }
    }

    for (const requiredKey of Object.keys(definition.attributes)) {
      if (!(requiredKey in record.attributes)) {
        issues.push({
          code: "missing-attribute",
          path: `$.attributes.${requiredKey}`,
          message: `Missing required attribute ${requiredKey} for ${definition.name}.`,
        });
      }
    }
  }

  return issues.length === 0 ? { valid: true } : { valid: false, issues };
}

function isValidMetricValue(value: unknown, definition: TelemetryMetricDefinition): boolean {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return false;
  }
  if (definition.instrument === "counter" && definition.unit.startsWith("{")) {
    return Number.isInteger(value);
  }
  return true;
}

function isValidTimeBucket(value: unknown, mode: TelemetryEnvironment): boolean {
  if (typeof value !== "string") return false;
  const pattern = mode === "production" ? HOUR_BUCKET_PATTERN : MINUTE_BUCKET_PATTERN;
  const match = pattern.exec(value);
  if (!match) return false;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return false;
  return new Date(parsed).toISOString().replace(".000Z", "Z") === value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const entry of Object.values(value as Record<string, unknown>)) {
      deepFreeze(entry);
    }
  }
  return value;
}
