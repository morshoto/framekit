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
  const open: DeliveryPorts["open"] = async (xml, binding, attemptId) => {
    const expected = identity(binding, attemptId);
    const key = digest(binding.operationId);
    if (digest(xml) !== binding.xmlDigest || Date.now() >= binding.expiresAt) return "unknown";
    for (const root of stores) {
      if (!readRegular(join(root, "grant-" + key)).equals(Buffer.from(expected))) return "unknown";
    }
    for (const root of stores) {
      if (!publishExclusive(root, "decision-" + key, expected)) return "unknown";
    }
    if (Date.now() >= binding.expiresAt) return "unknown";
    return write(xml);
  };
  return { open };
}
