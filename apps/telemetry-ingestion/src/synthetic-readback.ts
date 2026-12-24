import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { syntheticCases } from "./synthetic-cases.js";

function check(condition: boolean): asserts condition {
  if (!condition) throw new Error("Readback mismatch.");
}

/** Read the sealed canary through Google APIs independently of the service writer. */
export async function verifySyntheticReadback(project: string, hour: string, token: string, send = fetch) {
  const start = Date.parse(hour);
  check(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) && !!token && Number.isFinite(start));
  const cases = syntheticCases(start);
  check(cases.timeBucket === hour);
  const end = new Date(start + 3_600_000).toISOString().replace(".000Z", "Z");
  const signal = AbortSignal.timeout(30_000);
  async function get(url: string) {
    const response = await send(url, { headers: { authorization: "Bearer " + token }, redirect: "error", signal });
    check(response.ok);
    return response.json();
  }

  const name = encodeURIComponent("hourly/" + hour + ".json");
  const snapshot = await get("https://storage.googleapis.com/storage/v1/b/" + project +
    "-telemetry-synthetic/o/" + name + "?alt=media");
  const [counter, histogram] = JSON.parse(cases.valid).points;
  const counts = histogram.buckets.map((count: number) => count * 2);
  const expected = [
    { ...counter, value: 20 }, { ...histogram, buckets: counts }, ...JSON.parse(cases.suppressed).points,
  ];
  // Independent clients can commit in either order.
  check(Array.isArray(snapshot?.points) && snapshot.points.length === expected.length &&
    expected.every(point => snapshot.points.some((stored: unknown) => isDeepStrictEqual(stored, point))) &&
    isDeepStrictEqual(snapshot, { schemaVersion: 1, timeBucket: hour, sealed: true, points: snapshot.points }));

  async function verifySeries(suffix: string, labels: Record<string, string>, count: number) {
    const type = "custom.googleapis.com/framekit_synthetic/v1/framekit/mcp/tool/" + suffix;
    const query = new URLSearchParams({
      filter: 'metric.type = "' + type + '"', "interval.startTime": hour, "interval.endTime": end, view: "FULL",
    });
    const page = await get("https://monitoring.googleapis.com/v3/projects/" + project + "/timeSeries?" + query);
    check(!page?.nextPageToken && !page?.executionErrors?.length && !page?.unreachable?.length &&
      Array.isArray(page?.timeSeries) && page.timeSeries.length === 1);
    const series = page.timeSeries[0];
    check(series?.metricKind === "GAUGE" && series.valueType === "INT64" &&
      isDeepStrictEqual(series.metric, { type, labels }) &&
      isDeepStrictEqual(series.resource, { type: "global", labels: { project_id: project } }) &&
      Array.isArray(series.points) && series.points.length === 1);
    const point = series.points[0];
    check(point?.interval?.endTime === end && (point.interval.startTime ?? end) === end &&
      isDeepStrictEqual(point.value, { int64Value: String(count) }));
  }

  await verifySeries("executions", counter.attributes, 20);
  for (const [index, count] of counts.entries()) await verifySeries("duration/bin_" + index, histogram.attributes, count);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await verifySyntheticReadback(process.argv[2], process.argv[3], readFileSync(0, "utf8").trim());
    console.log("Synthetic aggregate readback passed.");
  } catch {
    console.error("Synthetic aggregate readback failed.");
    process.exitCode = 1;
  }
}
