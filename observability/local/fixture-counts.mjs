import { setTimeout as delay } from "node:timers/promises";

export async function waitForFixtureCounts(query, expected, { timeoutMs = 15_000, intervalMs = 250 } = {}) {
  const deadline = performance.now() + timeoutMs;
  while (true) {
    const results = await Promise.all(expected.map(([expression]) => query(expression)));
    if (results.every((rows) => rows.length > 0) || performance.now() >= deadline) return results;
    await delay(intervalMs);
  }
}
