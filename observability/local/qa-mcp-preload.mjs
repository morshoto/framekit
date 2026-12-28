import { writeFileSync } from "node:fs";

function recordResources() {
  const { userCPUTime, systemCPUTime, maxRSS } = process.resourceUsage();
  writeFileSync(process.env.FRAMEKIT_QA_RESOURCES, JSON.stringify({
    cpuMs: (userCPUTime + systemCPUTime) / 1000, peakRssKiB: maxRSS,
  }), { flag: "wx" });
}

process.once("exit", recordResources);
if (process.env.FRAMEKIT_QA_TRIAL === "1") {
  process.once("SIGTERM", () => {
    process.off("exit", recordResources);
    recordResources();
    // Restore the default signal action unless the server handles termination itself.
    if (process.listenerCount("SIGTERM") === 0) process.kill(process.pid, "SIGTERM");
  });
}
