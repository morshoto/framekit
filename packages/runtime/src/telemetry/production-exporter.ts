import { resolveTelemetryConsent } from "./consent.js";
import { TELEMETRY_POLICY } from "./contract.js";
import { encodeProductionTelemetryBatch } from "./production-batch.js";
import type { OtlpExportMetricsServiceRequest, TelemetryExporter, TelemetryExportResult } from "./otlp.js";

interface ProductionTransportOptions {
  readonly canSend: () => boolean;
  readonly now?: () => number;
  readonly send?: typeof fetch;
}

export interface ConsentGatedProductionTransportOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Defaults to TELEMETRY_POLICY.productionActivated (false in shipped releases). */
  readonly releaseActivated?: boolean;
  readonly now?: () => number;
  readonly send?: typeof fetch;
}

const DROPPED = Object.freeze({ ok: false, dropped: true });

/** HTTPS transport for an approved release endpoint. Runtime activation is separate. */
export class ProductionTelemetryHttpsExporter implements TelemetryExporter {
  private readonly endpoint: string;
  private active: AbortController | undefined;
  private closed = false;

  constructor(endpoint: string, private readonly options: ProductionTransportOptions) {
    const url = new URL(endpoint);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/v1/metrics") {
      throw new Error("The production telemetry endpoint must be a credential-free HTTPS /v1/metrics URL.");
    }
    this.endpoint = url.href;
  }

  async export(payload: OtlpExportMetricsServiceRequest, timeoutMs: number): Promise<TelemetryExportResult> {
    if (this.closed || this.active) return DROPPED;
    try {
      if (!this.options.canSend()) return DROPPED;
      const batch = encodeProductionTelemetryBatch(payload, (this.options.now ?? Date.now)());
      if (!batch) return DROPPED;
      const controller = new AbortController();
      this.active = controller;
      const timeout = Math.min(
        TELEMETRY_POLICY.overheadBudget.maxExportTimeoutMs,
        Number.isFinite(timeoutMs) ? Math.max(1, timeoutMs) : 1000,
      );
      const timer = setTimeout(() => controller.abort(), timeout);
      timer.unref();
      try {
        const result = await (this.options.send ?? fetch)(this.endpoint, {
          method: "POST",
          body: JSON.stringify(batch),
          signal: controller.signal,
          redirect: "error",
          credentials: "omit",
          headers: { "content-type": "application/json" },
        });
        void result.body?.cancel().catch(() => undefined);
        return result.status === 204 ? { ok: true, statusCode: 204 } : DROPPED;
      } finally {
        clearTimeout(timer);
        this.active = undefined;
      }
    } catch {
      // An ambiguous send is dropped. Retrying it could double-count the delta.
      return DROPPED;
    }
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.active?.abort();
  }
}

/**
 * Bind ProductionTelemetryHttpsExporter to the revocable #944 consent snapshot.
 * Production remains disabled by default unless releaseActivated is explicitly enabled.
 */
export function createConsentGatedProductionExporter(
  endpoint: string,
  options: ConsentGatedProductionTransportOptions = {},
): ProductionTelemetryHttpsExporter {
  const releaseActivated = options.releaseActivated ?? TELEMETRY_POLICY.productionActivated;
  const consent = resolveTelemetryConsent(options.env ?? process.env, {});
  const initialProductionConsent =
    consent.status.requestedMode === "production" && consent.status.reason === "release-disabled";

  return new ProductionTelemetryHttpsExporter(endpoint, {
    canSend: () => releaseActivated && initialProductionConsent && consent.stillAllowed(),
    now: options.now,
    send: options.send,
  });
}
