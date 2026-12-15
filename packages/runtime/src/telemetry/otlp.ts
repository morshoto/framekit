import http from "node:http";
import {
  TELEMETRY_FORBIDDEN_ATTRIBUTE_KEYS,
  TELEMETRY_METRIC_REGISTRY,
  TELEMETRY_SCHEMA_VERSION,
  type TelemetryEnvironment,
  type TelemetryMetricDefinition,
  type TelemetryValidationIssue,
  type TelemetryValidationResult,
} from "./contract.js";
import {
  ALLOWED_TELEMETRY_RESOURCE_KEYS,
  ALLOWED_TELEMETRY_SERVICE_NAMES,
  sanitizeTelemetryServiceVersion,
  validateLocalOtlpEndpoint,
} from "./config.js";

export interface OtlpAnyValue {
  readonly stringValue?: string;
  readonly intValue?: string;
}

export interface OtlpKeyValue {
  readonly key: string;
  readonly value: OtlpAnyValue;
}

export interface OtlpNumberDataPoint {
  readonly attributes: readonly OtlpKeyValue[];
  readonly startTimeUnixNano?: string;
  readonly timeUnixNano: string;
  readonly asInt?: string;
  readonly asDouble?: number;
}

export interface OtlpHistogramDataPoint {
  readonly attributes: readonly OtlpKeyValue[];
  readonly startTimeUnixNano: string;
  readonly timeUnixNano: string;
  readonly count: string;
  readonly sum: number;
  readonly bucketCounts: readonly string[];
  readonly explicitBounds: readonly number[];
  readonly min: number;
  readonly max: number;
}

export interface OtlpSum {
  readonly dataPoints: readonly OtlpNumberDataPoint[];
  aggregationTemporality: number;
  readonly isMonotonic: boolean;
}

export interface OtlpHistogram {
  readonly dataPoints: readonly OtlpHistogramDataPoint[];
  aggregationTemporality: number;
}

export interface OtlpGauge {
  readonly dataPoints: readonly OtlpNumberDataPoint[];
}

export interface OtlpMetric {
  name: string;
  readonly description: string;
  readonly unit: string;
  readonly sum?: OtlpSum;
  readonly histogram?: OtlpHistogram;
  readonly gauge?: OtlpGauge;
}

export interface OtlpScopeMetrics {
  readonly scope: {
    readonly name: string;
    readonly version: string;
  };
  readonly metrics: OtlpMetric[];
}

export interface OtlpResourceMetrics {
  readonly resource: {
    readonly attributes: OtlpKeyValue[];
  };
  readonly scopeMetrics: OtlpScopeMetrics[];
}

export interface OtlpExportMetricsServiceRequest {
  readonly resourceMetrics: OtlpResourceMetrics[];
}

export interface TelemetryExportResult {
  readonly ok: boolean;
  readonly dropped?: boolean;
  readonly statusCode?: number;
}

export interface TelemetryExporter {
  export(payload: OtlpExportMetricsServiceRequest, timeoutMs: number): Promise<TelemetryExportResult>;
  shutdown?(timeoutMs: number): Promise<void>;
}

const ALLOWED_RESOURCE_KEY_SET = new Set<string>(ALLOWED_TELEMETRY_RESOURCE_KEYS);
const ALLOWED_SERVICE_NAME_SET = new Set<string>(ALLOWED_TELEMETRY_SERVICE_NAMES);
const FORBIDDEN_KEY_SET = new Set<string>(TELEMETRY_FORBIDDEN_ATTRIBUTE_KEYS);
const METRIC_BY_NAME = new Map<string, TelemetryMetricDefinition>(
  TELEMETRY_METRIC_REGISTRY.metrics.map((metric) => [metric.name, metric]),
);
const OTLP_DELTA_TEMPORALITY = 1;

