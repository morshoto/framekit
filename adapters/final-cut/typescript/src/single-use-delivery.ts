import { pinIntent, reserveDestination } from "./delivery-intent.js";
import { DeliveryJournal, digest, type Phase } from "./delivery-journal.js";
import { missingPublishEvidence } from "./publisher-status.js";

export interface DeliveryBinding {
  jobId: string;
  operationId: string;
  generation: number;
  publishFingerprint: string;
  searchFingerprint: string;
  enforcementEpoch: string;
  mcpBuild: string;
  extensionBuild: string;
  editorBuild: string;
  manifestDigest: string;
  xmlDigest: string;
  mediaDigests: string[];
  destinationUrl: string;
  parentIdentity: string;
  event: string;
  project: string;
  focusChanges: string[];
  readbackScope: string[];
  expiresAt: number;
}

// UTF-8 text is immutable. The receiver must use exactly this text, never reopen a path.
// A/B must independently reconstruct current evidence and hold control through creation.
export interface DeliveryPorts {
  preflight(): Promise<string>;
  validate(xml: string): { binding: DeliveryBinding; eligible: boolean; controlledThroughCreation: boolean };
  open(xml: string, binding: DeliveryBinding, attemptId: string): Promise<"acknowledged" | "unknown">;
  // Side-effect-free authority lookup. Observations must be independent, read-only
  // and idempotent: concurrent verification may repeat them, never an open.
  readbackAuthority(): { binding: DeliveryBinding; eligible: boolean };
  observe(scope: readonly string[]): Promise<{ binding: DeliveryBinding; attemptId: string; independentlyVerified: boolean }>;
}

export function identity(input: DeliveryBinding, attemptId: string) {
  const b = structuredClone(input);
  const text = (s: string) => typeof s === "string" && s.trim().length > 0;
  const sha = (s: string) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
  const fields = [attemptId, b.jobId, b.operationId, b.enforcementEpoch, b.mcpBuild, b.extensionBuild, b.editorBuild,
    b.destinationUrl, b.parentIdentity, b.event, b.project];
  const hashes = [b.publishFingerprint, b.searchFingerprint, b.manifestDigest, b.xmlDigest];
  if (!fields.every(text) || !hashes.every(sha) || !Array.isArray(b.mediaDigests) || !b.mediaDigests.length
    || ![...b.mediaDigests].every(sha) || ![b.focusChanges, b.readbackScope].every(a => Array.isArray(a) && [...a].every(text))
    || !Number.isSafeInteger(b.generation) || b.generation < 1 || !Number.isSafeInteger(b.expiresAt)) {
    throw Error("DELIVERY_BINDING_INVALID");
  }
  return digest(JSON.stringify([fields, hashes, b.generation, b.mediaDigests, b.focusChanges, b.readbackScope, b.expiresAt]));
}

function intentScope(b: DeliveryBinding) {
  return identity({ ...b, jobId: "alias" }, "alias");
}

function evidence({ jobId, operationId }: DeliveryBinding, attemptId: string, phase: Phase, canVerify: boolean) {
  const verified = phase === "verified";
  const acknowledged = verified || phase === "acknowledged" || phase === "verification-pending";
  const uncertain = phase === "dispatch-claimed" || phase === "possibly-dispatched";
  return {
    jobId, operationId, attemptId, phase,
    dispatchCertainty: verified ? "verified" : acknowledged ? "acknowledged" : uncertain ? "unknown" : "not-sent",
    acknowledgment: acknowledged ? "acknowledged" : uncertain ? "unknown" : "not-sent",
    verification: verified ? "verified" : acknowledged ? "pending" : "unavailable",
    retryScope: verified ? "none" : "observation-only",
    nextAction: verified ? "none" : canVerify ? "confirm-verification" : "inspect",
    missingEvidence: acknowledged || uncertain ? missingPublishEvidence(verified) : [],
  } as const;
}

/** Private offline seam. A stopped preflight is never taken over by another process. */
export class SingleUseDelivery {
  constructor(private readonly root: string, private readonly ports: DeliveryPorts) {}

  static inspect(root: string, b: DeliveryBinding, attemptId: string) {
    const { phase } = new DeliveryJournal(root, b.jobId, identity(b, attemptId)).read();
    if (phase === "initial") throw Error("DELIVERY_HISTORY_UNAVAILABLE");
    return evidence(b, attemptId, phase, false);
  }

