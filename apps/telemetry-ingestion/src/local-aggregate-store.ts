import { DatabaseSync } from "node:sqlite";
import { MAX_HOURLY_OBSERVATIONS, telemetryLateArrivalCutoff, TELEMETRY_POLICY, type ProductionTelemetryBatch, type ProductionTelemetryPoint } from "@framekit/runtime";

/** Local synthetic evidence adapter. The deployed writer needs durable shared storage. */
export class LocalTelemetryAggregateStore {
  private readonly database: DatabaseSync;

  constructor(path: string) {
    this.database = new DatabaseSync(path);
    this.database.exec(`
      PRAGMA busy_timeout = 1000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS sealed_buckets (bucket TEXT PRIMARY KEY) STRICT;
      CREATE TABLE IF NOT EXISTS aggregates (
        bucket TEXT NOT NULL,
        metric TEXT NOT NULL,
        attributes TEXT NOT NULL,
        count INTEGER NOT NULL,
        histogram TEXT,
        PRIMARY KEY (bucket, metric, attributes)
      ) STRICT;
    `);
  }

  /** Insert only normalized batches from the decoder. Never retains individual requests. */
  append(batch: ProductionTelemetryBatch): void {
    const read = this.database.prepare("SELECT count, histogram FROM aggregates WHERE bucket = ? AND metric = ? AND attributes = ?");
    const series = this.database.prepare("SELECT COUNT(*) AS total FROM aggregates WHERE bucket = ? AND metric = ?");
    const upsert = this.database.prepare(`
      INSERT INTO aggregates (bucket, metric, attributes, count, histogram) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (bucket, metric, attributes) DO UPDATE SET count = excluded.count, histogram = excluded.histogram
    `);
    this.database.exec("BEGIN IMMEDIATE");
    try {
      if (this.database.prepare("SELECT 1 FROM sealed_buckets WHERE bucket = ?").get(batch.timeBucket)) {
        throw new Error("Aggregate bucket is sealed.");
      }
      for (const point of batch.points) {
        const key = [batch.timeBucket, point.metric, JSON.stringify(point.attributes)] as const;
        const current = read.get(...key);
        if (!current && Number(series.get(batch.timeBucket, point.metric)?.total) >= TELEMETRY_POLICY.aggregation.maxSeriesPerMetric) {
          throw new Error("Aggregate series limit reached.");
        }
        const counts = point.buckets;
        const observed = counts?.reduce((sum, n) => sum + n, 0) ?? point.value!;
        const count = Number(current?.count ?? 0) + observed;
        if (count > MAX_HOURLY_OBSERVATIONS) throw new Error("Aggregate count limit reached.");
        const previous = typeof current?.histogram === "string" ? JSON.parse(current.histogram) as number[] : undefined;
        const histogram = counts?.map((n, i) => n + (previous?.[i] ?? 0));
        upsert.run(...key, count, histogram ? JSON.stringify(histogram) : null);
      }
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  readReportable(bucket: string, nowMs: number): ProductionTelemetryPoint[] {
    const cutoff = telemetryLateArrivalCutoff(nowMs);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/.test(bucket) || !(Date.parse(bucket) < cutoff)) return [];

    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = this.sealAndRead(bucket);
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  private sealAndRead(bucket: string): ProductionTelemetryPoint[] {
    this.database.prepare("INSERT OR IGNORE INTO sealed_buckets (bucket) VALUES (?)").run(bucket);
    return this.database.prepare(`
      SELECT metric, attributes, count, histogram FROM aggregates
      WHERE bucket = ? AND count >= ? ORDER BY metric, attributes
    `).all(bucket, TELEMETRY_POLICY.aggregation.minimumReportableCount).map((row) => {
      const metric = String(row.metric);
      const attributes = JSON.parse(String(row.attributes)) as ProductionTelemetryPoint["attributes"];
      return typeof row.histogram === "string"
        ? { metric, attributes, buckets: JSON.parse(row.histogram) as number[] }
        : { metric, attributes, value: Number(row.count) };
    });
  }

  close(): void {
    this.database.close();
  }
}
