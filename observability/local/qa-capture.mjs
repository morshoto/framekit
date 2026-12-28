import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";

export async function captureTrial({ caseId, revision, buildCommit }, run) {
  let peakRssKiB = null;
  let state;
  const start = performance.now();
  try {
    await run({
      mode: "off",
      onResources(resources) { peakRssKiB = resources.peakRssKiB; },
    });
    state = "completed";
  } catch (error) {
    state = error?.code === ErrorCode.RequestTimeout || error?.code === "ETIMEDOUT"
      || error?.name === "TimeoutError" ? "timeout" : "failed";
  }
  return { caseId, revision, buildCommit, state, elapsedMs: performance.now() - start, peakRssKiB };
}
