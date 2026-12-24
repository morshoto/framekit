# ADR 0940: Telemetry architecture and privacy contract

Status: **Accepted (contract only; production telemetry remains disabled)**, 2026-12-07.
Related: [#940](https://github.com/morshoto/framekit/issues/940), [#939](https://github.com/morshoto/framekit/issues/939), [#941](https://github.com/morshoto/framekit/issues/941), [#942](https://github.com/morshoto/framekit/issues/942), [#943](https://github.com/morshoto/framekit/issues/943), [#944](https://github.com/morshoto/framekit/issues/944), [#945](https://github.com/morshoto/framekit/issues/945), [#946](https://github.com/morshoto/framekit/issues/946), [#947](https://github.com/morshoto/framekit/issues/947).

## Decision and scope

Framekit adopts a **privacy-first, dual-environment, metrics-first telemetry contract** governed by a single versioned machine-readable registry ([`packages/runtime/src/telemetry/metric-registry.v1.json`](../../packages/runtime/src/telemetry/metric-registry.v1.json)) and runtime validator ([`packages/runtime/src/telemetry/contract.ts`](../../packages/runtime/src/telemetry/contract.ts)).

- Telemetry defaults to **`off`**.
- **`local` mode** exports metrics only to an explicit loopback OpenTelemetry collector for contributor debugging, local Grafana inspection, and automated MCP QA.
- **`production` mode** is **not activated** by this decision. When activated in a later milestone after all activation gates pass, it will accept only explicitly opted-in, schema-validated aggregate metrics over HTTPS to isolated Google Cloud infrastructure readable only by approved core maintainers via IAM.
- There is **no local-to-production fallback**, **no network fallback**, and **no cloud deployment** in #940.
- Existing MCP tool contracts, runtime safety boundaries, and native Final Cut Pro guards remain completely unchanged. Telemetry failure must never fail, block, or alter editing behavior.

## Architecture and environment boundaries

```text
Framekit MCP / Runtime
  └─ Telemetry schema & consent policy (default: off)
       ├─ off        -> no collection, no export, zero network I/O
       ├─ local      -> loopback OTel collector -> local Grafana (contributors & automated QA)
       └─ production -> [inactive until gates pass] opt-in -> validated HTTPS ingestion
                        -> Google Cloud aggregate metrics -> core maintainers (IAM read-only)
```

One versioned metric registry defines all allowed signals, units, temporality, time buckets, and bounded enumerations. Local and production modes use separate exporters, storage backends, and credentials:

| Boundary | `off` (default) | `local` | `production` (gated) |
| --- | --- | --- | --- |
| Activation | Default | Explicit contributor/QA config | Explicit user opt-in + release activation gates |
| Signals | None | Production-safe + local-only metrics | Production-safe metrics only (`metrics` only; no logs/traces) |
| Time bucket granularity | N/A | UTC minute (`PT1M`) | UTC hour (`PT1H`) |
| Transport | None | Loopback OTLP (`127.0.0.1` / `localhost`) | Validated HTTPS ingestion endpoint |
| Cloud credentials required | No | No | Ingestion endpoint only; IAM-restricted read |
| Fallback on failure | N/A | Drop silently; never fall back to production | Drop silently; never fall back to local or retry unbounded |

## Alternatives considered and tradeoffs

| Decision axis | Chosen approach | Alternatives considered | Tradeoffs |
| --- | --- | --- | --- |
| Environment topology | Dual environment (`local` + gated `production`) sharing one contract | Local-only observability | Local-only avoids cloud governance entirely, but cannot surface real-world release friction or native failure modes across opted-in installations. Dual environment isolates contributor tooling from cloud credentials while keeping a single validated schema. |
| Signal class | Metrics-first (bounded counters, histograms, local gauges) | Raw client logs and distributed traces | Logs and traces carry high risk of leaking prompts, media paths, project names, and stack traces. Bounded metrics eliminate free-form text by construction, trading per-request debugging detail in production for strict privacy guarantees. |
| Identity model | Anonymous bounded aggregates with no persistent identifiers | Pseudonymous user, device, session, or project IDs | Persistent IDs would allow unique-user counts, retention curves, and individual funnels, but create re-identification risk and personal-data obligations. Anonymous aggregates strictly prohibit those claims and keep privacy risk minimal. |
| Production backend | Isolated Google Cloud ingestion + Cloud Monitoring with IAM | Vendor-neutral self-hosted stack or third-party SaaS analytics | Self-hosting reduces cloud coupling but increases operational burden for a small maintainer team; third-party SaaS weakens control over IP logging and data residency. GCP provides managed IAM separation between infrastructure admins and read-only analytics viewers while OpenTelemetry preserves exporter portability. |

## Machine-readable metric registry (`schemaVersion: 1`)

The canonical registry lives at [`packages/runtime/src/telemetry/metric-registry.v1.json`](../../packages/runtime/src/telemetry/metric-registry.v1.json) and is enforced in runtime code by `validateTelemetryRegistry` and `validateTelemetryRecord` in [`packages/runtime/src/telemetry/contract.ts`](../../packages/runtime/src/telemetry/contract.ts).

Every metric declares:
- **Name**: `framekit.<domain>.<signal>` lowercase dotted namespace.
- **Purpose**: explicit justification for collecting the signal.
- **Instrument & unit**: `counter` (`{execution}`, `{start}`, `{completion}`, `{operation}`, `{export}`, `{failure}`, `{assertion}`, `s`), `histogram` (`s` with explicit ascending buckets), or `gauge` (`By`).
- **Temporality**: `delta` for counters and histograms; `none` for point-in-time gauges. Delta temporality avoids cumulative client state across restarts and simplifies stateless aggregate ingestion.
- **Environments**: explicit separation between `["local", "production"]` and `["local"]`.
- **Bounded attributes**: closed string enumerations (at most 32 values per attribute, 6 attributes per metric, 256 series per metric). Free-form strings, raw tool arguments, and unmapped tool names are rejected; MCP tool names map through `telemetryToolFamily` to a bounded namespace family (falling back to `other`).

### Production-safe metrics (`local` and `production`)

| Metric | Instrument | Unit | Temporality | Bounded attributes |
| --- | --- | --- | --- | --- |
| `framekit.mcp.tool.executions` | `counter` | `{execution}` | `delta` | `tool_family`, `outcome`, `editor_mode` |
| `framekit.mcp.tool.duration` | `histogram` | `s` | `delta` | `tool_family`, `outcome` |
| `framekit.server.starts` | `counter` | `{start}` | `delta` | `transport`, `editor_mode`, `install_channel` |
| `framekit.analysis.completions` | `counter` | `{completion}` | `delta` | `analysis_kind`, `outcome` |
| `framekit.plan.lifecycle` | `counter` | `{operation}` | `delta` | `stage` (`generated`, `approved`, `executed`), `outcome` |
| `framekit.render.operations` | `counter` | `{operation}` | `delta` | `phase` (`attempted`, `completed`, `verified`), `outcome`, `backend` |
| `framekit.fcpxml.exports` | `counter` | `{export}` | `delta` | `phase` (`attempted`, `completed`, `verified`), `outcome` |
| `framekit.native.connection.failures` | `counter` | `{failure}` | `delta` | `reason` |
| `framekit.native.operations` | `counter` | `{operation}` | `delta` | `phase` (`attempted`, `completed`, `verified`), `outcome` (includes `uncertain`) |

### Local-only metrics (`local` only; rejected in `production`)

| Metric | Instrument | Unit | Temporality | Bounded attributes |
| --- | --- | --- | --- | --- |
| `framekit.process.cpu.time` | `counter` | `s` | `delta` | `cpu_mode` (`user`, `system`) |
| `framekit.process.memory.usage` | `gauge` | `By` | `none` | `memory_kind` (`rss`, `heap_used`, `heap_total`, `external`) |
| `framekit.qa.run.duration` | `histogram` | `s` | `delta` | `suite`, `outcome` |
| `framekit.qa.assertions` | `counter` | `{assertion}` | `delta` | `suite`, `outcome` |

### Verification semantics

Operations with external side effects (`framekit.render.operations`, `framekit.fcpxml.exports`, and `framekit.native.operations`) explicitly separate three phases:

1. **`attempted`**: the runtime initiated the operation.
2. **`completed`**: the operation returned a completion signal from the renderer, writer, or bridge.
3. **`verified`**: an independent verification step (read-after-write, artifact validation, or canonical readback) confirmed the intended outcome.

Native operations additionally record `outcome: "uncertain"` whenever native dispatch or observation cannot independently prove state. Attempted or completed counts must never be reported as verified outcomes.

### Prohibited analytical claims

Because production telemetry collects only anonymous, hourly-bucketed aggregate metrics with no persistent identifiers, dashboards and reports **must not claim**:
- unique user counts or active installation counts,
- user or cohort retention rates,
- individual multi-step user funnels across sessions or operations.

## Privacy, consent, opt-out, and failure semantics

### Prohibited data

The following data classes are strictly prohibited from production telemetry and rejected by the contract validator (`TELEMETRY_FORBIDDEN_ATTRIBUTE_KEYS` and `TELEMETRY_FORBIDDEN_RECORD_FIELDS`):
- Production client logs, traces, `traceId`, and `spanId`.
- Persistent identifiers: `user.id`, `user.name`, `user.email`, `device.id`, `host.name`, `host.id`, `session.id`, `project.id`, `project.name`, `library.name`, `sequence.id`, `sequence.name`.
- User content and workspace context: `media.path`, `file.path`, `file.name`, `prompt`, `raw.arguments`, `raw.response`, `log.body`.
- Diagnostic leakage: `exception.message`, `exception.stacktrace`, raw error strings.
- Network identifiers: `client.address`, `network.peer.address`, `ip` (zero IP retention).

### Consent and opt-out

- **Default OFF**: fresh installations and upgrades never transmit production telemetry without explicit user opt-in.
- **Explicit opt-in**: implemented in #944 via dedicated CLI/configuration controls and environment variables (`FRAMEKIT_TELEMETRY_MODE=off|local|production`, with explicit opt-in confirmation required for `production`).
- **Opt-out**: `framekit telemetry disable` persists a revocation. Running exporters check it before each send and every 250 ms while enabled, discard buffered metrics and cancel active requests where possible. A startup environment of `FRAMEKIT_TELEMETRY_MODE=off` disables exporters for that process. Re-enabling requires restarting any process that observed a preference change.
- **No silent escalation**: misconfigured `local` mode (for example, collector unreachable) never falls back to `production`, and misconfigured `production` mode never falls back to another network endpoint.

### Exporter failure semantics

- Metric recording is synchronous and in-memory only; export runs asynchronously with a bounded timeout (`maxExportTimeoutMs: 2000`).
- On collector unavailability, TLS error, HTTP non-2xx, or timeout, the batch is dropped and editing continues unaffected (`exporterFailureAffectsEditing: false`).
- Telemetry code must never throw unhandled exceptions into MCP tool handlers, runtime transactions, or native Final Cut Pro guards.

## Staging/production isolation, cloud metadata, and threat model

### Environment and IAM isolation

- **Staging and production GCP projects** (#945, #946, #947) are strictly separate projects with independent service accounts, ingestion URLs, Terraform state, and IAM bindings.
- **Role separation**: infrastructure administration roles are separate from core-maintainer read-only dashboard/metric viewer roles. Contributors do not need cloud credentials to run local observability.

### Cloud provider metadata handling

- At the HTTPS ingestion edge (Cloud Load Balancing / Cloud Run / API Gateway), transport metadata—including client source IP, `X-Forwarded-For`, `User-Agent`, and TLS fingerprints—must be stripped before reaching the metric aggregation layer.
- HTTP access logs at the ingestion edge must either be disabled or configured to redact/drop source IP addresses (`ipAddressRetentionDays: 0`, `productionRawDays: 0`).
- Ingestion must reject payloads that fail `validateTelemetryRecord` (schema version, unknown metrics/attributes, forbidden fields, local-only metrics, or non-hourly timestamps) without logging the rejected payload body.

### Threat model and mitigations

| Threat | Mitigation |
| --- | --- |
| Accidental PII or free-form string leakage via code change | Closed schema allowlist + forbidden key/field validator + unit tests required in CI; raw tool names collapsed via `telemetryToolFamily`. |
| Singling out / re-identification in low-volume buckets | Hourly UTC buckets (`PT1H`) + minimum reportable count suppression (`minimumReportableCount: 20`) on dashboards and exports. |
| Cardinality explosion or billing DoS against ingestion | Strict schema validation at edge, `maxAttributesPerMetric: 6`, `maxValuesPerAttribute: 32`, `maxSeriesPerMetric: 256`, per-endpoint rate limiting, and GCP billing budget alerts with automatic ingestion shutoff. |
| Spoofed or poisoned aggregate metrics | Separate staging/production endpoints, schema validation, rate limiting, and anomaly monitoring; aggregate metrics are treated as directional product signals, not security or billing ground truth. |
| Unauthorized access to production statistics | Least-privilege GCP IAM restricted to approved core maintainers; audit logs on IAM policy changes. |

### NO-GO conditions for production activation

Production telemetry **must remain disabled** (`productionActivated: false`) if any of the following conditions holds:
1. Any prohibited data class (including client IP addresses or raw request bodies) is retained in ingestion logs, edge logs, or metric storage.
2. Any local-only metric can be accepted by the production ingestion endpoint.
3. Telemetry instrumentation exceeds the overhead budget or causes any MCP tool or native editing failure when the exporter is unreachable.
4. Staging validation fails to demonstrate strict schema rejection, low-volume suppression, or staging/production isolation.
5. Any required activation gate (`privacy-review`, `security-review`, `consent-ux`, `staging-validation`, `overhead-budget`, `iam-review`) is unsigned.

## Operational budgets, retention, and resolved design parameters

These parameters are encoded in `TELEMETRY_POLICY` and govern downstream issues (#941–#947):

- **Overhead budget**:
  - Added MCP tool latency (p95): `<= 2 ms` (`maxAddedToolLatencyP95Ms: 2`).
  - Process CPU overhead: `<= 1%` (`maxCpuPercent: 1`).
  - Resident memory overhead: `<= 20 MiB` (`maxResidentMemoryMiB: 20`).
  - Async export timeout: `<= 2000 ms` (`maxExportTimeoutMs: 2000`).
- **Retention**:
  - Local Grafana/collector storage: `7 days` (`localDays: 7`).
  - Production aggregate metrics: `90 days` (`productionAggregateDays: 90`).
  - Production raw payloads and client IP addresses: `0 days` (`productionRawDays: 0`, `ipAddressRetentionDays: 0`).
- **Aggregation and cardinality limits**:
  - Local bucket: `PT1M`; production bucket: `PT1H`.
  - Low-volume suppression threshold: `>= 20` events per bucket (`minimumReportableCount: 20`).
  - Maximum 6 attributes per metric, 32 values per attribute, 256 series per metric.
- **Region and cost ceiling**:
  - Single-region GCP deployment selected during #945 (default candidate: `us-central1` or EU single-region if maintainer governance requires it; no multi-region raw replication).
  - Hard monthly billing cap and automated ingestion circuit-breaker required in #945 before staging exit.
- **CLI and environment conventions** (implemented in #944):
  - `FRAMEKIT_TELEMETRY_MODE` (`off` default, `local`, `production`).
  - `FRAMEKIT_TELEMETRY_OTLP_ENDPOINT` (loopback-only in `local` mode).
  - `framekit telemetry status|enable|disable` shows or saves the consent preference. Production export remains release-gated.

## Google Cloud staging bootstrap and shutdown

The Terraform root in `observability/cloud` provisions a dedicated project
per environment or uses an existing, dedicated staging project. The cloud
owner must approve billing, location, project IDs,
the staging tester and any deployment identity. Configure a separate private
GCS state bucket for each environment, using uniform bucket access, public
access prevention, versioning and a location approved for staging data. The
state buckets and the narrow bootstrap permissions for project creation, billing
linking, API enablement and IAM are owner-managed prerequisites.

Validate the provider schema and review the mock plans without cloud credentials.

```sh
terraform -chdir=observability/cloud init -backend=false -input=false -lockfile=readonly
terraform -chdir=observability/cloud validate
terraform -chdir=observability/cloud test
```

For an authorized staging plan, use a separate Terraform data directory and
initialize with that environment's backend. Supply the approved project ID,
billing account ID, region, whole-unit budget and optional read-only Monitoring
members in a private staging variables file. Supply a folder ID when Terraform
creates the project. To use a dedicated project already created in the console,
start with a fresh staging state and set `use_existing_project = true`. Terraform
reads the project and verifies its billing association without managing its
name, parent, or billing link. The owner verifies that billing is active on the
project before applying the plan. Start with `environment = "staging"` and omit
the image and tester. Review the plan before applying the staging infrastructure.

When using user Application Default Credentials from `gcloud`, use an
authorized quota project with the Cloud Billing Budget API enabled. Set
`GOOGLE_BILLING_PROJECT` to that project and `USER_PROJECT_OVERRIDE=true`
for the Terraform commands so the provider sends the required quota project.

```sh
export TF_DATA_DIR="$STAGING_DATA_DIR"
terraform -chdir=observability/cloud init -reconfigure -backend-config="$STAGING_BACKEND"
terraform -chdir=observability/cloud plan -var-file="$STAGING_VARS" -out="$STAGING_PLAN"
```

An owner can grant a single restricted workload-pool subject keyless impersonation
through `staging_deployment_principal`. Scope its OIDC provider to the approved
repository's immutable IDs and the designated protected deployment workflow.
The deployer can publish images in the staging registry and update the staging
service after the owner provisions it. Its service-level grant permits only
`run.services.get` and `run.services.update`. Check invocation denial for
both the runtime and deployer, including inherited roles. The runtime can
write Monitoring metrics and replace objects only in the
dedicated synthetic aggregate bucket. The deployer can change code that runs
as the runtime, so approve the workflow and inspect the actual revision,
service account, IAM policy, scaling and image digest before sending data.
The tester can invoke staging. The viewer role can read Monitoring. A
digest-pinned staging image and approved tester activate the authenticated
synthetic service. There is no production service or production writer.

Staging creates a separate regional `<project>-telemetry-synthetic` bucket.
Use a single approved region, for example `us-central1`. Uniform access and
public access prevention are enabled. Object generation preconditions protect
concurrent updates. Soft delete is disabled and a two-day lifecycle rule
requests asynchronous cleanup. Verify actual deletion, inherited policies and
any replication separately. This bucket must only contain synthetic hourly
aggregates. Production provisions neither a bucket nor an ingestion identity.

The staged service scales from zero to one instance, with four concurrent
requests and a five-second timeout. Request byte limits and aggregate quotas
belong to #946. The configured budget sends alerts at 50%, 80% and 100% of the
approved amount. Set `notification_channels` to approved Monitoring email
channel resource names in the same project to supplement the default IAM
recipients. Test notification delivery. Budget alerts do not stop spending.
Before live validation, the owner should configure and verify
the eligible [Cloud Run spend cap](https://docs.cloud.google.com/billing/docs/how-to/budgets-spend-caps)
alongside the budget. Enforcement uses estimated usage and fixed resources can
still incur charges. Require owner evidence of a hard cap and automatic
shutdown before staging exit. Mock plans cannot establish enforcement.

Terraform sets the Cloud Run maximum to one instance for the service and
for each revision. Verify both settings after rollback because traffic can
split across revisions. [Cloud Run can briefly exceed the configured maximum](https://docs.cloud.google.com/run/docs/configuring/max-instances)
during traffic spikes. Allow for extra capacity and cost.

For emergency shutdown, set `staging_access_suspended = true` in the private
staging variables. Keep the image, tester and any deployment principal in place.
Review and apply the plan removing the managed invoker, revision update,
act-as, federation and publisher grants. Check inherited and unmanaged access
separately. IAM changes can take time to propagate, so an empty service policy
alone cannot confirm denial. Verify that the tester receives HTTP 403
while the service still exists and the deployer cannot update it. If access
persists, proceed immediately to shutdown and investigate the remaining access.
With suspension still set, unset the staging image and tester and apply the
plan removing the service.
Verify that the service no longer exists and the staging writer grants to
Monitoring and the bucket are removed.
Retain the private bucket for independent inspection and verify cleanup. To roll back a candidate,
restore the last reviewed image digest and tester under suspension. Verify
denial first. Clear suspension only after reviewing all grants the plan restores,
including deployment access, then repeat the staging checks.

For independent staging evidence, use unique synthetic markers in rejected
bodies and exercise accepted, rejected, unauthorized and oversized traffic
from a synthetic client. Inspect retained entries in every project, folder and
organization sink and destination, including request logs, audit logs and any
intercepting routes. Cloud Run processes request metadata at transport time.
The project excludes Cloud Run revision logs from its default sink. Review
inherited routing and provider processing before relying on this exclusion.
[Cloud Run request logs](https://docs.cloud.google.com/run/docs/logging).
[Cloud Logging routing](https://docs.cloud.google.com/logging/docs/routing/overview).

**Production NO-GO.** Cloud Monitoring retains user-defined metric time
series for 24 months, and its API cannot delete individual time series on a
90-day schedule. The approved 90-day aggregate retention therefore requires
a privacy-approved backend or policy change before any user-derived data is
written to Monitoring. The synthetic staging project can verify structure,
write and read permissions, and canary handling. It still requires authorized
deployment and an independent retained-data inspection.
[Cloud Monitoring retention and deletion](https://docs.cloud.google.com/monitoring/compliance/data-at-rest).

## Known limitations

- Shared runtime and MCP OpenTelemetry instrumentation (#941) is implemented for `off` and loopback `local` modes only; the [local Grafana stack](../getting-started.md#optional-local-opentelemetry-metrics) (#942) provides a loopback-only metrics pipeline. The CLI consent controls (#944) persist a policy-versioned preference. GCP infrastructure and production activation are tracked in #945–#947.
- Aggregate metrics cannot measure unique users, retention, or per-user workflows by design.
- Anonymous public HTTPS ingestion cannot cryptographically prevent a determined third party from submitting schema-valid synthetic counts; ingestion rate limits, budget caps, and anomaly review mitigate abuse without introducing client identity tracking.
