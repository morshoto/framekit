import { executionAuthority } from "../../../adapters/final-cut/typescript/src/execution-authority.js";
import { once } from "node:events";
import { fork } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, readdirSync, writeFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { DeliveryJournal } from "../../../adapters/final-cut/typescript/src/delivery-journal.js";
import { attemptId, binding, fixture, ready, uncertain, xml } from "./single-use-fixture.js";

function store(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "single-use-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  ready(root);
  return root;
}

test("claim survives lost response and duplicate calls", async t => {
  const root = store(t);
  const result = await fixture(root, { open: async () => { throw Error("lost"); } }).execute(binding, attemptId);
  assert.deepEqual(result, { ...uncertain, phase: "possibly-dispatched" });
  assert.deepEqual(await fixture(root).execute(binding, attemptId), result);
});

test("only acknowledged delivery permits same-attempt verification", async t => {
  const root = store(t);
  assert.equal((await fixture(root).execute(binding, attemptId)).phase, "acknowledged");
  assert.equal((await fixture(root).verify(binding, attemptId)).phase, "verified");
  assert.equal((await fixture(root).execute(binding, attemptId)).phase, "verified");
  assert.equal(readFileSync(join(root, "opens"), "utf8"), "1");
});

function opens(root: string) {
  const file = join(root, "opens");
  return existsSync(file) ? readFileSync(file, "utf8").length : 0;
}

function worker(root: string, fault: string, killed = false) {
  const child = fork(new URL("./single-use-worker.ts", import.meta.url), [root, fault], { execArgv: ["--import", "tsx"] });
  const done = once(child, "exit").then(result => assert.deepEqual(result, killed ? [null, "SIGKILL"] : [0, null]));
  return { child, done };
}

for (const [fault, phase, count, killed] of [
  ["no-sequence", "rejected-before-dispatch", 0, false],
  ["before-claim", "preflight", 0, true],
  ["before-link", "preflight", 0, true],
  ["sync-failure", "dispatch-claimed", 0, false],
  ["after-link", "dispatch-claimed", 0, true],
  ["before-open", "dispatch-claimed", 0, true],
  ["after-open", "dispatch-claimed", 1, true],
  ["lost", "possibly-dispatched", 1, false],
  ["success", "acknowledged", 1, false],
] as const) {
  test(`subprocess ${fault}: ${count} opens including restart`, async t => {
    const root = store(t);
    await worker(root, fault, killed).done;
    const status = fixture(root).status(binding, attemptId);
    assert.equal(status.phase, phase);
    if (phase === "dispatch-claimed") assert.deepEqual(status, uncertain);
    assert.equal(opens(root), count);
    await worker(root, "resume").done;
    assert.deepEqual(fixture(root).status(binding, attemptId), status);
    if (phase !== "acknowledged") assert.deepEqual(await fixture(root).verify(binding, attemptId), status);
    assert.equal(opens(root), count);
  });
}

test("stale process and racing senders cannot replace a spent job", async t => {
  const root = store(t);
  const stale = worker(root, "stale");
  t.after(() => { stale.child.kill(); });
  await once(stale.child, "message");
  const runs = Array.from({ length: 6 }, () => worker(root, "success").done);
  const inspection = setInterval(() => {
    assert.ok(["approved", "preflight", "dispatch-claimed", "acknowledged"].includes(fixture(root).status(binding, attemptId).phase));
  }, 5);
  try { await Promise.all(runs); } finally { clearInterval(inspection); }
  stale.child.send("resume");
  await stale.done;
  assert.equal(opens(root), 1);
  assert.equal(fixture(root).status(binding, attemptId).phase, "acknowledged");
  assert.throws(() => fixture(root).prepare({ ...binding, operationId: "new" }, "new"), /BINDING_CHANGED/);
});

test("restart and racing verification perform observation only", async t => {
  const root = store(t);
  await fixture(root).execute(binding, attemptId);
  await worker(root, "verification", true).done;
  assert.equal(fixture(root).status(binding, attemptId).phase, "verification-pending");
  const wrong = fixture(root, { observe: async () => ({ binding, attemptId: "wrong", independentlyVerified: true }) });
  assert.equal((await wrong.verify(binding, attemptId)).phase, "verification-pending");
  await Promise.all([worker(root, "verify").done, worker(root, "verify").done]);
  assert.equal((await fixture(root).verify(binding, attemptId)).phase, "verified");
  assert.equal(opens(root), 1);
});

