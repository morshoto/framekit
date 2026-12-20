import { createConsentGatedProductionExporter } from "./production-exporter.js";
import { resolveTelemetryConsent } from "./consent.js";
import {
  TELEMETRY_METRIC_REGISTRY,
  TELEMETRY_POLICY,
  TELEMETRY_SCHEMA_VERSION,
  telemetryToolFamily,
  type TelemetryMetricDefinition,
} from "./contract.js";
import {
  parseTelemetryConfig,
  type ParseTelemetryConfigOverrides,
  type TelemetryConfig,
  type TelemetryResourceInput,
} from "./config.js";
import {
  LocalOtlpHttpExporter,
  NoopTelemetryExporter,
  validateOtlpExportPayload,
  type OtlpExportMetricsServiceRequest,
  type OtlpHistogramDataPoint,
  type OtlpKeyValue,
  type OtlpMetric,
  type OtlpNumberDataPoint,
  type TelemetryExporter,
} from "./otlp.js";

export type TelemetryMcpToolOutcome = "ok" | "invalid_input" | "unavailable" | "failed" | "cancelled";
export type TelemetryEditorMode = "fixture" | "fcpxml" | "headless" | "final_cut_native" | "simulated_native" | "unknown";
export type TelemetryTransport = "stdio" | "other";
export type TelemetryInstallChannel = "source" | "npm" | "other";
export type TelemetryAnalysisKind = "speech" | "audio" | "visual" | "media" | "other";
export type TelemetryAnalysisOutcome = "ok" | "unavailable" | "failed" | "cancelled";
export type TelemetryPlanStage = "generated" | "approved" | "executed";
export type TelemetryPlanOutcome = "ok" | "rejected" | "unavailable" | "failed";
export type TelemetryOperationPhase = "attempted" | "completed" | "verified";
export type TelemetryRenderOutcome = "ok" | "unavailable" | "failed" | "cancelled";
export type TelemetryRenderBackend = "headless" | "final_cut_native" | "fixture" | "other";
export type TelemetryFcpxmlOutcome = "ok" | "invalid_input" | "failed";
export type TelemetryNativeConnectionFailureReason =
  | "socket_unavailable"
  | "timeout"
  | "protocol_error"
  | "capability_unavailable"
  | "bridge_disconnected"
  | "other";
export type TelemetryNativeOutcome = "ok" | "uncertain" | "unavailable" | "failed" | "cancelled";
export type TelemetryQaSuite =
  | "unit"
  | "contract"
  | "integration"
  | "fixture_e2e"
  | "headless"
  | "simulated_native"
  | "headed_native"
  | "other";
export type TelemetryQaRunOutcome = "pass" | "fail" | "error" | "skipped";
export type TelemetryQaAssertionOutcome = "pass" | "fail" | "skipped";

export interface TelemetryDiagnostics {
  readonly mode: "off" | "local" | "production";
  readonly active: boolean;
  readonly droppedMetrics: number;
  readonly droppedBatches: number;
  readonly exportedBatches: number;
  readonly exportSuccesses: number;
  readonly exportFailures: number;
}

export interface FramekitTelemetry {
  readonly mode: "off" | "local" | "production";
  recordServerStart(input: {
    readonly transport: TelemetryTransport;
    readonly editorMode: TelemetryEditorMode;
    readonly installChannel: TelemetryInstallChannel;
  }): void;
  recordMcpToolExecution(input: {
    readonly toolName: string;
    readonly outcome: TelemetryMcpToolOutcome;
    readonly editorMode: TelemetryEditorMode;
    readonly durationSeconds: number;
  }): void;
  recordAnalysisCompletion(input: {
    readonly analysisKind: TelemetryAnalysisKind;
    readonly outcome: TelemetryAnalysisOutcome;
  }): void;
  recordPlanLifecycle(input: {
    readonly stage: TelemetryPlanStage;
    readonly outcome: TelemetryPlanOutcome;
  }): void;
  recordRenderOperation(input: {
    readonly phase: TelemetryOperationPhase;
    readonly outcome: TelemetryRenderOutcome;
    readonly backend: TelemetryRenderBackend;
  }): void;
  recordFcpxmlExport(input: {
    readonly phase: TelemetryOperationPhase;
    readonly outcome: TelemetryFcpxmlOutcome;
  }): void;
  recordNativeConnectionFailure(input: {
    readonly reason: TelemetryNativeConnectionFailureReason;
  }): void;
  recordNativeOperation(input: {
    readonly phase: TelemetryOperationPhase;
    readonly outcome: TelemetryNativeOutcome;
  }): void;
  recordQaRunDuration(input: {
    readonly suite: TelemetryQaSuite;
    readonly outcome: TelemetryQaRunOutcome;
    readonly durationSeconds: number;
  }): void;
  recordQaAssertion(input: {
    readonly suite: TelemetryQaSuite;
    readonly outcome: TelemetryQaAssertionOutcome;
    readonly count?: number;
  }): void;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  getDiagnostics(): TelemetryDiagnostics;
}

