import {
  normalizeHourlyTelemetryPoints,
  TELEMETRY_POLICY,
  TELEMETRY_SCHEMA_VERSION,
  telemetryLateArrivalCutoff,
  type ProductionTelemetryBatch,
  type ProductionTelemetryPoint,
} from "@framekit/runtime";
import { createTelemetryIntake } from "./intake.js";

const HOUR = 3_600_000;
const MAX_OBJECT_BYTES = 1024 * 1024;
const CONFLICT = Symbol("generation changed");

interface Snapshot {
  readonly schemaVersion: number;
  readonly timeBucket: string;
  readonly sealed: boolean;
  readonly points: ProductionTelemetryPoint[];
}

interface CloudOptions {
  readonly project: string;
  readonly bucket: string;
  readonly send: typeof fetch;
}

function checkedPoints(points: unknown, hour: string): ProductionTelemetryPoint[] {
  const result = normalizeHourlyTelemetryPoints(points, hour);
  if (!result) throw new Error("Invalid hourly aggregate.");
  return result;
}

function merge(hour: string, stored: ProductionTelemetryPoint[], delta: readonly ProductionTelemetryPoint[]) {
  const key = (p: ProductionTelemetryPoint) => JSON.stringify([p.metric, p.attributes]);
  const bySeries = new Map(stored.map(point => [key(point), point]));
  for (const point of delta) {
    const previous = bySeries.get(key(point));
    const { metric, attributes } = point;
    bySeries.set(key(point), point.buckets
      ? { metric, attributes, buckets: point.buckets.map((n, i) => n + (previous?.buckets?.[i] ?? 0)) }
      : { metric, attributes, value: point.value + (previous?.value ?? 0) });
  }
  return checkedPoints([...bySeries.values()], hour);
}

/** A private staging project only. Each replacement is conditional on the version read. */
export class SyntheticCloudStore {
  constructor(private readonly options: CloudOptions) {
    if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(options.project) ||
        options.bucket !== options.project + "-telemetry-synthetic") {
      throw new Error("A dedicated synthetic project and bucket are required.");
    }
  }

  async append(delta: ProductionTelemetryBatch, signal: AbortSignal): Promise<void> {
    await this.update(delta.timeBucket, signal, delta.points);
  }

  async publishClosedHour(now: number, signal: AbortSignal): Promise<void> {
    // Only the most recently closed UTC hour is eligible. Call once per hour.
    const hour = new Date(telemetryLateArrivalCutoff(now) - HOUR).toISOString().replace(".000Z", "Z");
    await this.update(hour, signal);
  }

  private async update(hour: string, signal: AbortSignal, delta?: readonly ProductionTelemetryPoint[]) {
    signal.throwIfAborted();
    const { project, bucket, send } = this.options;
    const identity = await send("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token", {
      headers: { "Metadata-Flavor": "Google" }, redirect: "error", signal,
    });
    if (!identity.ok) throw new Error("Workload identity unavailable.");
    const token = (await identity.json() as { access_token?: unknown }).access_token;
    if (typeof token !== "string" || !token) throw new Error("Workload identity unavailable.");
    const request = async (url: string, data?: unknown) => {
      signal.throwIfAborted();
      return send(url, {
        signal, redirect: "error",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        ...(data === undefined ? {} : { method: "POST", body: JSON.stringify(data) }),
      });
    };

    const name = encodeURIComponent("hourly/" + hour + ".json");
    const target = "https://storage.googleapis.com/storage/v1/b/" + bucket + "/o/" + name;
    for (let attempt = 0; attempt < 4; attempt++) {
      const current = await readSnapshot(target, hour, request);
      if (current === CONFLICT) continue;
      // Seal even an absent object so a concurrent first writer cannot
      // commit an old-hour delta after an empty publication.
      if (!delta && current?.snapshot.sealed) return;
      if (current?.snapshot.sealed) throw new Error("Hour already sealed.");
      const stored = current?.snapshot.points ?? [];
      const snapshot: Snapshot = {
        schemaVersion: TELEMETRY_SCHEMA_VERSION, timeBucket: hour, sealed: !delta,
        points: delta ? merge(hour, stored, delta) : stored,
      };
      const upload = "https://storage.googleapis.com/upload/storage/v1/b/" + bucket +
        "/o?uploadType=media&name=" + name + "&ifGenerationMatch=" + (current?.generation ?? "0");
      const response = await request(upload, snapshot);
      await response.body?.cancel();
      // Only an explicit precondition failure proves this write didn't land.
      if (response.status === 412) continue;
      if (!response.ok) throw new Error("Aggregate write failed.");
      if (!delta) {
        // The persisted seal reserves publication before any side effect.
        // A crash or ambiguous rejection can lose data but cannot replay it.
        const series = monitoringSeries(snapshot, project);
        for (let start = 0; start < series.length; start += 200) {
          const published = await request("https://monitoring.googleapis.com/v3/projects/" + project + "/timeSeries", {
            timeSeries: series.slice(start, start + 200),
          });
          await published.body?.cancel();
          if (!published.ok) throw new Error("Monitoring publication failed.");
        }
      }
      return;
    }
    throw new Error("Aggregate writer contention.");
  }
}