export function validateOtlpExportPayload(
  payload: unknown,
  options: { readonly mode: TelemetryEnvironment },
): TelemetryValidationResult {
  const issues: TelemetryValidationIssue[] = [];
  if (!isPlainObject(payload) || !Array.isArray(payload.resourceMetrics) || payload.resourceMetrics.length === 0) {
    return {
      valid: false,
      issues: [{ code: "invalid-otlp-payload", path: "$.resourceMetrics", message: "OTLP payload must contain resourceMetrics." }],
    };
  }

  for (let rmIndex = 0; rmIndex < payload.resourceMetrics.length; rmIndex += 1) {
    const rm = payload.resourceMetrics[rmIndex];
    const rmPath = `$.resourceMetrics[${rmIndex}]`;
    if (!isPlainObject(rm) || !isPlainObject(rm.resource) || !Array.isArray(rm.resource.attributes)) {
      issues.push({ code: "invalid-resource", path: `${rmPath}.resource`, message: "OTLP resourceMetrics must include resource.attributes." });
      continue;
    }

    const seenResourceKeys = new Set<string>();
    for (let attrIndex = 0; attrIndex < rm.resource.attributes.length; attrIndex += 1) {
      const attr = rm.resource.attributes[attrIndex];
      const attrPath = `${rmPath}.resource.attributes[${attrIndex}]`;
      if (!isPlainObject(attr) || typeof attr.key !== "string" || !isPlainObject(attr.value)) {
        issues.push({ code: "invalid-resource-attribute", path: attrPath, message: "Resource attribute must be a key/value object." });
        continue;
      }
      if (FORBIDDEN_KEY_SET.has(attr.key)) {
        issues.push({ code: "forbidden-attribute", path: attrPath, message: `Forbidden resource attribute: ${attr.key}.` });
        continue;
      }
      if (!ALLOWED_RESOURCE_KEY_SET.has(attr.key)) {
        issues.push({ code: "unknown-resource-attribute", path: attrPath, message: `Unlisted resource attribute: ${attr.key}.` });
        continue;
      }
      seenResourceKeys.add(attr.key);

      if (attr.key === "service.name") {
        if (typeof attr.value.stringValue !== "string" || !ALLOWED_SERVICE_NAME_SET.has(attr.value.stringValue)) {
          issues.push({ code: "invalid-service-name", path: attrPath, message: "Invalid service.name resource value." });
        }
      } else if (attr.key === "service.version") {
        const version = attr.value.stringValue;
        if (typeof version !== "string" || (version !== "unknown" && sanitizeTelemetryServiceVersion(version) !== version)) {
          issues.push({ code: "invalid-service-version", path: attrPath, message: "Invalid service.version resource value." });
        }
      } else if (attr.key === "deployment.environment.name") {
        if (attr.value.stringValue !== options.mode) {
          issues.push({ code: "invalid-environment", path: attrPath, message: "deployment.environment.name must match telemetry mode." });
        }
      } else if (attr.key === "framekit.telemetry.schema_version") {
        if (attr.value.intValue !== String(TELEMETRY_SCHEMA_VERSION)) {
          issues.push({ code: "unsupported-schema-version", path: attrPath, message: "Unsupported schema version in resource." });
        }
      }
    }

    for (const requiredKey of ALLOWED_TELEMETRY_RESOURCE_KEYS) {
      if (!seenResourceKeys.has(requiredKey)) {
        issues.push({ code: "missing-resource-attribute", path: `${rmPath}.resource`, message: `Missing resource attribute: ${requiredKey}.` });
      }
    }

    if (!Array.isArray(rm.scopeMetrics)) {
      issues.push({ code: "invalid-scope-metrics", path: `${rmPath}.scopeMetrics`, message: "OTLP scopeMetrics must be an array." });
      continue;
    }

    for (let smIndex = 0; smIndex < rm.scopeMetrics.length; smIndex += 1) {
      const sm = rm.scopeMetrics[smIndex];
      const smPath = `${rmPath}.scopeMetrics[${smIndex}]`;
      if (!isPlainObject(sm) || !Array.isArray(sm.metrics)) {
        issues.push({ code: "invalid-scope-metrics", path: smPath, message: "OTLP scopeMetrics entry must contain metrics array." });
        continue;
      }

      for (let mIndex = 0; mIndex < sm.metrics.length; mIndex += 1) {
        const metric = sm.metrics[mIndex];
        const mPath = `${smPath}.metrics[${mIndex}]`;
        validateOtlpMetric(metric, mPath, options.mode, issues);
      }
    }
  }

  return issues.length === 0 ? { valid: true } : { valid: false, issues };
}

