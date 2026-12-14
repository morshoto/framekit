import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  createTelemetryFromEnv,
  getTelemetryConsentStatus,
  setTelemetryPreference,
} from "@framekit/runtime";

async function isolatedState(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "framekit-consent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { FRAMEKIT_STATE_DIR: directory };
}

test("production requests require current consent and a separate release activation", async (t) => {
  const env = { ...await isolatedState(t), FRAMEKIT_TELEMETRY_MODE: "production" };
  assert.equal(getTelemetryConsentStatus(env).reason, "consent-required");
  await assert.rejects(setTelemetryPreference(env, "production", "0"), /policy version/i);
  await setTelemetryPreference(env, "production", "1");
  assert.equal(getTelemetryConsentStatus(env).effectiveMode, "off");
  assert.equal(getTelemetryConsentStatus(env).reason, "release-disabled");
  assert.equal(getTelemetryConsentStatus({ ...env, FRAMEKIT_TELEMETRY_MODE: "off" }).effectiveMode, "off");
  assert.equal(createTelemetryFromEnv(env).mode, "off");
});

test("default off, explicit disable, and invalid or outdated state fail closed", async (t) => {
  const env = await isolatedState(t);
  const local = { ...env, FRAMEKIT_TELEMETRY_MODE: "local" };
  assert.equal(createTelemetryFromEnv(env).mode, "off");
  assert.equal(createTelemetryFromEnv(local).mode, "local");
  await setTelemetryPreference(env, "off");
  assert.equal(createTelemetryFromEnv(local).mode, "off");
  await setTelemetryPreference(env, "local");
  assert.equal(createTelemetryFromEnv(env).mode, "local");
  const state = join(env.FRAMEKIT_STATE_DIR, "telemetry-consent.json");
  for (const contents of ["{", '{"policyVersion":0,"mode":"local"}', '{"policyVersion":1,"mode":"local","extra":true}']) {
    await writeFile(state, contents, { mode: 0o600 });
    assert.equal(getTelemetryConsentStatus(local).reason, "invalid-state");
    assert.equal(createTelemetryFromEnv(local).mode, "off");
  }
});

test("startup preferences ignore generic OTEL endpoints and reject cross-mode overrides", async (t) => {
  const env = {
    ...await isolatedState(t),
    FRAMEKIT_TELEMETRY_MODE: "local",
    OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example",
  };
  assert.equal(getTelemetryConsentStatus(env).effectiveMode, "local");
  assert.equal(createTelemetryFromEnv({ ...env, FRAMEKIT_TELEMETRY_OTLP_ENDPOINT: "https://collector.example" }).mode, "off");
});

test("revocation cancels an in-flight send and discards queued metrics even after re-enable", { timeout: 5000 }, async (t) => {
  const env = await isolatedState(t);
  await mkdir(env.FRAMEKIT_STATE_DIR, { recursive: true });
  let requests = 0;
  const arrived = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const server = createServer((_request, response) => {
    requests += 1;
    response.once("close", () => aborted.resolve());
    arrived.resolve();
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await setTelemetryPreference(env, "local");
  const telemetry = createTelemetryFromEnv({
    ...env,
    FRAMEKIT_TELEMETRY_OTLP_ENDPOINT: `http://127.0.0.1:${address.port}`,
  }, { exportIntervalMs: 0, collectProcessMetrics: false, exportTimeoutMs: 2000 });
  const record = () => telemetry.recordServerStart({ transport: "stdio", editorMode: "fixture", installChannel: "source" });
  record();
  const first = telemetry.flush();
  await arrived.promise;
  record();
  const queued = telemetry.flush();
  await setTelemetryPreference(env, "off");
  await setTelemetryPreference(env, "local");
  await Promise.race([
    aborted.promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("request was not promptly cancelled")), 1000).unref()),
  ]);
  await Promise.all([first, queued]);
  record();
  await telemetry.flush();
  await telemetry.shutdown();
  assert.equal(requests, 1);
  assert.equal(telemetry.getDiagnostics().active, false);
});
