// Applies to the QA child only. The workload may dial its disposable numeric-loopback relay.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { Socket } from "node:net";

const relayPort = Number(process.env.FRAMEKIT_QA_RELAY_PORT);
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  assert.ok(options?.host === "127.0.0.1" && Number(options.port) === relayPort && !options.path,
    "QA blocked a connection outside its disposable telemetry relay");
  return Reflect.apply(connect, this, args);
};

process.once("exit", () => {
  const { userCPUTime, systemCPUTime, maxRSS } = process.resourceUsage();
  writeFileSync(process.env.FRAMEKIT_QA_RESOURCES, JSON.stringify({
    cpuMs: (userCPUTime + systemCPUTime) / 1000, peakRssKiB: maxRSS,
  }), { flag: "wx" });
});
