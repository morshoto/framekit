// Only the generated, closed toy store uses this model. No native allowlist.
export function decide(input) {
  if (input?.build !== "toy-A" || input.os !== "toy-os") return "build";
  if (input.model !== "toy-1") return "model";
  if (!["marker", "trim-one-frame"].includes(input.operation)) return "operation";
  if (input.ownership !== "closed-exclusive") return "ownership";
  if (input.alias !== false) return "alias";
  if (input.independent !== true) return "shared";
  if (input.sidecars !== "absent") return "sidecars";
  if (typeof input.baseline !== "string" || !/^[a-f0-9]{64}$/.test(input.baseline) ||
      input.source !== input.baseline) return "baseline";
  if (input.backup !== input.source) return "backup";
  return "simulate";
}