export interface CreateTelemetryOptions extends Omit<ParseTelemetryConfigOverrides, "hasCustomExporter"> {
  readonly exporter?: TelemetryExporter;
  readonly resource?: TelemetryResourceInput;
}

interface CounterSeries {
  readonly attributes: Readonly<Record<string, string>>;
  value: number;
}

interface HistogramSeries {
  readonly attributes: Readonly<Record<string, string>>;
  count: number;
  sum: number;
  min: number;
  max: number;
  readonly bucketCounts: number[];
}

interface GaugeSeries {
  readonly attributes: Readonly<Record<string, string>>;
  value: number;
}

interface QueuedBatch {
  readonly payload: OtlpExportMetricsServiceRequest;
  readonly resolve: () => void;
}

const METRIC_DEFINITIONS = new Map<string, TelemetryMetricDefinition>(
  TELEMETRY_METRIC_REGISTRY.metrics.map((metric) => [metric.name, metric]),
);

const ALLOWED_ATTRIBUTE_VALUE_SETS = new Map<string, Map<string, Set<string>>>(
  TELEMETRY_METRIC_REGISTRY.metrics.map((metric) => [
    metric.name,
    new Map(Object.entries(metric.attributes).map(([key, attr]) => [key, new Set(attr.values)])),
  ]),
);

const OTLP_DELTA_TEMPORALITY = 1;
const SCOPE_NAME = "framekit.telemetry";
const SCOPE_VERSION = String(TELEMETRY_SCHEMA_VERSION);

class NoopTelemetry implements FramekitTelemetry {
  public readonly mode = "off" as const;

  public recordServerStart(): void {}
  public recordMcpToolExecution(): void {}
  public recordAnalysisCompletion(): void {}
  public recordPlanLifecycle(): void {}
  public recordRenderOperation(): void {}
  public recordFcpxmlExport(): void {}
  public recordNativeConnectionFailure(): void {}
  public recordNativeOperation(): void {}
  public recordQaRunDuration(): void {}
  public recordQaAssertion(): void {}

  public async flush(): Promise<void> {}
  public async shutdown(): Promise<void> {}

  public getDiagnostics(): TelemetryDiagnostics {
    return Object.freeze({
      mode: "off",
      active: false,
      droppedMetrics: 0,
      droppedBatches: 0,
      exportedBatches: 0,
      exportSuccesses: 0,
      exportFailures: 0,
    });
  }
}

class BufferedTelemetry implements FramekitTelemetry {

  private readonly config: TelemetryConfig;
  private readonly exporter: TelemetryExporter;
  private readonly resourceAttributes: readonly OtlpKeyValue[];

  private counters = new Map<string, Map<string, CounterSeries>>();
  private histograms = new Map<string, Map<string, HistogramSeries>>();
  private gauges = new Map<string, Map<string, GaugeSeries>>();
  private windowStartUnixNano = nowUnixNano();
  private lastCpuUsage = process.cpuUsage();

  private readonly pendingQueue: QueuedBatch[] = [];
  private draining = false;
  private drainPromise: Promise<void> | undefined;
  private intervalHandle: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  private revoked = false;
  private consentMonitor?: ReturnType<typeof setInterval>;

  private droppedMetrics = 0;
  private droppedBatches = 0;
  private exportedBatches = 0;
  private exportSuccesses = 0;
  private exportFailures = 0;

