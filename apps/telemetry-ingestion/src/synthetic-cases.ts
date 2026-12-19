import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { MAX_PRODUCTION_TELEMETRY_BYTES, TELEMETRY_METRIC_REGISTRY } from "@framekit/runtime";

/** Generate synthetic request bodies offline. Authentication stays with the staging operator. */
export function syntheticCases(now = Date.now()) {
  const timeBucket = new Date(Math.floor(now / 3_600_000) * 3_600_000).toISOString().replace(".000Z", "Z");
  const marker = "framekit-rejected-" + randomUUID();
  const attributes = { outcome: "ok", tool_family: "headless" };
  const counter = { metric: "framekit.mcp.tool.executions", attributes: { ...attributes, editor_mode: "headless" }, value: 10 };
  const metric = "framekit.mcp.tool.duration";
  const bounds = TELEMETRY_METRIC_REGISTRY.metrics.find(item => item.name === metric)!.buckets!;
  const histogram = { metric, attributes, buckets: bounds.map<number>((_, i) => i === 0 ? 3 : 0).concat(7) };
  const batch = { timeBucket, temporality: "delta", schemaVersion: 1, points: [counter, histogram] };
  return {
    timeBucket, marker,
    valid: JSON.stringify(batch),
    suppressed: JSON.stringify({ ...batch, points: [{ ...counter, attributes: { ...counter.attributes, outcome: "cancelled" } }] }),
    rejected: JSON.stringify({ ...batch, prompt: marker }),
    oversized: JSON.stringify({ ...batch, prompt: marker + "x".repeat(MAX_PRODUCTION_TELEMETRY_BYTES) }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(JSON.stringify(syntheticCases()) + "\n");
}
