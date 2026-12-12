import { setTimeout as delay } from "node:timers/promises";

export async function waitForFixtureCounts(query, expected, { timeoutMs = 15_000, intervalMs = 250 } = {}) {
  const deadline = performance.now() + timeoutMs;
  while (true) {
    const results = await Promise.all(expected.map(([expression]) => query(expression)));
    const countsMatch = results.every((rows, index) => (
      rows.length === 1 && Number(rows[0].value[1]) === expected[index][1]
    ));
    const remainingMs = deadline - performance.now();
    if (countsMatch || remainingMs <= 0) return results;
    await delay(Math.min(intervalMs, remainingMs));
  }
}