  public constructor(
    config: TelemetryConfig,
    exporter: TelemetryExporter,
    private readonly stillAllowed?: () => boolean,
    public readonly mode: "local" | "production" = "local",
  ) {
    this.config = config;
    this.exporter = exporter;
    this.resourceAttributes = Object.freeze([
      { key: "service.name", value: { stringValue: config.resource["service.name"] } },
      { key: "service.version", value: { stringValue: config.resource["service.version"] } },
      { key: "deployment.environment.name", value: { stringValue: config.resource["deployment.environment.name"] } },
      { key: "framekit.telemetry.schema_version", value: { intValue: String(config.resource["framekit.telemetry.schema_version"]) } },
    ]);

    if (stillAllowed) {
      this.consentMonitor = setInterval(() => this.checkConsent(), 250);
      this.consentMonitor.unref();
    }
    if (config.exportIntervalMs > 0) {
      this.intervalHandle = setInterval(() => {
        void this.flush();
      }, config.exportIntervalMs);
      this.intervalHandle.unref();
    }
  }

  public recordServerStart(input: {
    readonly transport: TelemetryTransport;
    readonly editorMode: TelemetryEditorMode;
    readonly installChannel: TelemetryInstallChannel;
  }): void {
    this.recordCounter("framekit.server.starts", 1, {
      transport: input.transport,
      editor_mode: input.editorMode,
      install_channel: input.installChannel,
    });
  }

  public recordMcpToolExecution(input: {
    readonly toolName: string;
    readonly outcome: TelemetryMcpToolOutcome;
    readonly editorMode: TelemetryEditorMode;
    readonly durationSeconds: number;
  }): void {
    const toolFamily = telemetryToolFamily(input.toolName);
    this.recordCounter("framekit.mcp.tool.executions", 1, {
      tool_family: toolFamily,
      outcome: input.outcome,
      editor_mode: input.editorMode,
    });
    this.recordHistogram("framekit.mcp.tool.duration", input.durationSeconds, {
      tool_family: toolFamily,
      outcome: input.outcome,
    });
  }

  public recordAnalysisCompletion(input: {
    readonly analysisKind: TelemetryAnalysisKind;
    readonly outcome: TelemetryAnalysisOutcome;
  }): void {
    this.recordCounter("framekit.analysis.completions", 1, {
      analysis_kind: input.analysisKind,
      outcome: input.outcome,
    });
  }

  public recordPlanLifecycle(input: {
    readonly stage: TelemetryPlanStage;
    readonly outcome: TelemetryPlanOutcome;
  }): void {
    this.recordCounter("framekit.plan.lifecycle", 1, {
      stage: input.stage,
      outcome: input.outcome,
    });
  }

  public recordRenderOperation(input: {
    readonly phase: TelemetryOperationPhase;
    readonly outcome: TelemetryRenderOutcome;
    readonly backend: TelemetryRenderBackend;
  }): void {
    this.recordCounter("framekit.render.operations", 1, {
      phase: input.phase,
      outcome: input.outcome,
      backend: input.backend,
    });
  }

  public recordFcpxmlExport(input: {
    readonly phase: TelemetryOperationPhase;
    readonly outcome: TelemetryFcpxmlOutcome;
  }): void {
    this.recordCounter("framekit.fcpxml.exports", 1, {
      phase: input.phase,
      outcome: input.outcome,
    });
  }

  public recordNativeConnectionFailure(input: {
    readonly reason: TelemetryNativeConnectionFailureReason;
  }): void {
    this.recordCounter("framekit.native.connection.failures", 1, {
      reason: input.reason,
    });
  }

  public recordNativeOperation(input: {
    readonly phase: TelemetryOperationPhase;
    readonly outcome: TelemetryNativeOutcome;
  }): void {
    this.recordCounter("framekit.native.operations", 1, {
      phase: input.phase,
      outcome: input.outcome,
    });
  }

  public recordQaRunDuration(input: {
    readonly suite: TelemetryQaSuite;
    readonly outcome: TelemetryQaRunOutcome;
    readonly durationSeconds: number;
  }): void {
    this.recordHistogram("framekit.qa.run.duration", input.durationSeconds, {
      suite: input.suite,
      outcome: input.outcome,
    });
  }

