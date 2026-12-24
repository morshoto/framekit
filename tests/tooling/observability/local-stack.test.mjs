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
    "127.0.0.1:${FRAMEKIT_OBSERVABILITY_GRAFANA_PORT:-3000}:3000",
    "127.0.0.1:${FRAMEKIT_OBSERVABILITY_OTLP_PORT:-4318}:4318",
    "127.0.0.1:${FRAMEKIT_OBSERVABILITY_PROMETHEUS_PORT:-9090}:9090",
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

test("QA compares complete, paired baseline and candidate measurements", async () => {
  const { compareSamples } = await import("../../../observability/local/qa-evidence.mjs");
  const sample = (durationMs, cpuMs, peakRssKiB) => ({ durationMs, cpuMs, peakRssKiB });
  const baseline = [sample(100, 30, 1000), sample(120, 50, 1100), sample(110, 40, 1050)];
  const candidate = [sample(130, 33, 1200), sample(110, 45, 1300), sample(120, 42, 1250)];
  const comparison = compareSamples(baseline, candidate);
  assert.deepEqual(comparison.durationMs, { baselineMedian: 110, candidateMedian: 120, medianDelta: 10, baselineP95: 120, candidateP95: 130 });
  assert.equal(comparison.cpuMs.medianDelta, 2);
  assert.equal(comparison.peakRssKiB.medianDelta, 200);
  assert.throws(() => compareSamples(baseline, candidate.slice(1)), /paired/);
  assert.throws(() => compareSamples(baseline, [...candidate.slice(1), sample(1, 1, NaN)]), /peakRssKiB/);
});

test("QA enforces the per-metric Prometheus registry and rejects sensitive values", async () => {
  const { validatePrometheusSeries } = await import("../../../observability/local/qa-evidence.mjs");
  const row = (overrides = {}) => ({
    metric: {
      __name__: "framekit_mcp_tool_executions_total",
      job: "framekit-mcp",
      service_version: "0.3.0",
      editor_mode: "headless",
      tool_family: "headless",
      outcome: "ok",
      ...overrides,
    },
    value: [0, "1"],
  });
  validatePrometheusSeries([row()], "0.3.0", ["canary-private"]);
  assert.throws(() => validatePrometheusSeries([row({ stage: "executed" })], "0.3.0", []), /labels/);
  assert.throws(() => validatePrometheusSeries([row({ outcome: "made_up" })], "0.3.0", []), /outcome/);
  assert.throws(() => validatePrometheusSeries([row({ service_version: "0.3.1" })], "0.3.0", []), /identity/);
  assert.throws(() => validatePrometheusSeries([row({ outcome: "canary-private" })], "0.3.0", ["canary-private"]), /canary/);
  assert.throws(() => validatePrometheusSeries([row({ __name__: "framekit_unknown_total" })], "0.3.0", []), /unknown metric/);
});

test("QA checks decoded audio and video and the exported timeline independently", async () => {
  const { verifyArtifactFacts } = await import("../../../observability/local/qa-evidence.mjs");
  const tone = (hz) => {
    const pcm = Buffer.alloc(16000 * 0.8 * 2);
    for (let index = 0; index < pcm.length / 2; index++) {
      pcm.writeInt16LE(Math.round(4000 * Math.sin(2 * Math.PI * hz * index / 16000)), index * 2);
    }
    return pcm;
  };
  const video = { codec_type: "video", width: 320, height: 180, nb_read_frames: "30", duration: "1.0", avg_frame_rate: "30/1" };
  const audio = { codec_type: "audio", duration: "1.0" };
  const facts = {
    probe: { streams: [video, audio] },
    pcm: tone(440),
    rgb: [249, 0, 0],
    xml: '<fcpxml><resources><asset id="r2"><media-rep src="file:///synthetic.mp4"/></asset></resources><library><event><project><sequence duration="1s"><spine><asset-clip ref="r2" duration="30/30s"/></spine></sequence></project></event></library></fcpxml>',
    sourceUrl: "file:///synthetic.mp4",
  };
  const evidence = verifyArtifactFacts(facts);
  assert.equal(evidence.frames, 30);
  assert.equal(evidence.frameRate, 30);
  assert.ok(Math.abs(evidence.audioFrequencyHz - 440) <= 2);
  assert.throws(() => verifyArtifactFacts({ ...facts, probe: { streams: [{ ...video, duration: "2.0", avg_frame_rate: "15/1" }, audio] } }), /video timing/);
  assert.throws(() => verifyArtifactFacts({ ...facts, probe: { streams: [{ ...video, avg_frame_rate: "15/1" }, audio] } }), /video timing/);
  assert.throws(() => verifyArtifactFacts({ ...facts, pcm: tone(0) }), /silent/);
  assert.throws(() => verifyArtifactFacts({ ...facts, pcm: tone(220) }), /audio frequency/);
  assert.throws(() => verifyArtifactFacts({ ...facts, rgb: [0, 0, 0] }), /decoded color/);
  assert.throws(() => verifyArtifactFacts({ ...facts, xml: facts.xml.replace('ref="r2"', 'ref="r3"') }), /source binding/);
  assert.throws(() => verifyArtifactFacts({ ...facts, xml: facts.xml.replace('30/30s', '31/30s') }), /clip duration/);
  assert.throws(() => verifyArtifactFacts({ ...facts, probe: { streams: facts.probe.streams.slice(0, 1) } }), /audio/);
});

