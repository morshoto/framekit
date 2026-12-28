# ADR 0676: Native recovery proof and legacy exclusion

Original status: **B — deferred for the current production integration**, 2026-11-04.
Related: [#676](https://github.com/morshoto/framekit/issues/676), [#670](https://github.com/morshoto/framekit/issues/670), [#673](https://github.com/morshoto/framekit/pull/673).

## Staged decision — 2026-12-19

Proposed for independent review and maintainer acceptance under #676. This
amends the original decision below. It grants no operational authority.

| Route | L1 Safe Failure | L2 Assisted Recovery | L3 Autonomous Recovery |
| --- | --- | --- | --- |
| Guarded publish and materialization | GO for sender containment in one cooperating state domain, subject to #670 validation | NO-GO for release or continuation, including after matching readback | NO-GO |
| Other native operations, including UI changes | Retain uncertain reservations. Entry checks alone cannot guarantee mutual exclusion. NO-GO for a claim of global safety | NO-GO | NO-GO |
| Manual FCPXML | GO for offline preparation. Headed A/B/C BLOCKED under #1045 | Manual import cannot reconcile an earlier dispatch. NO-GO | NO-GO |
| Independent headless projects, renders and artifact checks | GO on independent inputs and outputs, with ordinary revision and integrity checks | Framekit revision restoration stays local | No native authority |

### L1 sender contract and operator procedure

1. Before acquisition, reject invalid or stale intent locally. Only positively
   inert preflight failures permit a corrected new request. Exclusive creation
   reserves the shared checkpoint. Only its owner may release an unchanged
   reservation before any possible dispatch. Interrupted acquisition, an
   abandoned reservation or ambiguous ownership blocks conflicting work.
2. Persist intent and mark possible dispatch before provider entry on guarded
   routes. A marker write failure stops entry and retains uncertainty. Timeout,
   lost response, crash, concurrent client, partial record or identity conflict
   cannot justify retry, automatic Undo, takeover or release. Restart reads
   existing evidence. A sender return, successful observation or settled job
   does not rule out later receiver effects. Retention may be indefinite.
3. On `FINAL_CUT_CANONICAL_RECOVERY_REQUIRED`, stop. Treat the outcome as
   uncertain and never retry a possibly dispatched operation. Use `editor.native.recovery.inspect` and
   `editor.native.recovery.evidence.inspect` with empty arguments against
   the configured state. Preserve the reservation ID and redacted diagnostics.
   `recovery-required` blocks conflicting work. An inspection error or
   `unknown` also blocks it. `clear` describes only that instant and path.
   Sender status cannot upgrade `nativeQuiescence: unproven` or
   `recoveryEligibility: unavailable`. Escalate to #703 with the evidence.
   Do not switch directory, client, library or target to continue native work.
   Do not use headed preview as a local diagnostic.

A blocked materialization job can report `retryable: true` and
`providerRequested: false` when reservation acquisition fails. This describes
the losing job only. It says nothing about the blocking operation. Consider
a fresh authorized attempt only after confirming an acquisition race, no
tracker or provider entry for the losing job, independently established safe
completion of the winner, and fresh inspection showing no remaining blocker.
The flags alone cannot prove these conditions. A failed marker write, partial
acquisition or any uncertainty about dispatch remains blocked.

The guard controls cooperating Framekit callers and local files. It assumes
trusted storage and exclusive participation. It cannot constrain another
writer, a restored queue, Final Cut, or work already delegated to another
process. Loss or replacement of storage invalidates that assumption. Stop
the affected route if the boundary is uncertain. Manual work needs separate
session proof covering receiver, queues, storage and writers, plus explicit
candidate, operation and target approvals. Native distribution stays NO-GO.

### Promotion and stopping rules

- **#670** owns deterministic faults and installed-package MCP evidence for
  L1. #695 recorded the interface review, #696 added inspection, #697 tested
  synthetic sender lifetimes and #702 retained uncertain intent. #590 owns
  offline evidence identity and a separately blocked headed pilot.
- **#703** may start L2 only after #676 review approves the receiver contract
  below or a fence enforced at every effect, including restored work. Require
  independent canonical verification, legacy exclusion, validated migration,
  operator review and separate consent. Recheck under exclusion, then record
  proof before idempotent release. Interruptions return to retained uncertainty.
  Require crash, duplicate, stale target and concurrent writer controls plus
  separately authorized headed validation per route before enablement.
- **Historical v2 is independently NO-GO.** A quiet receiver and queued work
  can leave identical sender bytes. A future epoch cannot certify that past
  operation. Retain it under #703 unless independent evidence covers that
  exact execution, outstanding delegates and all integrity checks.
- **#902** parks L3 until L2 holds and automation proves monotonic decisions
  across restart, concurrency, stale generations, corruption and interrupted
  verification without redispatch or expanded authority. Reopen only on a new
  documented receiver guarantee or enforceable effect boundary. First test
  one delayed, already accepted old-generation action across restart in an
  isolated model. Stop on any unchecked participant or late effect. A passing
  model alone cannot authorize production.
- **#899** owns roadmap decisions. #1045 requires actual preservation,
  delivery and round-trip proof per claim. Neither an ADR nor L1 closes that
  gate or the separate direct-editing gates.

The [#902 counterexamples](https://github.com/morshoto/framekit/issues/902#issuecomment-7238081257)
and [v2 analysis](https://github.com/morshoto/framekit/issues/902#issuecomment-7238751275)
support this conservative decision. A local journal can serialize its own
claims. It cannot recall preaccepted work. Draft #907 at `3aa33548` also
needs a malformed generation control before relying on its positive results.
The #901 surface comparison and #904 prior art provide no authenticated
execution fence. These are historical and synthetic findings, with no new
headed observations.

## Original decision — 2026-11-04

## Decision and scope

Do not enable production reservation recovery or reclaim an interrupted transaction lock. The inspected Final Cut Pro 10.7.1 interfaces do not establish an operation-specific, durable terminal receipt with a no-delayed-execution guarantee; the verifier proposed in unmerged #673 accepts injected evidence but has no authenticated production source. The verifier is not part of this decision change. This is a finding about the interfaces reviewed, not a proof that no other supported interface exists. A future receiver must own or enforce execution, maintain a durable operation journal, and provide the contract below. A separately trusted, target-bound canonical reader and a migration excluding every legacy writer and dispatch participant are also prerequisites. No native dispatch was performed for this decision.

## Receiver feasibility

The six columns ask whether the documented interface supplies (1) a receiver-recognized operation ID, (2) receiver start, (3) operation-specific terminal completion, (4) exclusion of late execution after timeout, (5) durable evidence across restart, and (6) independent target-bound canonical readback. **Unverified** means the reviewed documentation does not establish the guarantee; **no** refers only to the described interface, not all possible APIs.

| Interface | ID | Start | Terminal | No late execution | Restart | Canonical readback |
| --- | --- | --- | --- | --- | --- | --- |
| [Open Document / FCPXML](https://developer.apple.com/documentation/professional-video-applications/sending-data-programmatically-to-final-cut-pro) | Unverified | Unverified | Unverified | Unverified | Unverified | Separate export; correlation unverified |
| [Workflow Extension timeline observer](https://developer.apple.com/documentation/professional-video-applications/interacting-with-the-final-cut-pro-timeline) | No import ID described | No import start described | Timeline changes, not import terminal | Unverified | Unverified | Active timeline metadata; complete canonical snapshot unverified |
| AppleScript/JXA Open Document | Unverified | Unverified | Reply is not established as a receipt | Unverified | Unverified | Separate target-bound export unverified |
| Accessibility/UI observation | No import ID established | UI state only | Unverified | Unverified | Unverified | UI observation is not canonical readback |
| [Drag and drop](https://developer.apple.com/documentation/professional-video-applications/supporting-drag-and-drop-for-data-sent-to-final-cut-pro) | No operation protocol described | Data provision only | Unverified | Unverified | Unverified | Separate export; correlation unverified |
| [Share/export](https://developer.apple.com/library/archive/documentation/FinalCutProX/Conceptual/FinalCutProXWorkflowsGuide/Exporting/Exporting.html) | No correlation to earlier import established | Export only | Export only | Import quiescence unverified | Import evidence unverified | Separate observation; target, completeness and correlation unverified |
| Current Framekit Swift bridge | Local request only | Open attempt only | Returns dispatched, not imported | Unverified | No receiver journal | Canonical capability unavailable |

The installed 10.7.1 scripting dictionary and extension symbols were inspected read-only in #673. Neither absence in that inspection nor an Apple event reply proves quiescence. No non-destructive local probe can establish the required no-replay guarantee without a documented receiver contract or executing a receiver operation; dispatch is outside the approved scope. Additional official receiver documentation or a supported receiver with a durable journal would allow a meaningful test; an approved disposable headed run would then validate the integrated implementation, not substitute for the contract.

## Proposed receiver contract (not implemented)

A receiver must authenticate its stable installation/instance identity and expose a versioned, authenticated durable journal. An operation is identified by a unique reservation ID, dispatch ID and job ID; the receiver must atomically bind those IDs to route, immutable artifact digest, canonical target identity, receiver identity and protocol version before accepting execution. Reusing an ID with any changed binding must be rejected. An authenticated query after sender and receiver restarts must return the same immutable record or an explicit unknown result, never fabricate completion.

A terminal receipt must contain: schema and journal epoch; unique receipt ID; receiver identity and authentication proof/key ID; reservation, dispatch and job IDs; route; artifact digest; exact target identity; terminal outcome; and durable terminal sequence/version. It must certify that this exact operation is terminal and that the receiver and every delegated executor cannot subsequently start, resume, or replay it. The journal must persist the terminal decision before returning it, survive the documented crash/restart model, and reject replay independently of the sender. Authentication, journal durability, delegation and no-replay are properties to establish from the implementation and its platform guarantees, not values asserted by an untrusted boolean.

Suggested state transitions: `intent -> accepted -> running -> terminal(completed|failed|cancelled)`; a receiver may durably reject an intent before execution. Timeout or sender crash changes only the sender's knowledge to **unknown**, never the receiver state. Repeated identical requests query the same operation; they must not cause a second execution. A terminal state is monotonic across restart and cannot transition back to runnable. Missing, unauthenticated, inconsistent, rolled-back, or nonterminal evidence leaves the reservation intact. Recovery rechecks the same terminal receipt after independent readback under an effective exclusion mechanism; it records matching proof before idempotent release. A failed or cancelled receipt alone does not establish restoration.

The current #673 `ReceiverObservation` carries only part of this proposed receipt and trusts the injected source to provide its guarantees. Its string identity and mock assertions do not authenticate a receiver or establish durable replay prevention. Implementing this contract requires a new adapter and validation; the proposed fields are not a claim about the present wire format.

## Canonical trust boundary

The canonical reader must independently identify the exact library, project and sequence (and event for materialization), produce a complete, versioned canonical observation after terminal quiescence, and verify the intended outcome or a pre-recorded restoration digest. It must independently verify source media integrity and unrelated-project integrity against appropriately captured, target-bound baselines. The reader must not infer these results from the sender, receipt, UI state, requested target, or a single uncorrelated snapshot. Changes between observation and release must be excluded or detected through a verified revision/snapshot protocol. Both routes, completed and restored outcomes, corrupted or missing baselines, target mismatches and concurrent changes need tests. What API can supply this observation and its isolation guarantees remains unverified.

## Coordination and migration

| Candidate | Finding |
| --- | --- |
| Single writer coordinator | Can serialize participants only if all writers and dispatchers are forced through it; legacy exclusion and crash-safe journal remain required. |
| OS-managed `flock` | Releases a cooperating process's lock on descriptor closure, but is advisory and cannot exclude an old writer. A stable lock inode and controlled descriptor inheritance are necessary. |
| Version-aware migration | Version markers let cooperating clients reject incompatible state; old clients can ignore them. |
| Managed upgrade and legacy exclusion | Potentially viable only with enforceable deployment/OS controls that prevent *all* old clients, descendants and pending dispatches from accessing the shared target, with audit and restart tests. Process names, elapsed time and PID checks are insufficient. |
| Fencing token | Useful only where every receiver and writer validates the token before effects; legacy clients do not. |
| Isolated new-generation state | Separating files avoids state-file collisions but does not stop a legacy writer or pending native dispatch from modifying the same Final Cut target. Isolation must cover the target and all access paths, not just a directory. |

Before any migration, inventory versioned binaries, extensions, helper processes, scheduled jobs, external clients, already queued receiver work and every path to the state and target. Establish an enforceable exclusion boundary, drain or prove quiescent all old executions, snapshot the old state without clearing it, atomically establish a new epoch under the enforced boundary, and verify the boundary persists across crashes, upgrades and restart. The precise enforcement mechanism and trust authority are unresolved; if any participant cannot be excluded or any prior dispatch cannot be proved terminal, remain closed. Do not delete or recreate a live lock file: different inodes can create separate lock domains. An enforceable design preventing this split is not yet implemented. The [Apple `flock` manual](https://developer.apple.com/library/archive/documentation/System/Conceptual/ManPages_iPhoneOS/man2/flock.2.html) explicitly describes locks as advisory.

## Reproducible experiment and promotion gates

Run `python3 -m unittest discover -s tests/research -p '*_test.py' -v` on a POSIX host. The independent subprocess experiment uses temporary files only. It checks cooperating contention, OS lock release after killing a holder, a legacy-style exclusive reservation creation while that lock is held, and the split-inode hazard after unlink. It does **not** prove exclusion of legacy writers, receiver quiescence, crash-durable transactions, filesystem-wide behavior, or Final Cut safety. It is not used by production.

Production enablement requires: an authenticated documented receiver with a tested durable no-replay receipt; an independently verified canonical reader and integrity baselines for both routes; enforceable inventory and exclusion/migration of all legacy participants and queued dispatches; separate-process race, crash and restart tests of the actual coordinator and migration; and separately approved disposable headed evidence on the exact candidate. Preserve existing reservations and remain unavailable whenever any condition is missing. #670 remains open until its own acceptance criteria are met.

## Proposed amendment · 2026-12-26 · Same-account delivery and handback

**Proposed for explicit maintainer review only.** The accepted L1 scope
([#676](https://github.com/morshoto/framekit/issues/676#issuecomment-7862691176))
and all production restrictions above remain binding. No new authority,
release, migration, manual workaround or distribution claim follows from this text.

### Decision and drivers

An ordinary user should be able to finish a new editable project on one Mac
and account without becoming a lock administrator. A past unknown result,
a capability that can still act and the scope of a new approval are different
facts. Conflating them strands independent work. Confusing them in the other
direction risks an extra import or Save into someone else's project.

Choose **B + C** below as the target, with **F offline** as the shipping
fallback. Keep A for historical release and existing native mutations.
Offer independent preparation and inspection now. **No native First Light
route qualifies on this Mac.** Do not require a different machine as the
recovery procedure. Availability after uncertain external execution remains
an unsolved product requirement.

**Only proposed relaxation** (requires maintainer acceptance): replace
universal legacy exclusion for *admission and sealing of a distinct new operation only*
with complete exclusion of **conflicting effects**, including indirect
effects. Permit a retained record alongside it only after proving this
separation. A writer with no causal path to a protected resource need not
be retired. No reduction in proof for historical release, restoration or replay.
This can spare a user a permanent block over an unrelated operation.
Today it buys independent offline progress only. Unknown reach counts as
conflict. A different name, directory, user promise or new generation
does not prove separation.

### Current system and trust boundaries

```text
user -> agent / MCP client(s) -> Node MCP server -> Final Cut adapter
                                      |                  |
                               approval + jobs     shared checkpoint
                                staged files       + sender evidence
                                                         |
                       possible dispatch persisted before guarded entry
                                      +------------------+--------------+
                                      |                                 |
                         socket -> Workflow Extension           osascript / AX
                         state | deliver-fcpxml                 Apple Events /
                               v                                System Events
                          NSWorkspace -> OS / Final Cut <------- keys, open
                                           ^    |
                       user, other clients |    +-> dialogs, libraries, media
                     restored or queued work    +-> timeline observations
```

At main `5bf41d1b1`, follow
[guard](../../adapters/final-cut/typescript/src/canonical-recovery-guard.ts),
[inspection](../../adapters/final-cut/typescript/src/native-recovery-inspection.ts),
[publisher](../../adapters/final-cut/typescript/src/publisher.ts) and
[extension](../../adapters/final-cut/swift-bridge/FinalCutWorkflowExtension/FinalCutLiveWorkflowExtension.swift).
MCP input describes intent. It cannot certify permission, current target or
receiver outcome. Separate Node processes may share local files. Exclusive
creation arbitrates one cooperating checkpoint domain, with owner and
unchanged identity required for inert withdrawal. The record fingerprint
identifies bytes, not a living owner. Check sibling evidence too. Other
domains, old binaries and entry-only checks do not share this guarantee.
Partial persistence, changed storage or lost ownership fails closed.
Job files, staged XML and checkpoint evidence have different lifetimes.
A status lookup or verification resume is no license to invoke a provider.

Publish can request background document open or a headed Apple event.
The extension distinguishes state from delivery. Its five-second wait for
open acceptance cannot recall OS work. Disabling activation requests no
activation but supplies no focus lock. Browser search can activate, set AX
value and send Return. Even a nominal read can mutate focus. No trusted
import journal or complete independent reader was identified. A loaded
extension, matching names and an active timeline are insufficient (#1203,
#1205). Treat dialogs as possible effects even without intended UI input.

#### Threat model and responsibility

Trust installed, identified components and protected local storage only
within their validated failure model. Include ordinary crashes, suspended
writers, stale data, restart, restoration, races and mistaken interaction.
A hostile administrator or compromised OS can subvert this trust. No
anti-tamper claim against them. Suspected compromise invalidates evidence.
An ordinary external path replacement remains in scope.

| Actor or evidence | Authority and treatment |
| --- | --- |
| Recorded operations | Assess each invocation below. A file cannot act. Preserve forensic evidence. |
| Hypothetical future interference | Model reachability, avoid claiming an event exists. Bound the protected interval through safe handback. |
| Cooperating clients | Serialize conflicting claims across jobs and versions. Bind approvals to immutable inputs and never retry unknowns. |
| Legacy clients | A paused binary, interpreter, old listener with a caller, scheduled script or restored MCP request can bypass a new lock. Require mediated effects or proven disjointness. |
| OS delegates | Accepted opens or keys may outlive a sender. Require terminality or irrevocable denial at use, including restored work. |
| User | Approves exact actions. A click changes focus between checks. Reserve interaction for named steps. A later independent edit after safe handback is outside the transaction. |
| Third-party automation | Independent opens, AX or filesystem writes can alias a target. No general desktop policing. Protect affected resources through completion or refuse the route. |

### Requirements and disposition

A = mandatory product invariant, B = route-specific invariant, C = explicit
operating condition, D = detectable/recoverable failure, E = unsupported,
F = platform cooperation required. Critical means unauthorized or destructive
effect, high means duplicate, false success or irrecoverable uncertainty,
medium means interrupted service. **Local** means feasible for cooperating
processes on trusted storage, **partial** means incomplete, **missing**
means no sufficient documented guarantee found on the reviewed macOS/FCP
surface. Apply the latter conservatively to every unqualified OS/build pair.
The reported macOS 26.5.1 / FCP 10.7.1 preflight (#1207) cannot qualify
another build. PR evidence below is scoped to its tested surface.

| Class · asset / failure | Severity · route · owner | Control / evidence · feasibility | Consequence · alternative · residual risk | Decision |
| --- | --- | --- | --- | --- |
| A Projects and sources changed | Critical · all writes · adapter + editor | Revision and source checks, #1045 baselines · partial | Loss · isolate creation and verify before/after · unobserved writes | Retain, veto |
| A Approved bytes or linked media swapped | Critical · package/open · generator + consumer | #1266 manifest, digest and final validation · local until use | Wrong edit · consume protected bytes and stable media · path reopen | Retain through consumption |
| B Destination alias or replacement | Critical · new library · receiver | Absent path and parent check #1272 · partial | Existing library modified · atomic create-only or exclusive namespace through creation · symlink/rename race | Retain, block on gap |
| A Duplicate import | High · open · coordinator + receiver | #1267 claim per job · partial | Extra project · conflict index across jobs plus receiver deduplication · external open | Retain, no exactly-once claim |
| A Stale or widened consent | Critical · all effects · MCP + coordinator | Scope comparison #1275 · local model | Unauthorized action · fresh bound single use · time-of-use race | Retain, recheck at effect |
| A Torn or rolled back evidence | High · guarded writes · storage owner | #670 checkpoint, #1274 journal · partial | False retry · durable ordered transitions and independent rollback detection · lost storage | Retain, quarantine |
| A Replay after uncertainty | Critical · all dispatch · sender | Marker before provider #670 · local | Duplicate · inspect same ID only · delegate may still run | Retain |
| B Old reservation coupled to new work | High · admission · policy | Shared guard #703 · local | Stranded work · prove disjoint effects · incomplete graph | Modify new admission and sealing only |
| F Accepted work outlives sender | Critical · OS/UI · executor | Timeout, #902 negative controls · missing | Late Save/open · terminal journal or mandatory denial · untracked delegate | Retain, defer enablement |
| F Legacy writer bypass | Critical · native · platform | Advisory lock experiment above · missing | Concurrent corruption · exclude all conflicting authority · paused writer | Replace global scope only as proposed |
| E Focus-dependent keys or blind Undo | Critical · UI · adapter | AX checks and #1275 Return · partial | Wrong dialog/project · target-bound command · focus race | Exclude from creation |
| C User changes context | Critical · headed · operator + adapter | Unlocked console and focus checks #1207 · partial | Wrong target · attended pause plus effect guard · unseen click | Retain condition, never sole control |
| C External automation active | Critical · shared session · operator + platform | Inventory #703 · partial | Independent write · enforce resource isolation · hidden client | Stop on conflict or unknown |
| B False import success | High · adoption · independent reader | #1205 identity checks, #1045 export gate · partial | Missing/wrong timeline · canonical comparison · stale snapshot | Retain |
| D Restart or lost acknowledgment | Medium for status, high for delivery · sender | #1216 reconciliation and #1273 diagnosis · local for status | Lost progress · resume inspection by ID · outcome unknown | Recover status only |
| F Unsafe handback | Critical · recovery · effect owner | Retirement experiment below · missing | Late duplicate · durable drain/revoke before release · restored authority | Make explicit |


### Platform evidence and comparison with other implementations

The six-interface audit above still applies. The narrower question is
whether a document-only route eliminates the need to protect the session.

* **Documented.** Apple describes [library location](https://developer.apple.com/documentation/professional-video-applications/import-options)
  as adding to the specified library, creating it if absent. A directory
  can choose a default name. Require an exact bundle URL. This is no
  create-if-absent-only contract. A competing creation between validation
  and consumption changes the effect. [Open Document](https://developer.apple.com/documentation/professional-video-applications/sending-data-programmatically-to-final-cut-pro)
  passes a file URL and can involve a library picker. Test whether targeting
  avoids it on each build. Never click through an unexpected dialog.
  [Workflow Extension timeline access](https://developer.apple.com/documentation/professional-video-applications/interacting-with-the-final-cut-pro-timeline)
  is limited. None of these descriptions gives a durable cancellation,
  deduplicated import or complete preservation receipt.
* [AX actions](https://developer.apple.com/documentation/applicationservices/1462091-axuielementperformaction)
  can time out in modal processing. System Events targets current focus in
  the historical script. [Window restoration](https://developer.apple.com/documentation/appkit/nswindowrestoration)
  recreates windows. It neither proves nor excludes persisted client requests.
  [File coordination](https://developer.apple.com/documentation/foundation/nsfilecoordinator)
  coordinates participating access. No evidence all writers and the importer
  participate or retain the same object through consumption.
* [Sandbox](https://developer.apple.com/documentation/security/app-sandbox)
  limits the sandboxed app. [Execution authorization](https://developer.apple.com/documentation/endpointsecurity/es_event_type_auth_exec)
  concerns execution of an image, leaving existing interpreters and delegated
  work. [XPC invalidation](https://developer.apple.com/documentation/foundation/nsxpcconnection/invalidate())
  ends messaging and invokes pending handlers. It supplies no documented
  rollback of a forwarded open. A helper could authenticate clients, own
  claims and stage files. It would still need an editor-side authority.
  Plan for a signed host/helper, [notarization](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution),
  updates, protocol skew and route-specific Automation/Accessibility consent.
  Privileged Endpoint Security deployment adds entitlement and approval
  dependencies. Reject this installation burden for npm users absent new coverage.

**Source comparisons** (patterns only, no interoperability or safety claim):

| Implementation at inspected revision | Transferable lesson and limit |
| --- | --- |
| [FCP MCP](https://github.com/DareDev256/fcp-mcp-server/blob/5adeda5d81ab70313476a4d71df60a47236c9be8/fcpxml/live.py#L612-L635) | Explicit target and project-name polling improve feedback. Known namesakes prevent verification. A concurrent same-name creation after baseline still lacks causal identity and terminality. |
| [CommandPost](https://github.com/CommandPost/CommandPost/blob/51ad831b74ea416a687c848df54f4c33a5c10653/src/extensions/cp/apple/finalcutpro/init.lua#L1004-L1015) | Activate and open via AppleScript returns a Boolean. No independent import proof in this method. |
| [Resolve MCP](https://github.com/samuelgursky/davinci-resolve-mcp/blob/075e1cbc86a39b0735262b7474bed676a449a52a/src/granular/timeline.py#L143-L151) | Refuse duplicate names and compare resulting identity. Requires host support, still a point observation. |
| [Blender MCP](https://github.com/ahujasid/blender-mcp/blob/ed60f22a78d1a30e57178622092dcb6bda0fa9e6/addon.py#L1608-L1616) | In-host timer drains work separately from network handling. A disconnected sender cannot infer queue state. |
| [Desktop agent](https://github.com/anthropics/anthropic-quickstarts/blob/9089c6a3c9cee90dcc882aacad5a7b79589d890d/computer-use-best-practices/computer_use/tools/computer.py#L115-L145) | Synthetic key presses lack a project identity. Keep them out of recovery. |
| [Temporal activity](https://github.com/temporalio/samples-typescript/blob/aa9957ad2be8955df864ab66f3cd9910fbb1e6ba/activities-cancellation-heartbeating/src/activities.ts#L8-L25) | Heartbeat progress supports cooperative resumption. Resume observation only when the external effect has no idempotency key. |

### Two independent historical decisions

Apply [#1264 evidence and reproduction](https://github.com/morshoto/framekit/issues/1264#issuecomment-8089187214)
per record. These are prior observations and source inferences, with no new
machine observation here.

* **v2 native.searchmedia.** Four fields, no query, recorded before boot.
  Under that chronology an ordinary process or RAM queue cannot have run
  continuously across reboot. No evidence of a currently pending Return.
  Exact sender and former focus outcome unknown. Conditional on
  [902ab38b](https://github.com/morshoto/framekit/blob/902ab38b/adapters/final-cut/typescript/src/native.ts#L4885-L4905),
  search focuses Browser and sends key 36, with no direct import.
  Historical misfocus is a past integrity question. A saved external request,
  login restoration or fresh legacy invocation could separately reintroduce
  input. No startup replay from the four fields identified. Seek original
  build, correlated input/delegate history, restoration inventory and
  independent baseline/outcome for release. Exclude continuous preboot RAM
  from prospective conflicts, retain restored and new authority as unknown.
* **v3 native.publish.** Post-boot matched failure at
  [ac8f2d15](https://github.com/morshoto/framekit/blob/ac8f2d15/adapters/final-cut/typescript/src/publisher.ts#L508-L533)
  returned before runtime creation. State cannot become deliver-fcpxml.
  Historical synthetic reproduction saw zero opens for that call, one on
  lost reply in a different schedule. A stale save could erase the latter
  attempt from v1 storage. This refutes completeness without establishing
  that overwrite occurred. Keep #1216 ambiguous-dispatch. Seek authenticated
  all-attempt correlation, accepted delegate disposition and independent
  target and preservation evidence. Neither retryable nor an absent bundle
  resolves a possible other attempt.

**Both retained separately.** For either, a distinct operation could
proceed under the proposed rule without learning the old outcome if all
remaining reach is excluded and new baselines cover the intended scope.
Neither meets that test for headed work. A socket name contains no request,
but old listeners, restored clients, scheduled jobs, running interpreters,
previously accepted opens and independently queued input lack complete
coverage. Changing the destination cannot partition shared focus. Release
still requires the original receiver, migration and canonical proof above.

### Admission and recovery protocol (proposed)

```text
independent inputs -> headless revision -> validated package -> stop today
                                               |
                         future eligibility + exact consent
                                               v
             protected baseline -> durable claim -> possible dispatch
                                                     |            |
                                                one handoff    uncertainty
                                                     |            |
                                   terminal proof + readback <----+ inspect only
                                                     |
                              seal outstanding authority + recheck
                                                     |
                             durable proof -> safe handback -> adoption
```

For every still-reachable actor include direct writes, input, aliases,
deferred callbacks, restoration and changes to anything the operation relies
on. Two operations conflict if either can change the other's protected reads,
writes or control context, including verification and handback. Two pure
reads can coexist. Prove noninterference by disjointness, authenticated
terminality or mandatory mediation at every conflicting effect. A single
unknown edge vetoes admission. Include same-account processes outside the
journal. Model a path as mutable until the actual consumer has finished.

| Operation | Footprint and coexistence with retained cases |
| --- | --- |
| Headless edit/render | Independent revision, immutable inputs and separate outputs can proceed. No editor access. |
| Generate package | Same, plus approved media and new safe output. Avoid watched/import folders and shared staging. Recheck mutable inputs. |
| Passive inspection | Read configured evidence only. Torn or inconsistent snapshots yield unknown. No launch, reconnect or headed preview. |
| New library | XML, media, ancestors, bundle, editor session, possible dialogs and preservation baselines overlap. Block both cases today. |
| Existing edit | Also exact project, sequence, revision and undo history. Keep full original exclusion and separate edit gates. |
| Browser | Focus and selection overlap UI. Block even search. |
| Focus-sensitive input | Shared desktop and any modal recipient. Unsupported for this route. |
| Undo | Mutable stack and active target. Never compensate automatically. Separate approved operation under original rules only. |

1. Inspect saved IDs before preparing new native intent. Preserve both fingerprints
   and all jobs. Unknown, missing required evidence, malformed generations,
   changed storage or conflicting histories stop the affected route. Never
   treat a missing record after migration as proof of clearance.
2. For a future eligible session, operator reviews the exact edit, linked
   media, fresh disposable bundle, affected projects, focus changes, readback
   and handback. Keep the console unlocked and avoid competing actions.
   Check builds, permissions, identities, generation, freshness, conflicts
   and independent baseline under protection. No process census can certify
   absence of future input. If protection cannot survive interruption, refuse
   before exposing any effect, including activation.
3. Bind separate execution and verification authority to the receiver and
   protocol, reservation set, job, operation, attempt, generation, epoch,
   builds, XML and manifest digests, ordered media, revision, parent and URL,
   event/project identities, allowed effects and expiry. Seal immutable
   bytes. Reject replay, aliases, destination occupation, stale scope, clock
   uncertainty or changed consent. Serialize across equivalent intents and
   conflicting targets even with different job IDs. Persist claim and
   possible dispatch before entry. Only the winning live caller may enter
   once. A crash may sacrifice delivery. Do not promise exactly once.
4. Require continuous enforcement through native consumption, independent
   verification and handback. Expiry denies new authority without dropping
   protection. Unexpected prompt, unapproved user action, lock, drift, lost reply or
   cancellation stops further commands. Never send Return, dismiss, retry,
   adopt or Undo. Preserve protection and report uncertainty. If protection
   actually fails, record an integrity incident and invalidate success.
5. After restart reconstruct status from durable evidence. Before claim,
   only proven inert work can be freshly authorized. After claim, query
   only. Require terminality of the new operation and all its delegates,
   then independent canonical outcome or verified restoration as above.
   Verification permission can expire independently. Renew it explicitly
   without granting another open. Failure or mismatch retains uncertainty.
6. Before returning control drain or irrevocably deny outstanding conflicting
   capabilities, including queued work after restart. Recheck receipt,
   exclusion and observation revision under protection. Durably record
   proof and idempotently seal the **new** logical claim to a permanent
   spent record in the same authoritative guard domain. Only its temporary
   exclusivity ends. Never overwrite or release either historical checkpoint
   or enable general native access. This proposed transition requires migration
   or mandatory exclusion of every conflicting writer, including any writer
   able to alter the guard. Only proven disjoint writers are exempt from global
   migration. The current single checkpoint cannot implement this. Interrupted sealing
   retains protection and resumes proof inspection only. A historical
   quarantine must survive handback. Never reopen an old epoch. Subsequent
   independent user actions lie outside the completed transaction.

**Operator examples.** “Search predates this boot. Its outcome is unknown.
Your coffee edit is available offline. Keep the reservation and share the
redacted inspection ID with #703.” “Publish stopped during state lookup.
Another attempt cannot be excluded. Inspect the saved job. Do not import
again.” Use the two empty-argument inspection tools above. A future
“Open requested, reply lost” offers status and, only with authority,
read-only verification. No manual state surgery or countdown to retry.
Record redacted correlation IDs, phase, evidence version, decision reason,
uncovered actors, proof validity, allowed next actions and verification
result locally. Exclude paths, raw XML, queries, footage and credentials
from public reports.


### Experiments and decision matrix

Run `node --test tests/research/{same-account,retirement}/*.test.mjs`
in bash or zsh. [Team A](https://github.com/morshoto/framekit/pull/1275)
supplies the independent trace and controls. Broker-only admits paused
and restored writers, accepted opens, socket callers and replacements.
Launch denial misses running interpreters. Document-only loses to Return.
Stale approval rejects before claim. Generation rollover, XML/path swap
and loss before use stop the modeled protected open. Lost acknowledgment,
failed verification and sender replacement do not replay. Dropping
enforcement during verification admits a second open.

[New schedules](../../tests/research/retirement/window.test.mjs) ask what
happens **after** apparently successful verification. With identical clean
snapshots, expiring quarantine releases an accepted duplicate (two opens)
or Return (Browser, or Save after a focus change). Modeled irrevocable
retirement rejects both callbacks. Restoring the authority table reintroduces
the duplicate. A fresh user key bypasses old-token retirement. The logical
conclusion is that no decision based solely on the common snapshot can
distinguish the futures. A timeout length cannot repair this. These are
deterministic in-memory traces with a privileged origin oracle, logical
generations and synthetic restart. They prove neither real input persistence
nor production mediation, crash durability, playback or canonical verification.

**Weighted engineering judgment**, 1 poor to 5 strong, higher including
lower cost is better. Columns in order with weights: user data 15, existing
projects 13, duplicate prevention 12, enforceability 12, recovery 9, UX 7,
installation 4, same-Mac usefulness 7, npm fit 4, development ease 4,
maintenance ease 4, testability 4, speed to First Light 5. Total =
sum(weight × rating) / 5. Rate protection within the stated scope, credit
no dispatch for avoiding import harm, and penalize missing delivery in
recovery, UX or time. Compare engineering investments, never authorize by
score. Any unprotected asset, stale authority, duplicate or unknown
conflicting effect vetoes execution. No row qualifies for native use today.

| Candidate | Data / projects / duplicates | Enforce / recover / UX | Install / Mac / npm | Build / maintain / test / time | Total | Decision |
| --- | --- | --- | --- | --- | ---: | --- |
| A Strict historical proof | 5 5 5 | 1 1 1 | 5 1 5 | 3 3 5 1 | 64.8 | Keep stop rule. Missing receiver history and full migration. |
| B Effect-specific isolation | 5 5 4 | 3 4 3 | 3 5 5 | 3 3 4 3 | 80.6 | Preferred partition. Unknown dependencies collapse to A. |
| C Bound XML alone | 3 3 3 | 2 2 4 | 4 5 5 | 4 4 4 4 | 65.8 | Use within B. Replacement and repeated opens escape. |
| D Helper/XPC alone | 4 4 3 | 3 2 3 | 2 2 2 | 2 2 2 2 | 57.4 | Defer. Accepted delegates escape the helper. |
| E Attended window alone | 2 2 2 | 1 3 2 | 3 4 4 | 4 3 3 3 | 48.8 | Preconditions only. Paused writer can resume. |
| F Artifact-first, offline portion | 5 5 5 | 3 2 5 | 5 5 5 | 5 5 5 2 | 86.8 | Immediate fallback. User can review, native adoption remains blocked. |

F's UX score concerns obtaining the package only. For **assisted** handoff
require the same eligibility and preservation controls, independently
bound single consumption even for a double-click, one expressly authorized
user action that consumes the handoff and separate verification. If exclusivity or correlation is
missing, do not invite import. For **automatic** delivery require protected
document consumption without dialog automation and separately authorized
project opening. Neither path may silently switch modes. Later adoption
requires fresh authority over a uniquely identified independently verified
project. Never infer authorship or clear a reservation from matching content.

### Migration, integration and roadmap

Keep old records readable and immutable. Inventory versions, roots, sockets,
delegates, restoration paths and pending approvals before migration. Unknown
schemas, mixed versions with bypass access, split lock domains or rollback
block admission. Shadow decisions are diagnostic only. Require authenticated
monotonic storage and mandatory enforcement across updates and downgrade
before any cutover. Disable new admission on regression while retaining
claims, old evidence and enforcement for outstanding work. A rollback that
re-enables a writer is unsafe. Preserve public MCP contracts and locale
parity. Never promote a test flag, client field or injected Boolean to proof.

**Team E may integrate offline only** against these inspected source shapes
(recheck revisions before wiring):

* A (#1275) `decide(request, evidence, tick)` is test-only. Preserve
  `nativeEligible: false`, both fingerprints, validity, missing evidence and
  uncovered writers. Never import research code into production.
* B (#1272, `92b570c5`) `bindDestination(document, snapshot)` followed by
  `validateDestinationFcpxml({bytes, manifest, approvedManifestSha256, current})`.
  Preserve independently approved manifest hash, ordered identities,
  revision, timeline digest, event/project UIDs and actual bytes.
* C (#1274, `3969bd06`) `SingleUseDelivery` takes `DeliveryBinding` and
  separate attempt ID. Map A search/publish fingerprints, job, epoch,
  destination/parent, builds, focus and readback to typed fields. Add
  operation, generation, expiry, XML and media digests. Supply the observed
  Final Cut build as `editorBuild` and B's independently approved
  `approvedManifestSha256` as `manifestDigest`. Both participate in claim
  identity. Exercise `DeliveryPorts` preflight,
  validate, open, readbackAuthority and observe with fakes only. A Swift
  path reopen cannot satisfy immutable text consumption. A per-job claim
  alone cannot reject an equivalent approval under another job.
* D (#1273, `6b20d1f7`) `diagnoseRecovery(RecoverySnapshot, result?)`
  and `withRecoveryDiagnostics(result, snapshot)` consume independently
  derived observations. Use saved status first (#1203, #1216). Keep
  unavailable/unknown distinct and intersect local actions with actual
  capabilities. No provider probes, clearance or synthetic eligibility.

Sequence the following work within existing issues. S/M/L/XL estimate
relative implementation complexity. All offline steps prohibit native
actions. Headed rows need separate exact build, artifact, media, target,
operation, interaction and readback authorization after eligibility.

| Priority / proposed milestone · owner | Dependency and deliverable | Acceptance and tests |
| --- | --- | --- |
| P0 v0.3.5 · E, M · #1264 #1203 | #1273 + #1216 status before readiness | Two records survive restart, stale job stays ambiguous, zero provider calls. Keep #1264 open. |
| P0 v0.3.5 · E, L · #1266 #1267 | #1272 + #1274 offline composition | Reject changed manifest, alias, media reorder and swapped bytes. Race separate processes and interrupt each journal phase. |
| P0 v0.3.5 · F, L · #703 | Independent review and maintainer disposition of this proposal | Produce a closed actor/resource inventory or explicit missing edges for both cases. Run all negative controls. Stop on any escape. |
| P0 conditional · platform owner, XL · #703 | Accepted policy plus documented receiver boundary | Demonstrate protected create-only consumption, terminality, durable retirement, migration and independent preservation. Test restart, downgrade, restored delegates and loss at every boundary before authorized disposable QA. |
| P0 conditional · editor QA, L · #1205 #1207 | #1203 + qualified #703 and separate approvals | Empty and occupied sessions, duplicate names, lost reply, changed focus, unexpected modal and missing media. Verify exact active project. Separate assisted and automatic evidence. |
| P0 v0.3.5 target · QA, L · #1217 | Above plus #1210 brief orchestration | Installed benchmark below. No automatic issue closure. |
| Release gate · QA, XL · #1045 | Exact candidate and separate consent | Preserve A integrity, B one-way delivery and C round-trip, samples and revision restoration per claim. |
| Parked · research · #902 | Only new documented effect authority after L2 | Monotonic recovery across interruption without redispatch. No autonomous recovery rollout. |

**Gap proposals for maintainer triage**, scoped as subtasks to avoid
duplicate tickets. Both are offline, parallel to E and require no native
authorization.

1. P0 v0.3.5, coordinator owner, M, under #1267 after B/C contract freeze.
   Extend the existing per-job manifest binding with a stable intent ID
   across job aliases. Verify that a changed manifest invalidates the mapping.
   Define explicit new consent for an intentional second copy. Race two
   distinct job IDs against one approval, inject a stale restore and corrupt
   the mapping. Require at most one fake open and inspect-only on ambiguity.
2. P0 v0.3.5 research, platform owner, L, under #703 after policy review.
   Specify a durable retirement witness tied to receiver, generation and
   delegate inventory. Require replay rejection after handback, including
   crash between sealing and release, authority rollback and restored input.
   Keep the unfenced duplicate control. Return unsupported if no trusted
   witness exists. A positive model cannot unlock a provider.

**First Light exit and revisit.** First compare the silent 11-shot approved
moka sequence, source ranges, order, hashes and 636 frames at 1920×1080p24
(26.5 s) offline. Revisit on new correlated historical evidence or supported
effect control. The first missing discriminator is denial of an already
accepted conflicting action even after handback. A document-only guarantee
must also remove or mediate all UI exposure. Require independent canonical
readback and preservation before promotion. After acceptance of the policy,
implementation review, eligibility and separate QA authorization, use a fresh
installed agent with no repository context, shell, XML repair or outside UI
automation. Record package, plugin, loaded extension, OS and editor versions.
Require one dispatch, one new library, automatically opened Morning Ritual
→ First Light, matching Final Cut export and linked sources, playback across
cuts, independent editability and prior-project preservation. Prove first
success then complete at least three independent sessions with distinct
approvals (empty, another timeline active, rebuild from footage). Record
elapsed time, calls, errors, interventions, duplicates and sanitized native
evidence. Blocked is unmeasured. Assisted, direct UI and renders never count
toward automatic acceptance. Reopen the design on any uncovered actor,
platform change, late effect or evidence rollback.