  public recordQaAssertion(input: {
    readonly suite: TelemetryQaSuite;
    readonly outcome: TelemetryQaAssertionOutcome;
    readonly count?: number;
  }): void {
    this.recordCounter("framekit.qa.assertions", input.count ?? 1, {
      suite: input.suite,
      outcome: input.outcome,
    });
  }

  public async flush(): Promise<void> {
    if (this.closed || !this.checkConsent()) return;
    try {
      const payload = this.snapshotBatch();
      if (!payload) return;
      await this.enqueueBatch(payload);
    } catch {
      this.droppedBatches += 1;
    }
  }

  public async shutdown(): Promise<void> {
    if (this.revoked || this.closed || !this.checkConsent()) return;
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = undefined;
    }

    const deadline = performance.now() + this.config.shutdownTimeoutMs;
    const finalPayload = this.safeSnapshotBatch();
    this.closed = true;

    const flushAndDrain = async () => {
      if (finalPayload) {
        await this.enqueueBatch(finalPayload);
      }
      if (this.drainPromise) {
        await this.drainPromise;
      }
    };

    await raceWithDeadline(flushAndDrain(), deadline);
    clearInterval(this.consentMonitor);

    while (this.pendingQueue.length > 0) {
      const dropped = this.pendingQueue.shift();
      this.droppedBatches += 1;
      dropped?.resolve();
    }

