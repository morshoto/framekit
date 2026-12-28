import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { mock } from "node:test";
import { attemptId, binding, fixture, xml } from "./single-use-fixture.js";

const [, , root, fault] = process.argv;
function stop(): never {
  process.kill(process.pid, "SIGKILL");
  throw Error("expected process termination");
}
if (fault === "race") {
  const slot = Number(process.argv[4]);
  process.on("message", async ({ dir, delay, lost }) => {
    const b = { ...binding, jobId: "job-" + slot };
    const sender = fixture(dir, {
      validate: () => ({ binding: b, eligible: true, controlledThroughCreation: true }),
      preflight: async () => { await new Promise(resolve => setTimeout(resolve, delay)); return xml; },
      open: async () => {
        fs.appendFileSync(join(dir, "opens"), "1");
        if (lost) throw Error("lost");
        return "acknowledged";
      },
      readbackAuthority: () => ({ binding: b, eligible: true }),
      observe: async () => {
        fs.appendFileSync(join(dir, "observations"), "1");
        return { binding: b, attemptId, independentlyVerified: true };
      },
    });
    sender.prepare(b, attemptId);
    sender.approve(b, attemptId);
    await sender.execute(b, attemptId);
    process.send!((await sender.verify(b, attemptId)).phase);
  });
} else await run();

async function run() {
  if (fault.startsWith("interrupt-")) {
    const link = fs.linkSync;
    mock.method(fs, "linkSync", (from: string, to: string) => {
      link(from, to);
      if (to.includes("/" + fault.slice(10) + "-")) stop();
    });
    syncBuiltinESMExports();
  }
  if (fault.startsWith("remove-") || fault === "missing-claim" || fault === "before-link" || fault === "after-link") {
    const link = fs.linkSync;
    mock.method(fs, "linkSync", (from: string, to: string) => {
      if (to.endsWith(".4") && fault === "before-link") stop();
      link(from, to);
      if (to.endsWith(".4") && fault.startsWith("remove-")) {
        fs.unlinkSync(join(root, fs.readdirSync(root).find(name => name.startsWith(fault.slice(7) + "-"))!));
      }
      if (to.endsWith(".4") && fault === "missing-claim") fs.unlinkSync(to);
      if (to.endsWith(".4") && fault === "after-link") stop();
    });
    syncBuiltinESMExports();
  }
  if (fault === "sync-failure") {
    const sync = fs.fsyncSync;
    mock.method(fs, "fsyncSync", (fd: number) => {
      if (fs.fstatSync(fd).isDirectory() && fs.readdirSync(root).some(name => name.endsWith(".4"))) {
        throw Error("injected directory sync failure");
      }
      sync(fd);
    });
    syncBuiltinESMExports();
  }
  const delivery = fixture(root, {
    preflight: async () => {
      if (fault === "no-sequence") throw Error("FINAL_CUT_PUBLISH_STATE_UNAVAILABLE");
      if (fault === "before-claim") stop();
      return xml;
    },
    open: async text => {
      if (fault === "before-open") stop();
      if (text !== xml) throw Error("modified bytes");
      fs.appendFileSync(join(root, "opens"), "1");
      if (fault === "after-open") stop();
      if (fault === "lost") throw Error("lost reply");
      return "acknowledged";
    },
    observe: async () => {
      if (fault === "verification") stop();
      return { binding, attemptId, independentlyVerified: true };
    },
  });
  if (fault === "stale") {
    delivery.status(binding, attemptId);
    process.send!("loaded");
    await new Promise(resolve => process.once("message", resolve));
    delivery.prepare(binding, attemptId);
    delivery.approve(binding, attemptId);
  }
  if (fault === "verification" || fault === "verify") await delivery.verify(binding, attemptId);
  else if (fault === "missing-claim" || fault === "sync-failure") {
    const { default: assert } = await import("node:assert/strict");
    await assert.rejects(delivery.execute(binding, attemptId), fault === "missing-claim" ? /CLAIM_UNAVAILABLE/ : /injected directory sync failure/);
  } else await delivery.execute(binding, attemptId);
}