  private journal(b: DeliveryBinding, attemptId: string) {
    return new DeliveryJournal(this.root, b.jobId, identity(b, attemptId));
  }

  status(b: DeliveryBinding, attemptId: string) {
    const { phase } = this.journal(b, attemptId).read();
    if (phase === "initial") throw Error("DELIVERY_HISTORY_UNAVAILABLE");
    const canVerify = (phase === "acknowledged" || phase === "verification-pending") && this.canObserve(b, attemptId);
    return evidence(b, attemptId, phase, canVerify);
  }

  private canObserve(b: DeliveryBinding, attemptId: string) {
    if (!b.readbackScope.length || Date.now() >= b.expiresAt) return false;
    try {
      const current = this.ports.readbackAuthority();
      return current.eligible === true && identity(current.binding, attemptId) === identity(b, attemptId)
        && Date.now() < b.expiresAt;
    } catch { return false; }
  }

  prepare(b: DeliveryBinding, attemptId: string) {
    const journal = this.journal(b, attemptId);
    const state = journal.read();
    if (state.phase === "initial") journal.append(state, "prepared");
    return this.status(b, attemptId);
  }

  approve(b: DeliveryBinding, attemptId: string) {
    const journal = this.journal(b, attemptId);
    const state = journal.read();
    if (state.phase === "prepared") {
      if (Date.now() >= b.expiresAt) throw Error("DELIVERY_APPROVAL_EXPIRED");
      pinIntent(this.root, b, intentScope(b), true);
      journal.append(state, "approved");
    }
    return this.status(b, attemptId);
  }

  async execute(input: DeliveryBinding, attemptId: string) {
    const b = structuredClone(input);
    const journal = this.journal(b, attemptId);
    const status = () => this.status(b, attemptId);
    const state = journal.read();
    if (state.phase !== "approved" || !journal.append(state, "preflight")) return status();
    const preflight = journal.read();
    const validate = (xml: string) => {
      const current = this.ports.validate(xml);
      if (current.eligible !== true || current.controlledThroughCreation !== true
        || identity(current.binding, attemptId) !== identity(b, attemptId)
        || typeof xml !== "string" || digest(xml) !== b.xmlDigest || Date.now() >= b.expiresAt) {
        throw Error("DELIVERY_PREFLIGHT_REJECTED");
      }
    };
    let xml: string;
    try {
      xml = await this.ports.preflight();
      validate(xml);
    } catch {
      journal.append(preflight, "rejected-before-dispatch");
      return status();
    }
    pinIntent(this.root, b, intentScope(b), false);
    const checkOwner = reserveDestination(this.root, b, identity(b, attemptId), intentScope(b));
    if (!checkOwner) {
      journal.append(preflight, "rejected-before-dispatch");
      return status();
    }
    // Never catch a persistence
    // failure as preflight rejection: the link may already be visible.
    if (!journal.append(preflight, "dispatch-claimed")) return status();
    const claim = journal.read();
    if (claim.phase !== "dispatch-claimed" || claim.index !== preflight.index + 1) throw Error("DELIVERY_CLAIM_UNAVAILABLE");
    let acknowledged = false;
    try {
      checkOwner();
      pinIntent(this.root, b, intentScope(b), false);
      validate(xml); // Recheck after the storage barrier, with no await before open.
      acknowledged = await this.ports.open(xml, b, attemptId) === "acknowledged";
    } catch { /* The receiver may already have accepted the document. */ }
    journal.append(claim, acknowledged ? "acknowledged" : "possibly-dispatched");
    return status();
  }

  async verify(input: DeliveryBinding, attemptId: string) {
    const b = structuredClone(input);
    const journal = this.journal(b, attemptId);
    let state = journal.read();
    if (state.phase === "acknowledged" && this.canObserve(b, attemptId)) {
      journal.append(state, "verification-pending");
      state = journal.read();
    }
    if (state.phase === "verification-pending" && this.canObserve(b, attemptId)) {
      let verified = false;
      try {
        const observation = await this.ports.observe([...b.readbackScope]);
        verified = observation.independentlyVerified === true && observation.attemptId === attemptId
          && identity(observation.binding, attemptId) === identity(b, attemptId) && this.canObserve(b, attemptId);
      } catch { /* Retain pending evidence unless another verifier already completed. */ }
      if (verified) journal.append(state, "verified");
    }
    return this.status(b, attemptId);
  }
}