    if (typeof this.exporter.shutdown === "function") {
      const remainingMs = Math.max(0, Math.ceil(deadline - performance.now()));
      let shutdownPromise: Promise<void> | undefined;
      try {
        shutdownPromise = Promise.resolve(this.exporter.shutdown(remainingMs)).catch(() => undefined);
      } catch {
        shutdownPromise = undefined;
      }
      if (shutdownPromise && remainingMs > 0) {
        await raceWithDeadline(shutdownPromise, deadline);
      }
    }
  }

  public getDiagnostics(): TelemetryDiagnostics {
    return Object.freeze({
      mode: this.mode,
      active: !this.closed,
      droppedMetrics: this.droppedMetrics,
      droppedBatches: this.droppedBatches,
      exportedBatches: this.exportedBatches,
      exportSuccesses: this.exportSuccesses,
      exportFailures: this.exportFailures,
    });
  }

  private checkConsent(): boolean {
    if (this.revoked) return false;
    if (!this.stillAllowed || this.stillAllowed()) return true;

    this.revoked = true;
    this.closed = true;
    clearInterval(this.intervalHandle);
    clearInterval(this.consentMonitor);
    this.counters.clear();
    this.histograms.clear();
    this.gauges.clear();
    this.droppedBatches += this.pendingQueue.length;
    for (const pending of this.pendingQueue.splice(0)) pending.resolve();
    if (this.exporter.shutdown) {
      void Promise.resolve().then(() => this.exporter.shutdown!(0)).catch(() => undefined);
    }
    return false;
  }

  private recordCounter(name: string, value: number, attributes: Record<string, string>): void {
    if (this.closed) return;
    const definition = METRIC_DEFINITIONS.get(name);
    if (!definition || definition.instrument !== "counter") {
      this.droppedMetrics += 1;
      return;
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      this.droppedMetrics += 1;
      return;
    }
    if (definition.unit.startsWith("{") && !Number.isInteger(value)) {
      this.droppedMetrics += 1;
      return;
    }
    const validated = validateAttributes(name, definition, attributes);
    if (!validated) {
      this.droppedMetrics += 1;
      return;
    }

    let seriesMap = this.counters.get(name);
    if (!seriesMap) {
      seriesMap = new Map();
      this.counters.set(name, seriesMap);
    }

    const existing = seriesMap.get(validated.key);
    if (existing) {
      existing.value += value;
      return;
    }
    if (seriesMap.size >= this.config.maxSeriesPerMetric) {
      this.droppedMetrics += 1;
      return;
    }
    seriesMap.set(validated.key, { attributes: validated.attributes, value });
  }

  private recordHistogram(name: string, value: number, attributes: Record<string, string>): void {
    if (this.closed) return;
    const definition = METRIC_DEFINITIONS.get(name);
    if (!definition || definition.instrument !== "histogram" || !definition.buckets) {
      this.droppedMetrics += 1;
      return;
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      this.droppedMetrics += 1;
      return;
    }
    const validated = validateAttributes(name, definition, attributes);
    if (!validated) {
      this.droppedMetrics += 1;
      return;
    }

    let seriesMap = this.histograms.get(name);
    if (!seriesMap) {
      seriesMap = new Map();
      this.histograms.set(name, seriesMap);
    }

    let series = seriesMap.get(validated.key);
    if (!series) {
      if (seriesMap.size >= this.config.maxSeriesPerMetric) {
        this.droppedMetrics += 1;
        return;
      }
      series = {
        attributes: validated.attributes,
        count: 0,
        sum: 0,
        min: value,
        max: value,
        bucketCounts: new Array<number>(definition.buckets.length + 1).fill(0),
      };
      seriesMap.set(validated.key, series);
    }

    series.count += 1;
    series.sum += value;
    if (value < series.min) series.min = value;
    if (value > series.max) series.max = value;
    const bucketIndex = findBucketIndex(definition.buckets, value);
    series.bucketCounts[bucketIndex] = (series.bucketCounts[bucketIndex] ?? 0) + 1;
  }

  private recordGauge(name: string, value: number, attributes: Record<string, string>): void {
    if (this.closed) return;
    const definition = METRIC_DEFINITIONS.get(name);
    if (!definition || definition.instrument !== "gauge") {
      this.droppedMetrics += 1;
      return;
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      this.droppedMetrics += 1;
      return;
    }
    const validated = validateAttributes(name, definition, attributes);
    if (!validated) {
      this.droppedMetrics += 1;
      return;
    }

    let seriesMap = this.gauges.get(name);
    if (!seriesMap) {
      seriesMap = new Map();
      this.gauges.set(name, seriesMap);
    }
    if (!seriesMap.has(validated.key) && seriesMap.size >= this.config.maxSeriesPerMetric) {
      this.droppedMetrics += 1;
      return;
    }
    seriesMap.set(validated.key, { attributes: validated.attributes, value });
  }

  private sampleProcessMetrics(): void {
    if (!this.config.collectProcessMetrics) return;
    const cpuDelta = process.cpuUsage(this.lastCpuUsage);
    this.lastCpuUsage = process.cpuUsage();
    this.recordCounter("framekit.process.cpu.time", Math.max(0, cpuDelta.user / 1_000_000), { cpu_mode: "user" });
    this.recordCounter("framekit.process.cpu.time", Math.max(0, cpuDelta.system / 1_000_000), { cpu_mode: "system" });

    const mem = process.memoryUsage();
    this.recordGauge("framekit.process.memory.usage", Math.max(0, Math.trunc(mem.rss)), { memory_kind: "rss" });
    this.recordGauge("framekit.process.memory.usage", Math.max(0, Math.trunc(mem.heapUsed)), { memory_kind: "heap_used" });
    this.recordGauge("framekit.process.memory.usage", Math.max(0, Math.trunc(mem.heapTotal)), { memory_kind: "heap_total" });
    this.recordGauge("framekit.process.memory.usage", Math.max(0, Math.trunc(mem.external)), { memory_kind: "external" });
  }

  private safeSnapshotBatch(): OtlpExportMetricsServiceRequest | undefined {
    try {
      return this.snapshotBatch();
    } catch {
      this.droppedBatches += 1;
      return undefined;
    }
  }

  private snapshotBatch(): OtlpExportMetricsServiceRequest | undefined {
    this.sampleProcessMetrics();

    if (this.counters.size === 0 && this.histograms.size === 0 && this.gauges.size === 0) {
      return undefined;
    }

    const startTimeUnixNano = this.windowStartUnixNano;
    const endTimeUnixNano = nowUnixNano();
    this.windowStartUnixNano = endTimeUnixNano;

    const counters = this.counters;
    const histograms = this.histograms;
    const gauges = this.gauges;
    this.counters = new Map();
    this.histograms = new Map();
    this.gauges = new Map();

    const metrics: OtlpMetric[] = [];

    for (const [name, seriesMap] of counters) {
      const definition = METRIC_DEFINITIONS.get(name);
      if (!definition || seriesMap.size === 0) continue;
      const isIntegerUnit = definition.unit.startsWith("{");
      const dataPoints: OtlpNumberDataPoint[] = [];
      for (const series of seriesMap.values()) {
        dataPoints.push({
          attributes: toOtlpAttributes(series.attributes),
          startTimeUnixNano,
          timeUnixNano: endTimeUnixNano,
          ...(isIntegerUnit
            ? { asInt: String(Math.trunc(series.value)) }
            : { asDouble: series.value }),
        });
      }
      metrics.push({
        name: definition.name,
        description: definition.purpose,
        unit: definition.unit,
        sum: {
          dataPoints,
          aggregationTemporality: OTLP_DELTA_TEMPORALITY,
          isMonotonic: true,
        },
      });
    }

    for (const [name, seriesMap] of histograms) {
      const definition = METRIC_DEFINITIONS.get(name);
      if (!definition || !definition.buckets || seriesMap.size === 0) continue;
      const dataPoints: OtlpHistogramDataPoint[] = [];
      for (const series of seriesMap.values()) {
        dataPoints.push({
          attributes: toOtlpAttributes(series.attributes),
          startTimeUnixNano,
          timeUnixNano: endTimeUnixNano,
          count: String(series.count),
          sum: series.sum,
          bucketCounts: series.bucketCounts.map((count) => String(count)),
          explicitBounds: [...definition.buckets],
          min: series.min,
          max: series.max,
        });
      }
      metrics.push({
        name: definition.name,
        description: definition.purpose,
        unit: definition.unit,
        histogram: {
          dataPoints,
          aggregationTemporality: OTLP_DELTA_TEMPORALITY,
        },
      });
    }

    for (const [name, seriesMap] of gauges) {
      const definition = METRIC_DEFINITIONS.get(name);
      if (!definition || seriesMap.size === 0) continue;
      const dataPoints: OtlpNumberDataPoint[] = [];
      for (const series of seriesMap.values()) {
        dataPoints.push({
          attributes: toOtlpAttributes(series.attributes),
          timeUnixNano: endTimeUnixNano,
          asInt: String(Math.trunc(series.value)),
        });
      }
      metrics.push({
        name: definition.name,
        description: definition.purpose,
        unit: definition.unit,
        gauge: { dataPoints },
      });
    }

    if (metrics.length === 0) return undefined;

    const payload: OtlpExportMetricsServiceRequest = {
      resourceMetrics: [
        {
          resource: {
            attributes: this.resourceAttributes.map((attr) => ({ ...attr, value: { ...attr.value } })),
          },
          scopeMetrics: [
            {
              scope: {
                name: SCOPE_NAME,
                version: SCOPE_VERSION,
              },
              metrics,
            },
          ],
        },
      ],
    };

    // Fail closed for export if anything violates the telemetry schema/privacy contract.
    const validation = validateOtlpExportPayload(payload, { mode: "local" });
    if (!validation.valid) {
      this.droppedBatches += 1;
      return undefined;
    }

    if (Buffer.byteLength(JSON.stringify(payload), "utf8") > this.config.maxQueueBytes) {
      this.droppedBatches += 1;
      return undefined;
    }

    return payload;
  }

  private enqueueBatch(payload: OtlpExportMetricsServiceRequest): Promise<void> {
    const activeCount = (this.draining ? 1 : 0) + this.pendingQueue.length;
    if (activeCount >= this.config.maxPendingBatches) {
      this.droppedBatches += 1;
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      this.pendingQueue.push({ payload, resolve });
      if (!this.draining) {
        this.draining = true;
        this.drainPromise = this.drainQueue();
      }
    });
  }

  private async drainQueue(): Promise<void> {
    try {
      while (this.pendingQueue.length > 0 && this.checkConsent()) {
        const next = this.pendingQueue.shift()!;
        this.exportedBatches += 1;
        try {
          const result = await this.exporter.export(next.payload, this.config.exportTimeoutMs);
          if (result.ok) {
            this.exportSuccesses += 1;
          } else {
            this.exportFailures += 1;
          }
        } catch {
          this.exportFailures += 1;
        } finally {
          next.resolve();
        }
      }
    } finally {
      this.draining = false;
      this.drainPromise = undefined;
    }
  }
}