test("corrupt claim or missing predecessor cannot be repaired by dispatch", async t => {
  for (const suffix of [".4", ".3"]) {
    const root = store(t);
    await fixture(root).execute(binding, attemptId);
    const path = join(root, readdirSync(root).find(name => name.endsWith(suffix))!);
    if (suffix === ".4") writeFileSync(path, "truncated");
    else rmSync(path);
    await assert.rejects(fixture(root).execute(binding, attemptId), /STORE_INVALID/);
    assert.throws(() => fixture(root).prepare(binding, attemptId), /STORE_INVALID/);
    assert.equal(opens(root), 1);
  }
});

test("every binding field and attempt ID is required on replay", async t => {
  const root = store(t);
  for (const [key, value] of Object.entries(binding)) {
    const changed = typeof value === "number" ? value + 1 : Array.isArray(value) ? ["d".repeat(64)]
      : value.length === 64 ? "d".repeat(64) : value + "-changed";
    await assert.rejects(fixture(root).execute({ ...binding, [key]: changed }, attemptId), /DELIVERY_/);
  }
  await assert.rejects(fixture(root).execute(binding, "different"), /BINDING_CHANGED/);
  assert.equal(opens(root), 0);
});

test("preflight rejects changed inputs and lost control with zero opens", async t => {
  for (const change of [{ destinationUrl: "file:///elsewhere" }, { parentIdentity: "swap" },
    { xmlDigest: "d".repeat(64) }, { enforcementEpoch: "stale" }, { generation: 2 }, { mediaDigests: ["e".repeat(64)] },
    "bytes", "isolation", "control", "expired"]) {
    const root = store(t);
    const delivery = fixture(root, {
      preflight: async () => change === "bytes" ? xml + " " : xml,
      validate: () => ({
        binding: typeof change === "string" ? binding : { ...binding, ...change },
        eligible: change !== "isolation", controlledThroughCreation: change !== "control",
      }),
    });
    const clock = change === "expired" ? t.mock.method(Date, "now", () => binding.expiresAt) : undefined;
    const result = await delivery.execute(binding, attemptId);
    clock?.mock.restore();
    assert.equal(result.phase, "rejected-before-dispatch");
    assert.equal(result.dispatchCertainty, "not-sent");
    assert.equal(opens(root), 0);
  }
});

test("eligibility lost during persistence prevents open without releasing claim", async t => {
  const root = store(t);
  let checks = 0;
  const delivery = fixture(root, { validate: () => ({ binding, eligible: ++checks === 1, controlledThroughCreation: true }) });
  assert.equal((await delivery.execute(binding, attemptId)).dispatchCertainty, "unknown");
  await fixture(root).execute(binding, attemptId);
  assert.equal(opens(root), 0);
});

test("readback requires current authority before observation and through completion", async t => {
  const root = store(t);
  await fixture(root).execute(binding, attemptId);
  let observations = 0;
  for (const reason of ["epoch", "lost", "expired", "throw"]) {
    const blocked = fixture(root, {
      readbackAuthority: () => {
        if (reason === "throw") throw Error("missing evidence");
        return { eligible: reason !== "lost", binding: reason === "epoch" ? { ...binding, enforcementEpoch: "old" } : binding };
      },
      observe: async () => { observations++; throw Error("unauthorized"); },
    });
    const clock = reason === "expired" ? t.mock.method(Date, "now", () => binding.expiresAt) : undefined;
    assert.equal((await blocked.verify(binding, attemptId)).nextAction, "inspect");
    clock?.mock.restore();
  }
  assert.equal(observations, 0);
  let eligible = true;
  let observedScope: readonly string[] | undefined;
  const lost = fixture(root, {
    readbackAuthority: () => ({ binding, eligible }),
    observe: async scope => {
      observedScope = scope;
      eligible = false;
      return { binding, attemptId, independentlyVerified: true };
    },
  });
  assert.equal((await lost.verify(binding, attemptId)).phase, "verification-pending");
  assert.deepEqual(observedScope, binding.readbackScope);
  assert.equal(eligible, false);
  const interrupted = fixture(root, { observe: async () => { throw Error("interrupted"); } });
  assert.equal((await interrupted.verify(binding, attemptId)).phase, "verification-pending");
  assert.equal(opens(root), 1);
});

