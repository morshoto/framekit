import { writeFileSync } from "node:fs";

process.once("exit", () => {
  const { userCPUTime, systemCPUTime, maxRSS } = process.resourceUsage();
  writeFileSync(process.env.FRAMEKIT_QA_RESOURCES, JSON.stringify({
    cpuMs: (userCPUTime + systemCPUTime) / 1000, peakRssKiB: maxRSS,
  }), { flag: "wx" });
});