function validateOtlpMetric(
  metric: unknown,
  path: string,
  mode: TelemetryEnvironment,
  issues: TelemetryValidationIssue[],
): void {
  if (!isPlainObject(metric) || typeof metric.name !== "string") {
    issues.push({ code: "invalid-metric", path, message: "OTLP metric must be an object with a name." });
    return;
  }

  const definition = METRIC_BY_NAME.get(metric.name);
  if (!definition) {
    issues.push({ code: "unknown-metric", path: `${path}.name`, message: `Unknown telemetry metric: ${metric.name}.` });
    return;
  }

  if (!definition.environments.includes(mode)) {
    issues.push({ code: "local-only-metric", path: `${path}.name`, message: `Metric ${metric.name} is not permitted in ${mode} mode.` });
  }

  if (metric.unit !== definition.unit) {
    issues.push({ code: "invalid-unit", path: `${path}.unit`, message: `Expected unit ${definition.unit} for ${metric.name}.` });
  }

  if (definition.instrument === "counter") {
    const sum = metric.sum;
    if (!isPlainObject(sum) || !Array.isArray(sum.dataPoints)) {
      issues.push({ code: "invalid-instrument", path: `${path}.sum`, message: `Counter ${metric.name} must encode OTLP sum.` });
      return;
    }
    if (sum.aggregationTemporality !== OTLP_DELTA_TEMPORALITY || sum.isMonotonic !== true) {
      issues.push({ code: "invalid-temporality", path: `${path}.sum`, message: `Counter ${metric.name} must use monotonic delta temporality.` });
    }
    for (let i = 0; i < sum.dataPoints.length; i += 1) {
      const point = sum.dataPoints[i];
      validateDataPointAttributes(point, `${path}.sum.dataPoints[${i}]`, definition, issues);
    }
  } else if (definition.instrument === "histogram") {
    const histogram = metric.histogram;
    if (!isPlainObject(histogram) || !Array.isArray(histogram.dataPoints)) {
      issues.push({ code: "invalid-instrument", path: `${path}.histogram`, message: `Histogram ${metric.name} must encode OTLP histogram.` });
      return;
    }
    if (histogram.aggregationTemporality !== OTLP_DELTA_TEMPORALITY) {
      issues.push({ code: "invalid-temporality", path: `${path}.histogram`, message: `Histogram ${metric.name} must use delta temporality.` });
    }
    const expectedBounds = definition.buckets ?? [];
    for (let i = 0; i < histogram.dataPoints.length; i += 1) {
      const point = histogram.dataPoints[i];
      const pointPath = `${path}.histogram.dataPoints[${i}]`;
      validateDataPointAttributes(point, pointPath, definition, issues);
      if (
        !isPlainObject(point)
        || !Array.isArray(point.explicitBounds)
        || !Array.isArray(point.bucketCounts)
        || point.explicitBounds.length !== expectedBounds.length
        || point.bucketCounts.length !== expectedBounds.length + 1
        || !point.explicitBounds.every((bound, idx) => bound === expectedBounds[idx])
      ) {
        issues.push({ code: "invalid-buckets", path: pointPath, message: `Histogram ${metric.name} bounds do not match registry.` });
      }
    }
  } else if (definition.instrument === "gauge") {
    const gauge = metric.gauge;
    if (!isPlainObject(gauge) || !Array.isArray(gauge.dataPoints)) {
      issues.push({ code: "invalid-instrument", path: `${path}.gauge`, message: `Gauge ${metric.name} must encode OTLP gauge.` });
      return;
    }
    for (let i = 0; i < gauge.dataPoints.length; i += 1) {
      const point = gauge.dataPoints[i];
      validateDataPointAttributes(point, `${path}.gauge.dataPoints[${i}]`, definition, issues);
    }
  }
}