test("empty readback approval never permits verification", async t => {
  const root = store(t);
  const b = { ...binding, jobId: "empty", operationId: "empty-scope", readbackScope: [] };
  const delivery = fixture(root, {
    validate: () => ({ binding: b, eligible: true, controlledThroughCreation: true }),
    readbackAuthority: () => ({ binding: b, eligible: true }),
  });
  delivery.prepare(b, attemptId);
  delivery.approve(b, attemptId);
  assert.equal((await delivery.execute(b, attemptId)).nextAction, "inspect");
  assert.equal((await delivery.verify(b, attemptId)).phase, "acknowledged");
});

test("missing claim after publication fails closed before open", async t => {
  const root = store(t);
  await worker(root, "missing-claim").done;
  assert.equal(opens(root), 0);
});

test("stale rejection cannot overwrite a possibly dispatched generation", t => {
  const root = store(t);
  const journal = new DeliveryJournal(root, "stale-job", "synthetic");
  for (const phase of ["prepared", "approved", "preflight"] as const) assert.ok(journal.append(journal.read(), phase));
  const stale = journal.read();
  assert.ok(journal.append(stale, "dispatch-claimed"));
  assert.ok(journal.append(journal.read(), "possibly-dispatched"));
  assert.equal(journal.append(stale, "rejected-before-dispatch"), false);
  assert.equal(journal.read().phase, "possibly-dispatched");
  assert.throws(() => journal.append(journal.read(), "approved"), /TRANSITION_INVALID/);
});

test("a paused sender retains ownership across duplicate requests", async t => {
  const root = store(t);
  let release!: (text: string) => void;
  const paused = fixture(root, { preflight: () => new Promise(resolve => { release = resolve; }) });
  const first = paused.execute(binding, attemptId);
  const duplicates = await Promise.all(Array.from({ length: 10 }, () => fixture(root).execute(binding, attemptId)));
  assert.ok(duplicates.every(result => result.phase === "preflight" && result.nextAction === "inspect"));
  assert.equal(opens(root), 0);
  release(xml);
  assert.equal((await first).phase, "acknowledged");
  assert.equal(opens(root), 1);
});

test("editor and manifest drift veto sending and readback independently", async t => {
  for (const change of [{ editorBuild: "editor-2" }, { manifestDigest: "e".repeat(64) }]) {
    const root = store(t);
    const current = { ...binding, ...change };
    const overrides = {
      validate: () => ({ binding: current, eligible: true, controlledThroughCreation: true }),
      readbackAuthority: () => ({ binding: current, eligible: true }),
    };
    assert.equal((await fixture(root, overrides).execute(binding, attemptId)).phase, "rejected-before-dispatch");
    assert.equal(opens(root), 0);
    const sent = store(t);
    await fixture(sent).execute(binding, attemptId);
    assert.equal((await fixture(sent, overrides).verify(binding, attemptId)).phase, "acknowledged");
    const changed = fixture(sent, { observe: async () => ({ binding: current, attemptId, independentlyVerified: true }) });
    assert.equal((await changed.verify(binding, attemptId)).phase, "verification-pending");
    assert.equal(opens(sent), 1);
  }
});

function alias(root: string, changes: Partial<typeof binding> = {}) {
  const b = { ...binding, jobId: "replacement", ...changes };
  const sender = fixture(root, {
    validate: () => ({ binding: b, eligible: true, controlledThroughCreation: true }),
  });
  sender.prepare(b, "replacement-attempt");
  sender.approve(b, "replacement-attempt");
  return sender.execute(b, "replacement-attempt");
}

test("lost acknowledgment cannot be bypassed with a replacement job", async t => {
  const root = store(t);
  await fixture(root, { open: async () => {
    writeFileSync(join(root, "opens"), "1");
    throw Error("lost");
  } }).execute(binding, attemptId);
  await alias(root);
  assert.equal(opens(root), 1);
});

test("operation is immutable across aliases, epochs and approved revisions", async t => {
  for (const changes of [{ generation: 2 }, { enforcementEpoch: "epoch-2" }, { manifestDigest: "0".repeat(64) },
    { mediaDigests: ["0".repeat(64)] }, { parentIdentity: "other" }, { destinationUrl: "file:///another.fcpbundle" }]) {
    const root = store(t);
    assert.throws(() => alias(root, changes), /INTENT_CONFLICT/);
    assert.equal(opens(root), 0);
  }
});

