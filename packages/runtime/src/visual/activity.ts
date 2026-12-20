import { createHash } from "node:crypto";
import type { AnalyzerDescriptor, MediaSourceIdentity } from "../domain/media.js";
import type { RationalTime, TimeRange } from "../domain/primitives.js";

export interface ActivityEvidence {
  source: MediaSourceIdentity;
  provider: AnalyzerDescriptor;
  coverage: TimeRange;
  frameDuration: RationalTime;
  frozenQuiet: TimeRange[];
  quiet: TimeRange[];
  limitations: string[];
  digest: string;
}

export interface ActivityAnalyzer {
  analyze(source: MediaSourceIdentity, signal?: AbortSignal): Promise<ActivityEvidence>;
}

/** Stable through JSON transport. Consumers must also remeasure against the registered source. */
export function activityDigest(value: Omit<ActivityEvidence, "digest"> & { digest?: string }) {
  const { digest: _, ...payload } = value;
  const text = JSON.stringify(payload, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(k => [k, item[k]])) : item);
  return "sha256:" + createHash("sha256").update(text).digest("hex");
}
