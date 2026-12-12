import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { load } from "js-yaml";
import { waitForFixtureCounts } from "../../../observability/local/fixture-counts.mjs";

const stack = new URL("../../../observability/local/", import.meta.url);
async function yaml(path) {
  return load(await readFile(new URL(path, stack), "utf8"));
}

test("local observability publishes only loopback ports and isolates every service", async () => {
  const compose = await yaml("compose.yaml");
  assert.equal(compose.name, "framekit-observability");
  assert.deepEqual(compose.networks, { telemetry: { internal: true }, ingress: {} });
  assert.deepEqual(Object.keys(compose.services).sort(), ["collector", "gateway", "grafana", "prometheus"]);
  assert.deepEqual(compose.services.gateway.ports.toSorted(), [
    "127.0.0.1:3000:3000",
    "127.0.0.1:4318:4318",
    "127.0.0.1:9090:9090",
  ]);
  assert.deepEqual(compose.services.gateway.networks, ["ingress", "telemetry"]);
  for (const [name, service] of Object.entries(compose.services)) {
    if (name !== "gateway") {
      assert.deepEqual(service.networks, ["telemetry"]);
      assert.equal(service.ports, undefined);
    }
    assert.match(service.image, /:[\w.-]+@sha256:[a-f0-9]{64}$/);
  }
  assert.equal(compose.services.grafana.environment.GF_ANALYTICS_REPORTING_ENABLED, "false");
  assert.equal(compose.services.grafana.environment.GF_ANALYTICS_CHECK_FOR_UPDATES, "false");
  assert.ok(compose.services.prometheus.command.includes("--storage.tsdb.retention.time=7d"));
});

test("collector accepts metrics over OTLP HTTP and routes them only to local Prometheus", async () => {
  const collector = await yaml("collector.yaml");
  assert.deepEqual(collector.receivers, { otlp: { protocols: { http: { endpoint: "0.0.0.0:4318" } } } });
  assert.deepEqual(collector.service.pipelines, {
    metrics: { receivers: ["otlp"], processors: ["deltatocumulative"], exporters: ["otlphttp/prometheus"] },
  });
  assert.deepEqual(Object.keys(collector.exporters), ["otlphttp/prometheus"]);
  assert.equal(collector.exporters["otlphttp/prometheus"].metrics_endpoint, "http://prometheus:9090/api/v1/otlp/v1/metrics");
  const prometheus = await yaml("prometheus.yaml");
  assert.deepEqual(prometheus.otlp.promote_resource_attributes, ["service.version"]);
  assert.equal(prometheus.remote_write, undefined);
});

test("fixture polling waits for exact counts after incomplete and duplicate rows", async () => {
  const connections = [{ value: [0, "2"] }];
  const failures = [{ value: [0, "1"] }];
  const connectionSnapshots = [[{ value: [0, "1"] }], [...connections, ...connections], connections];
  const query = async (expression) => expression === "connections" ? connectionSnapshots.shift() : failures;

  const results = await waitForFixtureCounts(query, [["connections", 2], ["failures", 1]], { intervalMs: 1 });

  assert.deepEqual(results, [connections, failures]);
});

test("fixture polling reports the last snapshot if expected counts never arrive", async () => {
  const short = [{ value: [0, "1"] }];
  const results = await waitForFixtureCounts(async () => short, [["connections", 2]], { timeoutMs: 0 });
  assert.deepEqual(results, [short]);
});
