import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve, dirname } from "node:path";
import { DEFAULT_LOCAL_OTLP_ENDPOINT, validateLocalOtlpEndpoint } from "./config.js";
import { TELEMETRY_POLICY, type TelemetryMode } from "./contract.js";

export const TELEMETRY_CONSENT_POLICY_VERSION = 1;
type Environment = Readonly<Record<string, string | undefined>>;

type StoredPreference =
  | { readonly state: "missing" | "invalid" }
  | { readonly state: "saved"; readonly mode: TelemetryMode; readonly revision: string };

export interface TelemetryConsentStatus {
  readonly effectiveMode: "off" | "local";
  readonly requestedMode: TelemetryMode;
  readonly reason: "off" | "local" | "invalid-state" | "invalid-mode" | "invalid-endpoint" |
    "consent-required" | "release-disabled";
}

export function getTelemetryConsentStatus(env: Environment = process.env): TelemetryConsentStatus {
  return consentStatus(env, readPreference(preferencePath(env)));
}

export async function setTelemetryPreference(
  env: Environment,
  mode: TelemetryMode,
  acceptedPolicyVersion?: string,
): Promise<void> {
  if (mode === "production" && acceptedPolicyVersion !== String(TELEMETRY_CONSENT_POLICY_VERSION)) {
    throw new Error("Explicit consent for the current telemetry policy version is required.");
  }

  const path = preferencePath(env);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ policyVersion: TELEMETRY_CONSENT_POLICY_VERSION, mode }) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** A running exporter may use only its original local preference snapshot. */
export function resolveTelemetryConsent(env: Environment, overrides: { mode?: string; endpoint?: string }) {
  const path = preferencePath(env);
  const initial = readPreference(path);
  return {
    status: consentStatus({
      ...env,
      FRAMEKIT_TELEMETRY_MODE: overrides.mode ?? env.FRAMEKIT_TELEMETRY_MODE,
      FRAMEKIT_TELEMETRY_OTLP_ENDPOINT: overrides.endpoint ?? env.FRAMEKIT_TELEMETRY_OTLP_ENDPOINT,
    }, initial),
    stillAllowed: () => {
      const current = readPreference(path);
      return initial.state === "missing"
        ? current.state === "missing"
        : initial.state === "saved" && current.state === "saved" && initial.revision === current.revision;
    },
  };
}

function consentStatus(env: Environment, preference: StoredPreference): TelemetryConsentStatus {
  const statusOff = (reason: TelemetryConsentStatus["reason"], requestedMode: TelemetryMode = "off") =>
    ({ effectiveMode: "off" as const, requestedMode, reason });
  if (preference.state === "invalid") return statusOff("invalid-state");
  const savedMode = preference.state === "saved" ? preference.mode : undefined;
  const mode = env.FRAMEKIT_TELEMETRY_MODE?.trim().toLowerCase() ?? savedMode ?? TELEMETRY_POLICY.defaultMode;
  if (mode === "off" || savedMode === "off") return statusOff("off");
  if (mode === "production") {
    // The approved policy has production activation disabled. An opted-in
    // preference can be stored while the shipped configuration stays off.
    return statusOff(savedMode === "production" ? "release-disabled" : "consent-required", mode);
  }
  if (mode !== "local") return statusOff("invalid-mode");
  if (!validateLocalOtlpEndpoint(env.FRAMEKIT_TELEMETRY_OTLP_ENDPOINT ?? DEFAULT_LOCAL_OTLP_ENDPOINT)) {
    return statusOff("invalid-endpoint", mode);
  }
  return { effectiveMode: "local", requestedMode: mode, reason: "local" };
}

function preferencePath(env: Environment): string {
  return resolve(env.FRAMEKIT_STATE_DIR ?? resolve(homedir(), ".framekit"), "telemetry-consent.json");
}

function readPreference(path: string): StoredPreference {
  // Bound the read and reject links and special files, including a FIFO that
  // could otherwise block MCP startup waiting for a writer.
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(descriptor, { bigint: true });
    if (!stat.isFile() || stat.size > 256n || (stat.mode & 0o077n) !== 0n) return { state: "invalid" };
    const buffer = Buffer.alloc(257);
    const length = readSync(descriptor, buffer);
    if (length !== Number(stat.size)) return { state: "invalid" };
    const record: unknown = JSON.parse(buffer.toString("utf8", 0, length));
    if (!record || typeof record !== "object" || !("policyVersion" in record) || !("mode" in record)
      || Object.keys(record).length !== 2 || record.policyVersion !== TELEMETRY_CONSENT_POLICY_VERSION
      || (record.mode !== "off" && record.mode !== "local" && record.mode !== "production")) {
      return { state: "invalid" };
    }
    return { state: "saved", mode: record.mode, revision: `${stat.dev}:${stat.ino}:${stat.ctimeNs}` };
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "invalid" };
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}
