function statistics(samples, field) {
  const sorted = samples.map(sample => sample[field]).sort((left, right) => left - right);
  const half = Math.floor(sorted.length / 2);
  return {
    min: sorted[0],
    median: sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2,
    max: sorted.at(-1),
  };
}

export function summarizeScenario(name, baseline, candidate) {
  const samples = { baseline, candidate };
  const result = { samples };
  const all = [...baseline, ...candidate];
  if (all.length && all.some(sample => sample.status === "unsupported") && all.every(sample => sample.status !== "failed")) {
    return { ...result, status: "unsupported" };
  }
  const fields = name === "render" ? ["wallMs", "peakRssKiB"] : ["wallMs"];
  if (baseline.length < 3 || baseline.length !== candidate.length || all.some(sample =>
    sample.status !== "passed" || (name === "render" && sample.artifactVerified !== true)
      || fields.some(field => !Number.isFinite(sample[field]) || sample[field] <= 0))) {
    return { ...result, status: "incomplete" };
  }
  const metrics = Object.fromEntries(fields.map(field => {
    const before = statistics(baseline, field);
    const after = statistics(candidate, field);
    return [field, { baseline: before, candidate: after, medianDelta: after.median - before.median }];
  }));
  return { ...result, status: "compared", metrics };
}

export function summarizeReport(report) {
  const rows = Object.entries(report.scenarios).map(([name, { status, metrics }]) => {
    if (!metrics) return `| ${name} | ${status} | — | — | — |`;
    return Object.entries(metrics).map(([metric, { baseline, candidate, medianDelta }]) => {
      const format = ({ min, median, max }) => `${median.toFixed(2)} [${min.toFixed(2)}, ${max.toFixed(2)}]`;
      return `| ${name} | ${metric} | ${format(baseline)} | ${format(candidate)} | ${medianDelta.toFixed(2)} |`;
    }).join("\n");
  });
  return [
    "# Packaged Framekit runtime comparison",
    "",
    `Baseline ${report.packages.baseline.version} · Candidate ${report.packages.candidate.version} · ${report.runner.platform}/${report.runner.arch} · ${report.repeats} paired samples`,
    "",
    "| Scenario | Measurement | Baseline median [min, max] | Candidate median [min, max] | Median delta |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
    "Render RSS is the sampled peak sum for the MCP process and descendants. Only independently verified renders contribute metrics.",
    "See report.json for toolchain, tarball identity, raw samples, and any incomplete or unsupported scenarios.",
    "",
  ].join("\n");
}

export function selectScenarioPrerequisites(availableTools, missingExecutables) {
  const available = new Set(availableTools);
  const fixture = ["headless.project.create", "headless.media.register", "headless.edit.execute"]
    .filter(tool => !available.has(tool));
  fixture.push(...missingExecutables.filter(tool => tool === "ffmpeg" || tool === "ffprobe"));
  return {
    inspect: [...fixture, ...["headless.project.inspect"].filter(tool => !available.has(tool))],
    render: [
      ...fixture,
      ...["headless.render", "headless.fcpxml.export"].filter(tool => !available.has(tool)),
      ...missingExecutables.filter(tool => tool === "ps"),
    ],
  };
}