test("local trials join reviews by case, revision and build and retain timeouts in totals", async () => {
  const { compareTrials } = await import("../../../observability/local/qa-trials.mjs");
  const baseline = "a".repeat(40);
  const candidate = "b".repeat(40);
  const runs = (buildCommit) => [
    { revision: 1, caseId: "render", buildCommit, state: "completed", elapsedMs: 120, peakRssKiB: 100 },
    { revision: 1, caseId: "deadline", buildCommit, state: "timeout", elapsedMs: 10, peakRssKiB: 50 },
  ];
  const review = { revision: 1, caseId: "render", buildCommit: candidate, interventions: 2, firstPass: "rejected",
    usage: { inputTokens: 30, outputTokens: 10, prompt: "sensitive-canary" }, notes: "sensitive-canary" };
  const reviews = [
    review,
    { ...review, buildCommit: baseline, interventions: 0, firstPass: "approved", costUsdMicros: 0 },
    { revision: 1, caseId: "deadline", buildCommit: candidate, interventions: 0,
      usage: { inputTokens: 5, outputTokens: 0 }, costUsdMicros: 10 },
  ];
  const result = compareTrials(runs(baseline), runs(candidate).reverse(), reviews);
  assert.equal(result.baseline.trials[0].firstPass, "approved");
  assert.equal(result.baseline.trials[0].costUsdMicros, 0);
  assert.equal(result.baseline.trials[1].usage, null);
  assert.equal(result.baseline.totals.inputTokens, null);
  assert.equal(result.baseline.totals.interventions, null);
  assert.equal(result.candidate.trials[0].firstPass, "rejected");
  assert.equal(result.candidate.trials[1].firstPass, null);
  assert.deepEqual(result.candidate.totals, {
    attempted: 2, completed: 1, timeout: 1, failed: 0, elapsedMs: 130, peakRssKiB: 100,
    interventions: 2, inputTokens: 35, outputTokens: 10, costUsdMicros: null,
    reviewed: 1, firstPassApproved: 0, interventionsObserved: 2,
  });
  assert.doesNotMatch(JSON.stringify(result), /sensitive-canary/);
});

test("local trials reject unpaired cases, ambiguous joins and invalid measurements", async () => {
  const { compareTrials } = await import("../../../observability/local/qa-trials.mjs");
  const key = { revision: 1, caseId: "render", buildCommit: "a".repeat(40) };
  const row = { ...key, state: "failed", elapsedMs: 2, peakRssKiB: null };
  const other = { ...row, buildCommit: "b".repeat(40) };
  assert.throws(() => compareTrials([row], [{ ...other, revision: 1, caseId: "different" }], []));
  assert.throws(() => compareTrials([row, row], [other, other], []));
  assert.throws(() => compareTrials([row], [other], [key, key]));
  assert.throws(() => compareTrials([row], [other], [{ ...key, buildCommit: "c".repeat(40) }]));
  for (const invalid of [{ revision: 2 }, { interventions: -1 }, { firstPass: "sensitive-canary" }, { costUsdMicros: NaN },
    { usage: { inputTokens: 1, outputTokens: "sensitive-canary" } }]) {
    assert.throws(() => compareTrials([row], [other], [{ ...key, ...invalid }]));
  }
  assert.equal(compareTrials([row], [other], []).baseline.totals.peakRssKiB, null);
});

