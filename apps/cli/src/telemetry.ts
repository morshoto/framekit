import {
  getTelemetryConsentStatus,
  setTelemetryPreference,
  TELEMETRY_CONSENT_POLICY_VERSION,
} from "@framekit/headless-application";

const disclosure = "Optional production telemetry sends bounded aggregate workflow and reliability counts and timings. "
  + "It excludes prompts, paths, media, and persistent identifiers. "
  + "You can disable future sends at any time. Aggregates already sent cannot be recalled individually.";

export async function runTelemetryCommand(args: string[]): Promise<void> {
  const [command, ...flags] = args;
  const version = String(TELEMETRY_CONSENT_POLICY_VERSION);
  if (command === "disable" && flags.length === 0) {
    await setTelemetryPreference(process.env, "off");
  } else if (command === "enable" && flags[0] === "--local" && flags.length === 1) {
    await setTelemetryPreference(process.env, "local");
  } else if (command === "enable" && flags[0] === "--production") {
    if (flags.length !== 3 || flags[1] !== "--accept-policy" || flags[2] !== version) {
      throw new Error(`${disclosure}\nTo give consent, run framekit telemetry enable --production --accept-policy ${version}`);
    }
    await setTelemetryPreference(process.env, "production", version);
  } else if (command !== "status" || flags.length !== 0) {
    throw new Error("Usage: framekit telemetry status | enable --local | enable --production | disable");
  }

  const status = getTelemetryConsentStatus(process.env);
  const details = {
    off: "No telemetry is sent.",
    local: "Sends only to the configured loopback collector.",
    "invalid-state": "The saved preference is invalid or outdated. Run a telemetry enable or disable command to replace it.",
    "invalid-mode": "The requested environment mode is invalid.",
    "invalid-endpoint": "The configured collector is outside the supported loopback destinations.",
    "consent-required": "Production requires explicit consent. Run framekit telemetry enable --production to review the policy.",
    "release-disabled": "Production consent is saved. The release keeps production telemetry disabled.",
  }[status.reason];
  process.stdout.write(`Telemetry is ${status.effectiveMode}. ${details}\n`);
}
