import assert from "node:assert/strict";
import test from "node:test";
import { AgentVideoRuntime, canonicalSnapshotDigest, type WorkflowOperation } from "@framekit/runtime";
import { InMemoryEditorAdapter } from "@framekit/testkit";

const operations: WorkflowOperation[] = [3, 2, 1].map((start) => ({
  type: "ripple-delete", timelineId: "timeline", range: { start, end: start + 0.25 },
}));
function fixture() {
  const words = [
    { text: "um", start: 0.4, end: 0.7, confidence: 0.98, filler: true },
    { text: "then", start: 0.8, end: 1.1, confidence: 0.99 },
    { text: "uh", start: 1.2, end: 1.4, confidence: 0.97, filler: true },
  ];
  const adapter = new InMemoryEditorAdapter({
    projectId: "project", projectName: "Interview", timelineId: "timeline", timelineName: "Main",
    clips: [{ id: "a", mediaId: "source", name: "Interview", start: 0, duration: 5, track: 0 }],
    media: [{ mediaId: "source", source: "interview.wav", speech: { words }, sourceDigest: "a".repeat(64) }],
  });
  const runtime = new AgentVideoRuntime(adapter, { speechAnalyzer: { analyze: async () => ({ words: structuredClone(words) }) } });
  return { adapter, runtime };
}

for (const length of [1, 2, 3]) {
  test("failed dispatch restores only an owned prefix of " + length + " operations and verifies the whole baseline", async () => {
    const { adapter, runtime } = fixture();
    const before = await runtime.inspectProject();
    const preview = await runtime.previewEdit({ baseRevision: before.revision, operations });
    const apply = adapter.applyTransaction.bind(adapter);
    adapter.applyTransaction = async (requested, revision) => {
      await apply(requested.slice(0, length), revision);
      throw new Error("injected partial failure");
    };
    let reads = 0;
    const read = adapter.readProject.bind(adapter);
    adapter.readProject = async () => { reads++; return read(); };
    await assert.rejects(runtime.executeEdit(preview.previewToken), /TRANSACTION_FAILED.*injected partial failure.*rolled back/);
    assert.ok(reads >= 3, "baseline, partial observation and post-compensation readback");
    assert.equal(canonicalSnapshotDigest(await read()), canonicalSnapshotDigest(before));
    await assert.rejects(runtime.executeEdit(preview.previewToken), /PREVIEW_TOKEN_INVALID/);
  });
}

test("unowned drift after dispatch is never overwritten by compensation", async () => {
  const { adapter, runtime } = fixture();
  const before = await runtime.inspectProject();
  const preview = await runtime.previewEdit({ baseRevision: before.revision, operations });
  adapter.applyTransaction = async (_requested, revision) => {
    await adapter.apply({ type: "rename-clip", clipId: "a", name: "External" }, revision);
    throw new Error("connection lost");
  };
  let restores = 0;
  const restore = adapter.restore.bind(adapter);
  adapter.restore = async (...args) => { restores++; await restore(...args); };
  await assert.rejects(runtime.executeEdit(preview.previewToken), /RECOVERY_REQUIRED/);
  assert.equal(restores, 0);
  assert.equal((await runtime.inspectProject()).timeline.clips[0]!.name, "External");
  await assert.rejects(runtime.edit({ type: "rename-clip", clipId: "a", name: "unsafe" }), /RECOVERY_REQUIRED/);
});

for (const failure of ["unchanged revision", "lost provider", "timeout", "interrupted restore", "wrong restoration", "missing ownership"]) {
  test(failure + " poisons further writes without replaying any operation", async () => {
    const { adapter, runtime } = fixture();
    const before = await runtime.inspectProject();
    const preview = await runtime.previewEdit({ baseRevision: before.revision, operations });
    const other = await runtime.previewEdit({ baseRevision: before.revision, operations });
    const apply = adapter.applyTransaction.bind(adapter);
    const read = adapter.readProject.bind(adapter);
    let dispatches = 0;
    let restores = 0;
    adapter.applyTransaction = async (requested, revision) => {
      dispatches++;
      if (failure === "unchanged revision") {
        await apply(requested, revision);
        adapter.readProject = async () => ({ ...await read(), revision: structuredClone(before.revision) });
        return;
      }
      if (failure === "timeout") throw new Error("timeout");
      await apply(requested.slice(0, 1), failure === "missing ownership" ? structuredClone(revision) : revision);
      if (failure === "lost provider") {
        adapter.readProject = async () => { throw new Error("provider unavailable"); };
        return;
      }
      throw new Error("partial");
    };
    adapter.restore = async () => {
      restores++;
      if (failure === "interrupted restore") throw new Error("restore interrupted");
    };
    await assert.rejects(runtime.executeEdit(preview.previewToken), /RECOVERY_REQUIRED/);
    adapter.readProject = read;
    assert.equal(restores, ["interrupted restore", "wrong restoration"].includes(failure) ? 1 : 0);
    await assert.rejects(runtime.executeEdit(other.previewToken), /RECOVERY_REQUIRED/);
    await assert.rejects(runtime.edit({ type: "rename-clip", clipId: "a", name: "unsafe" }), /RECOVERY_REQUIRED/);
    assert.equal(dispatches, 1);
  });
}