test("local MCP capture keeps partial resource evidence and omits raw errors", async () => {
  const { captureTrial } = await import("../../../observability/local/qa-capture.mjs");
  const key = { caseId: "render", revision: 1, buildCommit: "a".repeat(40) };
  for (const [code, state] of [[-32001, "timeout"], [1, "failed"], [0, "completed"]]) {
    const result = await captureTrial(key, async (options) => {
      assert.equal(options.mode, "off");
      options.onResources({ peakRssKiB: 128, path: "sensitive-canary" });
      if (code) throw Object.assign(new Error("sensitive-canary"), { code });
      return { artifact: "sensitive-canary" };
    });
    assert.ok(result.elapsedMs >= 0);
    assert.deepEqual(result, { ...key, elapsedMs: result.elapsedMs, peakRssKiB: 128, state });
  }
  const lost = await captureTrial(key, async () => { throw new Error("failed before launch"); });
  assert.equal(lost.peakRssKiB, null);
  assert.equal(lost.state, "failed");
});

test("MCP initialization timeout retains server peak memory with telemetry disabled", async () => {
  const { captureTrial } = await import("../../../observability/local/qa-capture.mjs");
  const { runWorkload } = await import("../../../observability/local/qa-workload.mjs");
  const { tmpdir } = await import("node:os");
  const result = await captureTrial({ caseId: "deadline", revision: 1, buildCommit: "a".repeat(40) },
    options => runWorkload({ ...options, scratch: tmpdir(), initializeMs: 50,
      launch: { args: ["-e", `
        if (process.env.FRAMEKIT_TELEMETRY_MODE !== "off") process.exit(1);
        process.stdin.resume();
        setTimeout(() => process.exit(1), 5000).unref();
      `] } }));
  assert.equal(result.state, "timeout");
  assert.ok(result.peakRssKiB > 0);
});

test("trial preload records peak memory on SDK termination", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const scratch = await mkdtemp(join(tmpdir(), "qa-signal-"));
  try {
    const path = join(scratch, "resources.json");
    const child = spawnSync(process.execPath, ["--import", new URL("qa-mcp-preload.mjs", stack).href,
      "-e", 'process.kill(process.pid, "SIGTERM"); setInterval(() => {}, 1000)'], {
      env: { FRAMEKIT_QA_RESOURCES: path, FRAMEKIT_QA_TRIAL: "1" }, timeout: 5000, killSignal: "SIGKILL",
    });
    assert.equal(child.signal, "SIGTERM");
    assert.ok(JSON.parse(await readFile(path, "utf8")).peakRssKiB > 0);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("rejected edit QA checks the full project and source before continuing", async () => {
  const { verifyRejectedEdit } = await import("../../../observability/local/qa-workload.mjs");
  const target = { projectId: "synthetic", sequenceId: "sequence", expectedRevision: { id: "1" } };
  const calls = [];
  const call = async (name, args, code) => {
    calls.push({ name, args, code });
    return { timeline: { revision: target.expectedRevision } };
  };
  assert.deepEqual(await verifyRejectedEdit(call, target, "canary", async () => "same"),
    { code: "INPUT_INVALID", projectUnchanged: true, sourceUnchanged: true });
  assert.deepEqual(calls, [
    { name: "headless.project.inspect", args: { projectId: "synthetic" }, code: undefined },
    { name: "headless.edit.execute", args: { ...target, operations: { type: "canary" } }, code: "INPUT_INVALID" },
    { name: "headless.project.inspect", args: { projectId: "synthetic" }, code: undefined },
  ]);
});

for (const changed of ["project", "source"]) {
  test(`rejected edit QA fails on silent ${changed} mutation`, async () => {
    const { verifyRejectedEdit } = await import("../../../observability/local/qa-workload.mjs");
    let rejected = false;
    const call = async (name) => {
      if (name === "headless.edit.execute") rejected = true;
      return { timeline: { revision: "same", markers: changed === "project" && rejected ? ["private"] : [] } };
    };
    await assert.rejects(verifyRejectedEdit(call, { projectId: "synthetic" }, "canary",
      async () => changed === "source" && rejected ? "modified" : "original"),
    new RegExp(`Rejected edit changed ${changed}`));
  });
}