export function createNoopTelemetry(): FramekitTelemetry {
  return new NoopTelemetry();
}

export function createTelemetry(options: CreateTelemetryOptions = {}): FramekitTelemetry {
  const config = parseTelemetryConfig(
    {},
    {
      ...options,
      hasCustomExporter: Boolean(options.exporter),
    },
  );
  if (config.mode === "off") {
    return new NoopTelemetry();
  }

  const exporter = options.exporter
    ?? (config.endpoint ? new LocalOtlpHttpExporter(config.endpoint) : new NoopTelemetryExporter());
  return new BufferedTelemetry(config, exporter);
}

// The release target is fixed by the build. No CLI, OTEL or environment
// variable can activate it or supply a network destination.
interface TelemetryRelease {
  readonly activated: boolean;
  readonly endpoint: string | undefined;
  readonly send: typeof fetch;
}
const SHIPPED_RELEASE = Object.freeze<TelemetryRelease>({
  activated: TELEMETRY_POLICY.productionActivated,
  endpoint: undefined,
  send: (input, init) => fetch(input, init),
});

export function createTelemetryFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides: CreateTelemetryOptions = {},
  release: TelemetryRelease = SHIPPED_RELEASE,
): FramekitTelemetry {
  const consent = resolveTelemetryConsent(env, overrides);
  if (consent.status.requestedMode === "production") {
    if (!release.activated || !release.endpoint || !release.send || consent.status.reason !== "release-disabled") {
      return new NoopTelemetry();
    }
    try {
      const exporter = createConsentGatedProductionExporter(release.endpoint, {
        env: { ...env, FRAMEKIT_TELEMETRY_MODE: "production" },
        releaseActivated: release.activated,
        send: release.send,
      });
      // Reuse the bounded OTLP snapshot in memory. Never instantiate a
      // loopback transport or send process data on the production route.
      const config = parseTelemetryConfig({}, {
        ...overrides, mode: "local", hasCustomExporter: true, collectProcessMetrics: false,
      });
      return new BufferedTelemetry(config, exporter, consent.stillAllowed, "production");
    } catch {
      return new NoopTelemetry();
    }
  }
  const config = parseTelemetryConfig(env, {
    ...overrides,
    mode: consent.status.effectiveMode,
    hasCustomExporter: Boolean(overrides.exporter),
  });
  if (config.mode === "off") {
    return new NoopTelemetry();
  }

  const exporter = overrides.exporter
    ?? (config.endpoint ? new LocalOtlpHttpExporter(config.endpoint) : new NoopTelemetryExporter());
  return new BufferedTelemetry(config, exporter, consent.stillAllowed);
}