test("failed Undo is never repeated even when its acknowledgement is lost", async () => {
  const { adapter, runtime } = fixture();
  const before = await runtime.inspectProject();
  const plan = await runtime.previewEdit({ baseRevision: before.revision, operations });
  const applied = await runtime.executeEdit(plan.previewToken);
  assert.equal(applied.status, "VERIFIED");
  let attempts = 0;
  adapter.restore = async () => { attempts++; throw new Error("lost response"); };
  await assert.rejects(runtime.undo(applied.id), /RECOVERY_REQUIRED/);
  await assert.rejects(runtime.undo(applied.id), /RECOVERY_REQUIRED/);
  assert.equal(attempts, 1);
});

test("a second writer cannot enter between dispatch and transaction verification", async () => {
  const { adapter, runtime } = fixture();
  const before = await runtime.inspectProject();
  const preview = await runtime.previewEdit({ baseRevision: before.revision, operations });
  const apply = adapter.applyTransaction.bind(adapter);
  adapter.applyTransaction = async (...args) => {
    await apply(...args);
    await assert.rejects(runtime.edit({ type: "rename-clip", clipId: "a", name: "unsafe" }), /WRITE_IN_PROGRESS/);
  };
  const transaction = await runtime.executeEdit(preview.previewToken);
  assert.equal(transaction.status, "VERIFIED");
  assert.deepEqual(transaction.applied, operations);
  assert.equal(canonicalSnapshotDigest(await runtime.undo(transaction.id)), canonicalSnapshotDigest(before));
});

test("legacy filler execution cannot bypass missing composite capability or retry an interrupted rollback", async () => {
  const { adapter, runtime } = fixture();
  const before = await runtime.inspectProject();
  const request = { baseRevision: before.revision, range: { start: 0, end: 5 } };
  const staged = await runtime.previewFillerRemoval(request);
  assert.equal(staged.operations.length, 2);
  const capabilities = adapter.getCapabilities.bind(adapter);
  adapter.getCapabilities = async () => {
    const result = await capabilities();
    return { ...result, editor: { ...result.editor, compositeTransactions: false } };
  };
  await assert.rejects(runtime.previewFillerRemoval(request), /CAPABILITY_UNAVAILABLE/);
  await assert.rejects(runtime.executeFillerRemoval(staged.previewToken), /CAPABILITY_UNAVAILABLE/);
  assert.deepEqual(await runtime.inspectProject(), before);
  adapter.getCapabilities = capabilities;
  const approved = await runtime.previewFillerRemoval(request);
  const apply = adapter.applyTransaction.bind(adapter);
  let dispatches = 0;
  adapter.applyTransaction = async (...args) => { dispatches++; await apply(...args); };
  let restores = 0;
  adapter.restore = async () => { restores++; throw new Error("interrupted Undo"); };
  await assert.rejects(runtime.executeFillerRemoval(approved.previewToken), /RECOVERY_REQUIRED/);
  assert.equal(dispatches, 1);
  assert.equal(restores, 1);
  await assert.rejects(runtime.edit({ type: "rename-clip", clipId: "a", name: "unsafe" }), /RECOVERY_REQUIRED/);
});

test("same-revision source drift invalidates both preview routes before dispatch", async () => {
  const { adapter, runtime } = fixture();
  const before = await runtime.inspectProject();
  const preview = await runtime.previewEdit({ baseRevision: before.revision, operations });
  const filler = await runtime.previewFillerRemoval({ baseRevision: before.revision, range: { start: 0, end: 5 } });
  const read = adapter.readProject.bind(adapter);
  adapter.readProject = async () => {
    const snapshot = await read();
    snapshot.media[0]!.sourceDigest = "b".repeat(64);
    return snapshot;
  };
  let dispatches = 0;
  adapter.applyTransaction = async () => { dispatches++; };
  await assert.rejects(runtime.executeEdit(preview.previewToken), /STALE_CONTEXT/);
  await assert.rejects(runtime.executeFillerRemoval(filler.previewToken), /STALE_CONTEXT/);
  assert.equal(dispatches, 0);
});