function validateDataPointAttributes(
  point: unknown,
  path: string,
  definition: TelemetryMetricDefinition,
  issues: TelemetryValidationIssue[],
): void {
  if (!isPlainObject(point) || !Array.isArray(point.attributes)) {
    issues.push({ code: "invalid-attributes", path: `${path}.attributes`, message: "Datapoint attributes must be an array." });
    return;
  }

  const seenKeys = new Set<string>();
  for (let i = 0; i < point.attributes.length; i += 1) {
    const entry = point.attributes[i];
    const entryPath = `${path}.attributes[${i}]`;
    if (!isPlainObject(entry) || typeof entry.key !== "string" || !isPlainObject(entry.value)) {
      issues.push({ code: "invalid-attributes", path: entryPath, message: "Attribute entry must be a key/value object." });
      continue;
    }
    if (FORBIDDEN_KEY_SET.has(entry.key)) {
      issues.push({ code: "forbidden-attribute", path: entryPath, message: `Forbidden attribute key: ${entry.key}.` });
      continue;
    }
    const attrDef = definition.attributes[entry.key];
    if (!attrDef) {
      issues.push({ code: "unknown-attribute", path: entryPath, message: `Unknown attribute key for ${definition.name}: ${entry.key}.` });
      continue;
    }
    if (typeof entry.value.stringValue !== "string" || !attrDef.values.includes(entry.value.stringValue)) {
      issues.push({ code: "attribute-value-not-allowed", path: entryPath, message: `Disallowed value for ${entry.key}.` });
      continue;
    }
    seenKeys.add(entry.key);
  }

  for (const requiredKey of Object.keys(definition.attributes)) {
    if (!seenKeys.has(requiredKey)) {
      issues.push({ code: "missing-attribute", path: `${path}.attributes`, message: `Missing attribute ${requiredKey} for ${definition.name}.` });
    }
  }
}

export class NoopTelemetryExporter implements TelemetryExporter {
  public async export(): Promise<TelemetryExportResult> {
    return { ok: true };
  }

  public async shutdown(): Promise<void> {}
}

export class InMemoryTelemetryExporter implements TelemetryExporter {
  public readonly payloads: OtlpExportMetricsServiceRequest[] = [];
  private readonly maxPayloads: number;

  public constructor(maxPayloads = 64) {
    this.maxPayloads = Math.max(1, Math.min(256, Math.trunc(maxPayloads)));
  }

  public async export(payload: OtlpExportMetricsServiceRequest): Promise<TelemetryExportResult> {
    if (this.payloads.length >= this.maxPayloads) {
      this.payloads.shift();
    }
    this.payloads.push(structuredClone(payload));
    return { ok: true, statusCode: 200 };
  }

  public async shutdown(): Promise<void> {}
}

export class LocalOtlpHttpExporter implements TelemetryExporter {
  private readonly endpoint: string | undefined;
  private readonly activeRequests = new Set<http.ClientRequest>();
  private closed = false;

  public constructor(endpoint: string) {
    this.endpoint = validateLocalOtlpEndpoint(endpoint);
  }

  public async export(payload: OtlpExportMetricsServiceRequest, timeoutMs: number): Promise<TelemetryExportResult> {
    if (this.closed || !this.endpoint) {
      return { ok: false, dropped: true };
    }

    const body = JSON.stringify(payload);
    const bodyBytes = Buffer.byteLength(body, "utf8");
    const url = new URL(this.endpoint);

    return new Promise<TelemetryExportResult>((resolve) => {
      let settled = false;
      const finish = (result: TelemetryExportResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeRequests.delete(request);
        resolve(result);
      };

      const hostname = url.hostname === "localhost" ? "127.0.0.1" : url.hostname.replace(/^\[|\]$/g, "");
      const request = http.request(
        {
          protocol: "http:",
          hostname,
          port: url.port ? Number(url.port) : 80,
          path: url.pathname,
          method: "POST",
          agent: false,
          headers: {
            "content-type": "application/json",
            "content-length": String(bodyBytes),
          },
        },
        (response) => {
          const statusCode = response.statusCode ?? 0;
          response.resume();
          response.once("end", () => {
            finish(statusCode >= 200 && statusCode < 300 ? { ok: true, statusCode } : { ok: false, dropped: true, statusCode });
          });
          response.once("error", () => {
            finish({ ok: false, dropped: true, statusCode });
          });
        },
      );

      this.activeRequests.add(request);

      const timer = setTimeout(() => {
        request.destroy();
        finish({ ok: false, dropped: true });
      }, Math.max(25, timeoutMs));
      timer.unref();

      request.once("error", () => {
        finish({ ok: false, dropped: true });
      });
      request.once("close", () => {
        finish({ ok: false, dropped: true });
      });

      try {
        request.end(body);
      } catch {
        request.destroy();
        finish({ ok: false, dropped: true });
      }
    });
  }

  public async shutdown(): Promise<void> {
    this.closed = true;
    for (const request of this.activeRequests) {
      try {
        request.destroy();
      } catch {
        // Ignore cleanup errors during bounded shutdown.
      }
    }
    this.activeRequests.clear();
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