function validateAttributes(
  metricName: string,
  definition: TelemetryMetricDefinition,
  raw: Record<string, string>,
): { readonly key: string; readonly attributes: Record<string, string> } | undefined {
  const allowedByKey = ALLOWED_ATTRIBUTE_VALUE_SETS.get(metricName);
  if (!allowedByKey) return undefined;

  const expectedKeys = Object.keys(definition.attributes);
  if (Object.keys(raw).length !== expectedKeys.length) return undefined;

  const normalized: Record<string, string> = {};
  const parts: string[] = [];
  for (const key of expectedKeys) {
    const value = raw[key];
    const allowedValues = allowedByKey.get(key);
    if (typeof value !== "string" || !allowedValues?.has(value)) {
      return undefined;
    }
    normalized[key] = value;
    parts.push(`${key}=${value}`);
  }
  return { key: parts.join("|"), attributes: normalized };
}

function toOtlpAttributes(attributes: Readonly<Record<string, string>>): OtlpKeyValue[] {
  return Object.entries(attributes).map(([key, value]) => ({
    key,
    value: { stringValue: value },
  }));
}

function findBucketIndex(bounds: readonly number[], value: number): number {
  for (let index = 0; index < bounds.length; index += 1) {
    if (value <= bounds[index]!) return index;
  }
  return bounds.length;
}

function nowUnixNano(): string {
  return (BigInt(Date.now()) * 1_000_000n).toString();
}

async function raceWithDeadline(promise: Promise<void>, deadlineMs: number): Promise<void> {
  const remainingMs = Math.max(0, Math.ceil(deadlineMs - performance.now()));
  if (remainingMs === 0) {
    void promise.catch(() => undefined);
    return;
  }
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timeoutHandle = setTimeout(resolve, remainingMs);
      }),
    ]);
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}
