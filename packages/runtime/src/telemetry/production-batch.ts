import { TELEMETRY_METRIC_REGISTRY, TELEMETRY_POLICY, TELEMETRY_SCHEMA_VERSION, validateTelemetryRecord } from "./contract.js";
import type { OtlpExportMetricsServiceRequest } from "./otlp.js";

export const MAX_PRODUCTION_TELEMETRY_BYTES = 32 * 1024;
const MAX_POINTS = 128;
const MAX_COUNT_PER_POINT = 1_000;
const HOUR_MS = 60 * 60 * 1000;

const PRODUCTION_METRICS = new Map(TELEMETRY_METRIC_REGISTRY.metrics
  .filter((metric) => metric.environments.includes("production") && metric.instrument !== "gauge")
  .map((metric) => [metric.name, metric]));

interface Dimensions {
  readonly metric: string;
  readonly attributes: Readonly<Record<string, string>>;
}

export type ProductionTelemetryPoint = Dimensions & (
  { readonly value: number; readonly buckets?: never } |
  { readonly value?: never; readonly buckets: readonly number[] }
);

export interface ProductionTelemetryBatch {
  readonly schemaVersion: typeof TELEMETRY_SCHEMA_VERSION;
  readonly temporality: "delta";
  readonly timeBucket: string;
  readonly points: readonly ProductionTelemetryPoint[];
}

export function decodeProductionTelemetryBatch(body: string, nowMs: number): ProductionTelemetryBatch | undefined {
  if (Buffer.byteLength(body) > MAX_PRODUCTION_TELEMETRY_BYTES) return undefined;

  let input: unknown;
  try {
    input = JSON.parse(body);
  } catch {
    return undefined;
  }
  return validateBatch(input, nowMs);
}

export function encodeProductionTelemetryBatch(
  payload: OtlpExportMetricsServiceRequest,
  nowMs: number,
): ProductionTelemetryBatch | undefined {
  if (!isValidTime(nowMs)) return undefined;
  // Use the snapshot hour. Precise operation times and resources never enter the wire format.
  const timeBucket = new Date(Math.floor(nowMs / HOUR_MS) * HOUR_MS).toISOString().replace(".000Z", "Z");
  const points: ProductionTelemetryPoint[] = [];
  for (const resource of payload.resourceMetrics) {
    for (const scope of resource.scopeMetrics) {
      for (const metric of scope.metrics) {
        const definition = PRODUCTION_METRICS.get(metric.name);
        if (definition?.instrument === "counter" && metric.sum?.aggregationTemporality === 1 && metric.sum.isMonotonic) {
          for (const point of metric.sum.dataPoints) {
            points.push({
              metric: metric.name,
              attributes: stringAttributes(point.attributes),
              value: point.asInt === undefined ? (point.asDouble ?? NaN) : Number(point.asInt),
            });
          }
        } else if (definition?.instrument === "histogram" && metric.histogram?.aggregationTemporality === 1) {
          for (const point of metric.histogram.dataPoints) {
            if (point.explicitBounds.length !== definition.buckets?.length ||
              !point.explicitBounds.every((bound, index) => bound === definition.buckets?.[index])) return undefined;
            const buckets = point.bucketCounts.map(Number);
            if (buckets.reduce((total, count) => total + count, 0) !== Number(point.count)) return undefined;
            points.push({ metric: metric.name, attributes: stringAttributes(point.attributes), buckets });
          }
        } else if (definition) {
          return undefined;
        }
      }
    }
  }
  const batch = validateBatch({ schemaVersion: TELEMETRY_SCHEMA_VERSION, temporality: "delta", timeBucket, points }, nowMs);
  return batch && Buffer.byteLength(JSON.stringify(batch)) <= MAX_PRODUCTION_TELEMETRY_BYTES ? batch : undefined;
}

