import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { deliveryRoot, digest, publishExclusive } from "./delivery-journal.js";
import { readRegular } from "./offline-delivery.js";
import { identity, type DeliveryBinding, type DeliveryPorts } from "./single-use-delivery.js";

// Private offline receiver. The approval owner must bind a new epoch before
// consent. Never restore this object from disk or allow a dispatcher to provision.
// Process loss strands all approvals. A memory snapshot or an unmediated writer
// is outside this boundary, so no result here permits historical handback.
export function executionAuthority(
  roots: readonly [string, string],
  write: (xml: string) => Promise<"acknowledged" | "unknown">,
) {
  const stores = [deliveryRoot(roots[0]), deliveryRoot(roots[1])];
  const epoch = randomUUID();
  const grants = new Map<string, string | null>();
  function provision(binding: DeliveryBinding, attemptId: string) {
    const key = digest(binding.operationId);
    const expected = identity(binding, attemptId);
    if (binding.enforcementEpoch !== epoch || grants.has(key) || Date.now() >= binding.expiresAt) {
      throw Error("DELIVERY_GRANT_INVALID");
    }
    // Mark the slot unusable first. Partial publications never become grants.
    grants.set(key, null);
    for (const root of stores) {
      if (!publishExclusive(root, "grant-" + key, expected)) throw Error("DELIVERY_GRANT_EXISTS");
    }
    grants.set(key, expected);
  }
  function decide(binding: DeliveryBinding, attemptId: string, decision: "spent" | "revoked") {
    const expected = identity(binding, attemptId);
    const key = digest(binding.operationId);
    if (grants.get(key) !== expected) return false;
    grants.set(key, null);
    for (const root of stores) {
      if (!readRegular(join(root, "grant-" + key)).equals(Buffer.from(expected))) return false;
    }
    return stores.every(root => publishExclusive(root, "decision-" + key, decision + ":" + expected));
  }
  const open: DeliveryPorts["open"] = async (xml, binding, attemptId) => {
    if (digest(xml) !== binding.xmlDigest || Date.now() >= binding.expiresAt) return "unknown";
    if (!decide(binding, attemptId, "spent") || Date.now() >= binding.expiresAt) return "unknown";
    return write(xml);
  };
  // A successful revoke excludes only future mediated execution. A spent
  // operation may still be in flight, even if the target currently looks intact.
  function revoke(binding: DeliveryBinding, attemptId: string) {
    return decide(binding, attemptId, "revoked") ? "revoked" : "unknown";
  }
  return { epoch, provision, open, revoke };
}