test("new consent needs a distinct new-library target, never a global content lock", async t => {
  for (const destinationUrl of ["file:///synthetic/NEW.fcpbundle", "file:///renamed/new.fcpbundle",
    "file:///synthetic/new.fcpbundle", "file:///synthetic/other.fcpbundle"]) {
    const root = store(t);
    await fixture(root).execute(binding, attemptId);
    const independent = destinationUrl.includes("other");
    await alias(root, { operationId: "explicit-copy", destinationUrl, manifestDigest: "1".repeat(64),
      ...(destinationUrl === binding.destinationUrl && { parentIdentity: "replaced" }) });
    assert.equal(opens(root), independent ? 2 : 1);
  }
});

for (const fault of ["interrupt-destination", "interrupt-owner", "after-link", "after-open"]) {
  test("no alias takes over after " + fault, async t => {
    const root = store(t);
    await worker(root, fault, true).done;
    assert.equal((await alias(root)).phase, "rejected-before-dispatch");
    assert.equal(opens(root), fault === "after-open" ? 1 : 0);
  });
}

test("unindexed legacy dispatch remains inspectable and blocks new claims", async t => {
  const root = store(t);
  await fixture(root).execute(binding, attemptId);
  for (const name of readdirSync(root)) if (/^(owner|destination)-/.test(name)) rmSync(join(root, name));
  assert.equal(fixture(root).status(binding, attemptId).phase, "acknowledged");
  await assert.rejects(alias(root), /ENOENT|INDEX_INVALID/);
  assert.equal(opens(root), 1);
});