function validateBatch(input: unknown, nowMs: number): ProductionTelemetryBatch | undefined {
  if (!isValidTime(nowMs) || !isObject(input) || Object.keys(input).length !== 4
    || input.schemaVersion !== TELEMETRY_SCHEMA_VERSION || input.temporality !== "delta"
    || typeof input.timeBucket !== "string" || !Array.isArray(input.points)
    || input.points.length === 0 || input.points.length > MAX_POINTS) return undefined;
  const { schemaVersion, temporality, timeBucket } = input;
  const bucketMs = Date.parse(timeBucket);
  const oldestAcceptedHourMs = telemetryLateArrivalCutoff(nowMs);
  if (bucketMs !== oldestAcceptedHourMs && bucketMs !== oldestAcceptedHourMs + HOUR_MS) return undefined;

  const points = normalizePoints(input.points, timeBucket, MAX_COUNT_PER_POINT);
  return points && { schemaVersion, temporality, timeBucket, points };
}

export const MAX_HOURLY_OBSERVATIONS = 10_000_000;

/** Revalidate sealed or in-progress storage independently of the intake clock. */
export function normalizeHourlyTelemetryPoints(input: unknown, timeBucket: string): ProductionTelemetryPoint[] | undefined {
  if (!Array.isArray(input) || input.length === 0 ||
      input.length > PRODUCTION_METRICS.size * TELEMETRY_POLICY.aggregation.maxSeriesPerMetric) return undefined;
  return normalizePoints(input, timeBucket, MAX_HOURLY_OBSERVATIONS);
}

function normalizePoints(input: unknown[], timeBucket: string, limit: number): ProductionTelemetryPoint[] | undefined {
  const points: ProductionTelemetryPoint[] = [];
  const seen = new Set<string>();
  const series = new Map<string, number>();
  for (const point of input) {
    if (!isObject(point) || Object.keys(point).length !== 3 || typeof point.metric !== "string"
      || !isObject(point.attributes)) return undefined;
    const definition = PRODUCTION_METRICS.get(point.metric);
    if (!definition || Object.keys(point.attributes).length !== Object.keys(definition.attributes).length) return undefined;

    let value: number;
    const buckets = point.buckets;
    if (definition.instrument === "histogram") {
      if (!Array.isArray(buckets) || buckets.length !== definition.buckets!.length + 1
        || !buckets.every((count) => Number.isSafeInteger(count) && count >= 0)) return undefined;
      value = buckets.reduce((total, count) => total + count, 0);
    } else {
      if (typeof point.value !== "number") return undefined;
      value = point.value;
    }
    if (!Number.isSafeInteger(value) || value < 1 || value > limit) return undefined;
    const attributes: Record<string, string> = {};
    for (const key of Object.keys(definition.attributes).sort()) {
      const observed = point.attributes[key];
      if (typeof observed !== "string" || !Object.hasOwn(point.attributes, key)) return undefined;
      attributes[key] = observed;
    }
    if (!validateTelemetryRecord({
      schemaVersion: TELEMETRY_SCHEMA_VERSION, timeBucket, metric: point.metric, attributes, value,
    }, { mode: "production" }).valid) return undefined;

    const key = JSON.stringify([point.metric, attributes]);
    if (seen.has(key)) return undefined;
    seen.add(key);
    const total = (series.get(point.metric) ?? 0) + 1;
    if (total > TELEMETRY_POLICY.aggregation.maxSeriesPerMetric) return undefined;
    series.set(point.metric, total);
    points.push(Array.isArray(buckets) ? { metric: point.metric, attributes, buckets } : { metric: point.metric, attributes, value });
  }
  return points;
}

function stringAttributes(attributes: readonly { key: string; value: { stringValue?: string } }[]): Record<string, string> {
  return Object.fromEntries(attributes.map(({ key, value }) => [key, value.stringValue ?? ""]));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

/** Start of the previous UTC hour, the oldest bucket still open to intake. */
export function telemetryLateArrivalCutoff(nowMs: number): number {
  return isValidTime(nowMs) ? (Math.floor(nowMs / HOUR_MS) - 1) * HOUR_MS : NaN;
}

function isValidTime(nowMs: number): boolean {
  return Number.isFinite(nowMs) && nowMs >= HOUR_MS && nowMs <= 8.64e15 - HOUR_MS;
}