async function readSnapshot(target: string, hour: string, request: (url: string) => Promise<Response>) {
  const metadata = await request(target + "?fields=generation,size");
  if (!metadata.ok) {
    await metadata.body?.cancel();
    if (metadata.status === 404) return undefined;
    throw new Error("Aggregate metadata unavailable.");
  }
  const { generation, size } = await metadata.json() as { generation: string; size: string };
  if (typeof generation !== "string" || !/^[1-9]\d{0,19}$/.test(generation) ||
      !(Number(size) > 0 && Number(size) <= MAX_OBJECT_BYTES)) throw new Error("Invalid aggregate metadata.");
  const data = await request(target + "?alt=media&ifGenerationMatch=" + generation);
  if (!data.ok) {
    await data.body?.cancel();
    if (data.status === 412) return CONFLICT;
    throw new Error("Aggregate read failed.");
  }
  const snapshot = await data.json() as Snapshot;
  if (snapshot.schemaVersion !== TELEMETRY_SCHEMA_VERSION || snapshot.timeBucket !== hour ||
      typeof snapshot.sealed !== "boolean" || Object.keys(snapshot).length !== 4) throw new Error("Invalid snapshot.");
  const points = snapshot.sealed && Array.isArray(snapshot.points) && snapshot.points.length === 0
    ? [] : checkedPoints(snapshot.points, hour);
  return { generation, snapshot: { ...snapshot, points } };
}

function monitoringSeries(snapshot: Snapshot, project: string) {
  const endTime = new Date(Date.parse(snapshot.timeBucket) + HOUR).toISOString().replace(".000Z", "Z");
  return snapshot.points.flatMap(point => {
    const counts = point.buckets ?? [point.value];
    if (counts.reduce((sum, n) => sum + n, 0) < TELEMETRY_POLICY.aggregation.minimumReportableCount) return [];
    // OTLP uses inclusive upper bounds. Preserve the registry's exact bins
    // as fixed gauge types without fabricating a sample mean or adding labels.
    return counts.map((count, i) => ({
      metric: {
        type: "custom.googleapis.com/framekit_synthetic/v1/" + point.metric.replaceAll(".", "/") +
          (point.buckets ? "/bin_" + i : ""),
        labels: point.attributes,
      },
      resource: { type: "global", labels: { project_id: project } },
      metricKind: "GAUGE", valueType: "INT64",
      points: [{ interval: { endTime }, value: { int64Value: String(count) } }],
    }));
  });
}

export function createSyntheticService(
  env: Readonly<Record<string, string | undefined>>,
  send: typeof fetch = fetch,
  now = Date.now,
) {
  if (env.FRAMEKIT_TELEMETRY_STAGE !== "synthetic") throw new Error("Only synthetic staging is supported.");
  const store = new SyntheticCloudStore({
    project: env.FRAMEKIT_TELEMETRY_PROJECT ?? "", bucket: env.FRAMEKIT_TELEMETRY_BUCKET ?? "", send,
  });
  const shutdown = new AbortController();
  const server = createTelemetryIntake({
    now, enabled: () => !shutdown.signal.aborted,
    append: (delta, signal) => store.append(delta, AbortSignal.any([shutdown.signal, signal])),
    publish: signal => store.publishClosedHour(now(), AbortSignal.any([shutdown.signal, signal])),
  });
  return { server, disable: () => shutdown.abort() };
}
