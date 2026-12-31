import { join } from "node:path";
import { deliveryRoot, digest, publishExclusive } from "./delivery-journal.js";
import { readRegular } from "./offline-delivery.js";
import { identity, type DeliveryBinding, type DeliveryPorts } from "./single-use-delivery.js";

// Private offline receiver. Only the approval owner provisions the same immutable
// grant in two trusted stores. Never provision from a dispatch or during recovery.
export function provisionWitness(root: string, binding: DeliveryBinding, attemptId: string) {
  const key = digest(binding.operationId);
  if (!publishExclusive(deliveryRoot(root), "grant-" + key, identity(binding, attemptId))) {
    throw Error("DELIVERY_GRANT_EXISTS");
  }
}

// Require both first publications in this invocation. One fixed witness must
// retain history across every restore. Local directories cannot prove isolation.
// A partial spend strands the operation. Never resume it or infer completion.
export function executionAuthority(
  roots: readonly [string, string],
  write: (xml: string) => Promise<"acknowledged" | "unknown">,
) {
  const stores = [deliveryRoot(roots[0]), deliveryRoot(roots[1])];
  function decide(binding: DeliveryBinding, attemptId: string, decision: "spent" | "revoked") {
    const expected = identity(binding, attemptId);
    const key = digest(binding.operationId);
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
  return { open, revoke };
}