test("100 seeded independent-process races conserve dispatch evidence", async t => {
  const seed = 1267035;
  let state = seed;
  const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  const children = [0, 1].map(slot => fork(new URL("./single-use-worker.ts", import.meta.url),
    ["unused", "race", String(slot)], { execArgv: ["--import", "tsx"] }));
  t.after(() => { for (const child of children) if (child.connected) child.disconnect(); });
  const parent = mkdtempSync(join(tmpdir(), "races-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  let acknowledged = 0;
  for (let round = 0; round < 100; round++) {
    const dir = mkdtempSync(join(parent, "round-"));
    const lost = (random() >>> 30) === 0;
    const delays = children.map(() => random() >>> 28);
    const context = JSON.stringify({ seed, round, delays, lost });
    const phases = await Promise.all(children.map(async (child, slot) => {
      const controller = new AbortController();
      const options = { signal: controller.signal };
      const done = Promise.race([once(child, "message", options), once(child, "exit", options).then(() => { throw Error(context); })]);
      child.send({ dir, delay: delays[slot], lost });
      try { return (await done)[0]; } finally { controller.abort(); }
    }));
    assert.deepEqual(phases.sort(), [lost ? "possibly-dispatched" : "verified", "rejected-before-dispatch"].sort(), context);
    const records = readdirSync(dir).filter(name => /\.\d$/.test(name)).map(name => JSON.parse(readFileSync(join(dir, name), "utf8")).phase);
    const count = (phase: string) => records.filter(p => p === phase).length;
    const observations = join(dir, "observations");
    assert.deepEqual([count("dispatch-claimed"), opens(dir), count("acknowledged"),
      existsSync(observations) ? readFileSync(observations).length : 0], [1, 1, +!lost, +!lost], context);
    acknowledged += +!lost;
  }
  t.diagnostic(JSON.stringify({ seed, claims: 100, opens: 100, acknowledged, verifications: acknowledged }));
});

test("lost or substituted intent cannot rebind a spent operation", async t => {
  for (const missing of [true, false]) {
    const root = store(t);
    await fixture(root).execute(binding, attemptId);
    const path = join(root, readdirSync(root).find(name => name.startsWith("intent-"))!);
    if (missing) rmSync(path);
    else writeFileSync(path, "substituted");
    assert.throws(() => alias(root, { destinationUrl: "file:///other.fcpbundle", manifestDigest: "1".repeat(64) }));
    assert.equal(opens(root), 1);
  }
});

for (const record of ["owner", "intent", "destination"]) {
  test("missing " + record + " at claim barrier prevents open", async t => {
    const root = store(t);
    await worker(root, "remove-" + record).done;
    assert.equal(fixture(root).status(binding, attemptId).phase, "possibly-dispatched");
    assert.equal(opens(root), 0);
  });
}

function authorityFixture(t: TestContext, write: () => Promise<"acknowledged"> = async () => "acknowledged") {
  const stores = [store(t), store(t)] as const;
  const receiver = executionAuthority(stores, write);
  const approved = { ...binding, enforcementEpoch: receiver.epoch };
  receiver.provision(approved, attemptId);
  return { stores, receiver, approved };
}

function restoreDecision(root: string) {
  rmSync(join(root, readdirSync(root).find(name => name.startsWith("decision-"))!));
}

for (const restored of [0, 1]) {
  test(`restoring sender and witness ${restored} cannot replay an open`, async t => {
    let effects = 0;
    const { stores, receiver, approved } = authorityFixture(t, async () => { effects++; return "acknowledged"; });
    function execute() {
      const dir = mkdtempSync(join(tmpdir(), "restored-sender-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const sender = fixture(dir, {
        validate: () => ({ binding: approved, eligible: true, controlledThroughCreation: true }),
        open: receiver.open,
      });
      sender.prepare(approved, attemptId);
      sender.approve(approved, attemptId);
      return sender.execute(approved, attemptId);
    }
    assert.equal((await execute()).phase, "acknowledged");
    restoreDecision(stores[restored]);
    const replay = await execute();
    assert.equal(effects, 1);
    assert.equal(replay.phase, "possibly-dispatched");
    assert.equal(replay.nextAction, "inspect");
  });
}

test("revocation fences an accepted delegate even after both witnesses roll back", async t => {
  let effects = 0;
  const { stores, receiver, approved } = authorityFixture(t, async () => { effects++; return "acknowledged"; });
  const queued = () => receiver.open(xml, approved, attemptId);
  assert.equal(receiver.revoke(approved, attemptId), "revoked");
  stores.forEach(restoreDecision);
  assert.equal(await queued(), "unknown");
  assert.equal(effects, 0);
});

test("a failed write cannot be revoked as unspent or retried", async t => {
  let calls = 0;
  const { receiver, approved } = authorityFixture(t, async () => { calls++; throw Error("lost"); });
  await assert.rejects(receiver.open(xml, approved, attemptId), /lost/);
  assert.equal(receiver.revoke(approved, attemptId), "unknown");
  assert.equal(await receiver.open(xml, approved, attemptId), "unknown");
  assert.equal(calls, 1);
});

test("foreign revocation, stale attempts and substituted bytes cannot consume approval", async t => {
  const { receiver, approved } = authorityFixture(t);
  assert.equal(receiver.revoke({ ...approved, project: "other" }, attemptId), "unknown");
  assert.equal(await receiver.open(xml, approved, "stale"), "unknown");
  assert.equal(await receiver.open(xml + " ", approved, attemptId), "unknown");
  assert.equal(await receiver.open(xml, approved, attemptId), "acknowledged");
});

test("restoring every file cannot resurrect a spent grant in this or a fresh process epoch", async t => {
  const stores = [store(t), store(t)] as const;
  let effects = 0;
  const write = async () => { effects++; return "acknowledged" as const; };
  const receiver = executionAuthority(stores, write);
  const approved = { ...binding, enforcementEpoch: receiver.epoch };
  receiver.provision(approved, attemptId);
  assert.equal(await receiver.open(xml, approved, attemptId), "acknowledged");
  stores.forEach(restoreDecision);
  assert.equal(await receiver.open(xml, approved, attemptId), "unknown");
  assert.throws(() => receiver.provision(approved, attemptId));
  const restarted = executionAuthority(stores, write);
  assert.notEqual(restarted.epoch, receiver.epoch);
  assert.throws(() => restarted.provision(approved, attemptId));
  assert.equal(await restarted.open(xml, approved, attemptId), "unknown");
  assert.equal(effects, 1);
});

test("a conflicting second decision strands the first spend without a write", async t => {
  let effects = 0;
  const { stores, receiver, approved } = authorityFixture(t, async () => { effects++; return "acknowledged"; });
  const slot = readdirSync(stores[1]).find(name => name.startsWith("grant-"))!.replace("grant-", "decision-");
  writeFileSync(join(stores[1], slot), "conflicting");
  assert.equal(await receiver.open(xml, approved, attemptId), "unknown");
  assert.ok(existsSync(join(stores[0], slot)));
  stores.forEach(restoreDecision);
  assert.equal(await receiver.open(xml, approved, attemptId), "unknown");
  assert.equal(effects, 0);
});

test("a pending write excludes concurrent opens and prevents positive revocation", async t => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  let calls = 0;
  const { receiver, approved } = authorityFixture(t, async () => { calls++; await pending; return "acknowledged"; });
  const first = receiver.open(xml, approved, attemptId);
  assert.equal(receiver.revoke(approved, attemptId), "unknown");
  assert.equal(await receiver.open(xml, approved, attemptId), "unknown");
  finish();
  assert.equal(await first, "acknowledged");
  assert.equal(calls, 1);
});
