import { TELEMETRY_POLICY, TELEMETRY_SCHEMA_VERSION, type TelemetryMode } from "./contract.js";

export const DEFAULT_LOCAL_OTLP_ENDPOINT = "http://127.0.0.1:4318/v1/metrics" as const;

export const ALLOWED_TELEMETRY_SERVICE_NAMES = Object.freeze([
  "framekit-mcp",
  "framekit-cli",
  "framekit-qa",
] as const);

export type TelemetryServiceName = (typeof ALLOWED_TELEMETRY_SERVICE_NAMES)[number];

export const ALLOWED_TELEMETRY_RESOURCE_KEYS = Object.freeze([
  "service.name",
  "service.version",
  "deployment.environment.name",
  "framekit.telemetry.schema_version",
] as const);

const SERVICE_NAME_SET = new Set<string>(ALLOWED_TELEMETRY_SERVICE_NAMES);
const SEMVER_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]{1,24})?(?:\+[0-9A-Za-z.-]{1,16})?$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface TelemetryResourceInput {
  readonly serviceName?: TelemetryServiceName;
  readonly serviceVersion?: string;
}

export interface TelemetryResourceAttributes {
  readonly "service.name": TelemetryServiceName;
  readonly "service.version": string;
  readonly "deployment.environment.name": "local";
  readonly "framekit.telemetry.schema_version": typeof TELEMETRY_SCHEMA_VERSION;
}

export interface TelemetryConfig {
  readonly mode: "off" | "local";
  readonly endpoint: string | undefined;
  readonly exportTimeoutMs: number;
  readonly shutdownTimeoutMs: number;
  readonly exportIntervalMs: number;
  readonly maxSeriesPerMetric: number;
  readonly maxPendingBatches: number;
  readonly maxQueueBytes: number;
  readonly collectProcessMetrics: boolean;
  readonly resource: TelemetryResourceAttributes;
}

export interface ParseTelemetryConfigOverrides {
  readonly mode?: TelemetryMode | string;
  readonly endpoint?: string;
  readonly hasCustomExporter?: boolean;
  readonly exportTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly exportIntervalMs?: number;
  readonly maxSeriesPerMetric?: number;
  readonly maxPendingBatches?: number;
  readonly maxQueueBytes?: number;
  readonly collectProcessMetrics?: boolean;
  readonly resource?: TelemetryResourceInput;
}

export function sanitizeTelemetryServiceName(value: unknown): TelemetryServiceName {
  return typeof value === "string" && SERVICE_NAME_SET.has(value)
    ? (value as TelemetryServiceName)
    : "framekit-mcp";
}

export function sanitizeTelemetryServiceVersion(value: unknown): string {
  if (typeof value !== "string") return "unknown";
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 32 || !SEMVER_PATTERN.test(trimmed)) {
    return "unknown";
  }
  return trimmed;
}

export function buildExplicitResourceAttributes(input?: TelemetryResourceInput): TelemetryResourceAttributes {
  return Object.freeze({
    "service.name": sanitizeTelemetryServiceName(input?.serviceName),
    "service.version": sanitizeTelemetryServiceVersion(input?.serviceVersion),
    "deployment.environment.name": "local",
    "framekit.telemetry.schema_version": TELEMETRY_SCHEMA_VERSION,
  });
}

/**
 * Validates and normalizes a local OTLP/HTTP endpoint.
 * Only credential-free `http:` loopback URLs are permitted; all others fail closed.
 */
export function validateLocalOtlpEndpoint(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 256) return undefined;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }

  if (parsed.protocol !== "http:") return undefined;
  if (parsed.username !== "" || parsed.password !== "") return undefined;
  if (parsed.search !== "" || parsed.hash !== "") return undefined;
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return undefined;

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  if (cleanPath === "" || cleanPath === "/") {
    parsed.pathname = "/v1/metrics";
  } else if (cleanPath.endsWith("/v1/metrics")) {
    parsed.pathname = cleanPath;
  } else {
    parsed.pathname = `${cleanPath}/v1/metrics`;
  }

  return parsed.toString();
}

export function parseTelemetryConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides: ParseTelemetryConfigOverrides = {},
): TelemetryConfig {
  const maxExportTimeoutMs = TELEMETRY_POLICY.overheadBudget.maxExportTimeoutMs;
  const maxAllowedSeries = TELEMETRY_POLICY.aggregation.maxSeriesPerMetric;
  const resource = buildExplicitResourceAttributes(overrides.resource);

  const exportTimeoutMs = clampInteger(overrides.exportTimeoutMs, 1000, 50, maxExportTimeoutMs);
  const shutdownTimeoutMs = clampInteger(overrides.shutdownTimeoutMs, 1000, 50, maxExportTimeoutMs);
  const exportIntervalMs = overrides.exportIntervalMs === 0
    ? 0
    : clampInteger(overrides.exportIntervalMs, 10_000, 50, 300_000);
  const maxSeriesPerMetric = clampInteger(overrides.maxSeriesPerMetric, maxAllowedSeries, 1, maxAllowedSeries);
  const maxPendingBatches = clampInteger(overrides.maxPendingBatches, 8, 1, 32);
  const maxQueueBytes = clampInteger(overrides.maxQueueBytes, 256 * 1024, 4096, 1024 * 1024);
  const collectProcessMetrics = overrides.collectProcessMetrics ?? true;

  const rawMode = (overrides.mode ?? env.FRAMEKIT_TELEMETRY_MODE ?? TELEMETRY_POLICY.defaultMode)
    .trim()
    .toLowerCase();

  // Production telemetry remains inactive until T05 (#944) and activation gates pass.
  if (rawMode !== "local") {
    return Object.freeze({
      mode: "off",
      endpoint: undefined,
      exportTimeoutMs,
      shutdownTimeoutMs,
      exportIntervalMs: 0,
      maxSeriesPerMetric,
      maxPendingBatches,
      maxQueueBytes,
      collectProcessMetrics: false,
      resource,
    });
  }

  const rawEndpoint = overrides.endpoint ?? env.FRAMEKIT_TELEMETRY_OTLP_ENDPOINT ?? DEFAULT_LOCAL_OTLP_ENDPOINT;
  const validatedEndpoint = validateLocalOtlpEndpoint(rawEndpoint);
  if (!validatedEndpoint && !overrides.hasCustomExporter) {
    return Object.freeze({
      mode: "off",
      endpoint: undefined,
      exportTimeoutMs,
      shutdownTimeoutMs,
      exportIntervalMs: 0,
      maxSeriesPerMetric,
      maxPendingBatches,
      maxQueueBytes,
      collectProcessMetrics: false,
      resource,
    });
  }

  return Object.freeze({
    mode: "local",
    endpoint: validatedEndpoint,
    exportTimeoutMs,
    shutdownTimeoutMs,
    exportIntervalMs,
    maxSeriesPerMetric,
    maxPendingBatches,
    maxQueueBytes,
    collectProcessMetrics,
    resource,
  });
}

function clampInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}
