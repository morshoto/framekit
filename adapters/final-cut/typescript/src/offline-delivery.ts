import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { TimelineIr } from "@framekit/runtime";
import { deliveryRoot, DeliveryJournal, digest, publishExclusive } from "./delivery-journal.js";
import { SingleUseDelivery, type DeliveryBinding, type DeliveryPorts } from "./single-use-delivery.js";
import { destinationTimelineDigest, validateDestinationFcpxml, type DestinationManifest,
  type DestinationObservation } from "./destination-fcpxml.js";

type Request = { job: string; operation: string; attemptId: string; destination: string; event: string; project: string };
type Document = { xml: string; manifest: DestinationManifest; manifestSha256: string };
type Approval = { binding: DeliveryBinding; attemptId: string };
type Builds = Pick<DeliveryBinding, "mcpBuild" | "extensionBuild" | "editorBuild">;

export function buildKey(builds?: Builds) {
  const tuple = [builds?.mcpBuild, builds?.extensionBuild, builds?.editorBuild];
  return tuple.every(value => typeof value === "string" && value.trim()) ? JSON.stringify(tuple) : "";
}

export function readRegular(path: string) {
  if (!lstatSync(path).isFile()) throw Error("DELIVERY_FILE_INVALID");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw Error("DELIVERY_FILE_INVALID");
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

// Job-local review files share the coordinator's single trusted directory.
// No receiver, eligibility probe, consent generation or dispatch fallback.
export function offlineJob(root: string, job: string) {
  root = deliveryRoot(root);
  if (typeof job !== "string" || !job.trim()) {
    throw Error("DELIVERY_STORE_INVALID");
  }
  const name = (kind: string) => "job-" + digest(job) + "-" + kind;
  const path = (kind: string) => join(root, name(kind));
  const read = (kind: string) => readRegular(path(kind));
  function requireExact(kind: string, text: string) {
    const bytes = read(kind);
    if (!bytes.equals(Buffer.from(text))) throw Error("DELIVERY_RECORD_CONFLICT");
    return bytes;
  }
  function publish(kind: string, text: string) {
    publishExclusive(root, name(kind), text);
    return requireExact(kind, text);
  }
  function inspect(request: Partial<Request>) {
    const hasApproval = () => lstatSync(path("approval"), { throwIfNoEntry: false });
    if (!hasApproval()) {
      const key = digest(job);
      const chain = readdirSync(root).filter(entry => entry.startsWith(key + "."));
      if (!chain.length) return;
      if (!hasApproval()) {
        let checkpoint;
        try {
          const first = JSON.parse(readRegular(join(root, key + ".1")).toString());
          if (/^[a-f0-9]{64}$/.test(first.identity)) {
            checkpoint = DeliveryJournal.inspect(root, key, first.identity, chain).phase;
          }
        } catch { /* No trustworthy checkpoint. Never infer a dispatch outcome. */ }
        return { reason: "incomplete-history", checkpoint } as const;
      }
    }
    const { binding, attemptId }: Approval = JSON.parse(read("approval").toString());
    if (binding.jobId !== job || [
      [request.job, job], [request.operation, binding.operationId], [request.attemptId, attemptId],
      [request.destination, binding.destinationUrl], [request.event, binding.event], [request.project, binding.project],
    ].some(([given, saved]) => given !== undefined && given !== saved)) throw Error("DELIVERY_JOB_MISMATCH");
    return SingleUseDelivery.inspect(root, binding, attemptId);
  }
  function prepare(request: Request, timeline: TimelineIr, document: Document, initial: DestinationObservation) {
    const { xml, manifest, manifestSha256 } = structuredClone(document);
    const { operation, attemptId } = request;
    if (request.job !== job || ![operation, attemptId].every(id => typeof id === "string" && id.trim())
      || request.destination !== manifest.destinationUrl || request.event !== manifest.event.name
      || request.project !== manifest.project.name) throw Error("DELIVERY_REQUEST_MISMATCH");
    const preparation = JSON.stringify([job, operation, attemptId, manifestSha256]);
    function validate(bytes: Uint8Array, snapshot: DestinationObservation, controlled: boolean) {
      return validateDestinationFcpxml({
        bytes, manifest, approvedManifestSha256: manifestSha256,
        current: { ...snapshot, revision: timeline.revision, timelineDigest: destinationTimelineDigest(timeline),
          controlThroughCreation: controlled },
      }).status === "validated";
    }
    validate(Buffer.from(xml), initial, false);
    publish("preparation", preparation);
    validate(publish("review.fcpxml", xml), initial, false);
    const fields = {
      jobId: job, operationId: operation, xmlDigest: manifest.xmlSha256, manifestDigest: manifestSha256,
      mediaDigests: manifest.media.map(media => media.sha256), destinationUrl: manifest.destinationUrl,
      parentIdentity: manifest.parentIdentity, event: manifest.event.name, project: manifest.project.name,
    };
    function approval(binding: DeliveryBinding) {
      if (!isDeepStrictEqual({ ...binding, ...fields }, binding)) throw Error("DELIVERY_APPROVAL_MISMATCH");
      return JSON.stringify({ binding, attemptId });
    }
    return {
      fields: structuredClone(fields), validate,
      retrievable() {
        try { requireExact("review.fcpxml", xml); return true; } catch { return false; }
      },
      artifact: () => requireExact("review.fcpxml", xml),
      saveApproval(binding: DeliveryBinding) {
        requireExact("preparation", preparation);
        requireExact("review.fcpxml", xml);
        publish("approval", approval(binding));
      },
      checkApproval(binding: DeliveryBinding) {
        requireExact("review.fcpxml", xml);
        requireExact("preparation", preparation);
        requireExact("approval", approval(binding));
      },
    };
  }
  return { inspect, prepare, path };
}

// A caller must independently establish current readback ownership. No open
// port is accepted, even when the saved phase is approved or uncertain.
export function verificationOnly(root: string, ports: Pick<DeliveryPorts, "readbackAuthority" | "observe">) {
  const unavailable = (): never => { throw Error("DELIVERY_DISPATCH_DISABLED"); };
  const verifier = new SingleUseDelivery(root, {
    readbackAuthority: () => ports.readbackAuthority(), observe: scope => ports.observe(scope),
    open: unavailable, preflight: unavailable, validate: unavailable,
  });
  return (binding: DeliveryBinding, attemptId: string) => verifier.verify(binding, attemptId);
}