test("restoration rejects changed source bytes even when the timeline is identical", async () => {
  const { adapter, runtime } = fixture();
  const before = await runtime.inspectProject();
  const preview = await runtime.previewEdit({ baseRevision: before.revision, operations });
  const transaction = await runtime.executeEdit(preview.previewToken);
  const restore = adapter.restore.bind(adapter);
  adapter.restore = async (snapshot, revision) => {
    snapshot.media[0]!.sourceDigest = "b".repeat(64);
    await restore(snapshot, revision);
  };
  await assert.rejects(runtime.undo(transaction.id), /RECOVERY_REQUIRED.*ROLLBACK_FAILED/);
});

test("a separate writer after successful composite dispatch is never overwritten", async () => {
  const { adapter, runtime } = fixture();
  const before = await runtime.inspectProject();
  const plan = await runtime.previewEdit({ baseRevision: before.revision, operations });
  const apply = adapter.applyTransaction.bind(adapter);
  adapter.applyTransaction = async (...args) => {
    await apply(...args);
    await adapter.apply({ type: "rename-clip", clipId: "a", name: "External" }, (await adapter.readProject()).revision);
  };
  let restores = 0;
  adapter.restore = async () => { restores++; };
  await assert.rejects(runtime.executeEdit(plan.previewToken), /RECOVERY_REQUIRED/);
  assert.equal(restores, 0);
  assert.equal((await adapter.readProject()).timeline.clips[0]!.name, "External");
  await assert.rejects(runtime.edit({ type: "rename-clip", clipId: "a", name: "unsafe" }), /RECOVERY_REQUIRED/);
});

test("a lost single operation acknowledgement blocks further writes and Undo", async () => {
  const { adapter, runtime } = fixture();
  const apply = adapter.apply.bind(adapter);
  adapter.apply = async (...args) => {
    await apply(...args);
    throw new Error("acknowledgement lost");
  };
  await assert.rejects(runtime.edit({ type: "rename-clip", clipId: "a", name: "first" }), /RECOVERY_REQUIRED/);
  adapter.apply = apply;
  await assert.rejects(runtime.edit({ type: "rename-clip", clipId: "a", name: "second" }), /RECOVERY_REQUIRED/);
  await assert.rejects(runtime.undo("unknown"), /RECOVERY_REQUIRED/);
  assert.equal((await adapter.readProject()).timeline.clips[0]!.name, "first");
});

test("a single write cannot claim the original revision after changing the timeline", async () => {
  const { adapter, runtime } = fixture();
  const apply = adapter.apply.bind(adapter);
  const read = adapter.readProject.bind(adapter);
  let restores = 0;
  adapter.restore = async () => { restores++; };
  adapter.apply = async (operation, revision) => {
    await apply(operation, revision);
    adapter.readProject = async () => ({ ...await read(), revision: structuredClone(revision) });
    return revision;
  };
  await assert.rejects(runtime.edit({ type: "rename-clip", clipId: "a", name: "changed" }), /RECOVERY_REQUIRED/);
  assert.equal(restores, 0);
  await assert.rejects(runtime.edit({ type: "rename-clip", clipId: "a", name: "unsafe" }), /RECOVERY_REQUIRED/);
});

test("a composite success without a receipt never authorizes compensation after readback", async () => {
  const { adapter, runtime } = fixture();
  const before = await runtime.inspectProject();
  const plan = await runtime.previewEdit({ baseRevision: before.revision, operations });
  adapter.takeTransactionRevision = () => undefined;
  let restores = 0;
  adapter.restore = async () => { restores++; };
  await assert.rejects(runtime.executeEdit(plan.previewToken), /RECOVERY_REQUIRED/);
  assert.equal(restores, 0);
  await assert.rejects(runtime.edit({ type: "rename-clip", clipId: "a", name: "unsafe" }), /RECOVERY_REQUIRED/);
});

test("a missing receipt plus a failed single readback must not attempt blind restoration", async () => {
  const { adapter, runtime } = fixture();
  let restores = 0;
  adapter.restore = async () => { restores++; };
  adapter.apply = async () => {
    adapter.readProject = async () => { throw new Error("offline"); };
    return undefined as never;
  };
  await assert.rejects(runtime.edit({ type: "rename-clip", clipId: "a", name: "maybe" }), /RECOVERY_REQUIRED/);
  assert.equal(restores, 0);
});
