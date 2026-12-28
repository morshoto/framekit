import { randomUUID } from "node:crypto";
import type { HeadlessDecisionRequest } from "./headless-decision-plan.js";

type Selection = { projectId: string; planRef: string };

/** One store per MCP server. A snapshot saves copying inputs, never revalidation or approval. */
export class DecisionPlanReferences {
  private readonly entries = new Map<string, { json: string; projectId: string; digest: string; expiresAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  issue(input: HeadlessDecisionRequest, digest: string): string | undefined {
    // Validated MCP arguments are JSON. Keep the complete request or require full replay.
    const json = JSON.stringify(input);
    if (Buffer.byteLength(json) > 65536) return;
    const now = this.now();
    for (const [key, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(key);
    while (this.entries.size >= 64) this.entries.delete(this.entries.keys().next().value!);
    const key = `decision-plan-${randomUUID()}`;
    this.entries.set(key, { json, projectId: input.projectId, digest, expiresAt: now + 600_000 });
    return key;
  }

  resolve(input: HeadlessDecisionRequest | Selection, digest: string): HeadlessDecisionRequest {
    if (!("planRef" in input)) return input;
    const entry = this.entries.get(input.planRef);
    if (!entry || entry.expiresAt <= this.now() || entry.projectId !== input.projectId || entry.digest !== digest) {
      throw new Error("STALE_DECISION_PLAN: obtain a fresh planRef and planDigest together from headless.decision.plan in this session");
    }
    // Consume synchronously before any project or evidence reads can interleave.
    this.entries.delete(input.planRef);
    return JSON.parse(entry.json) as HeadlessDecisionRequest;
  }
}
