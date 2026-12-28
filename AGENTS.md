# Framekit Contribution Instructions

## Repository shape

- `packages/runtime` contains editor-independent domain types, context, diff,
  editing, and verification logic.
- `apps/mcp-server` contains the MCP transport and tool definitions only.
- `adapters/final-cut/typescript` contains the Node-side Final Cut adapters.
- `adapters/final-cut/swift-bridge` contains the macOS Workflow Extension.
- `packages/testkit` contains deterministic in-memory editors and analyzer
  fixtures.

Keep dependencies flowing toward the runtime contracts. The runtime must not
import MCP SDK modules or Final Cut adapter modules.

## Required validation

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run test
pnpm run check:boundaries
pnpm run check:docs
```

The maintained documentation is [indexed in `docs/README.md`](docs/README.md):
[architecture](docs/architecture.md), [getting started](docs/getting-started.md),
[testing](docs/testing.md), and [release](docs/release.md).

For native changes, also run:

```sh
pnpm run xcode:check
xcodebuild -project adapters/final-cut/swift-bridge/FinalCutWorkflowExtension/FramekitFinalCutWorkflow.xcodeproj -list
```

## Change boundaries

- Preserve the MCP tool contract unless the change explicitly updates its
  documentation and tests.
- Keep `playheadTime` and related timeline terminology when referring to the
  editor concept; use `Framekit` for product branding.
- Use `FRAMEKIT_EDITOR`, `FRAMEKIT_FCPXML_PATH`, and
  `FRAMEKIT_FINAL_CUT_SOCKET` for runtime configuration.
- Update documentation only when user-facing setup or commands, supported
  public MCP behavior, production architecture/capability boundaries, or the
  release process change. Internal refactors, tests, and fixes with unchanged
  external behavior do not require documentation edits.
- Record implementation rationale in issues, pull requests, reviews, and tests;
  do not add ADRs or one-off feature documents.
- Do not commit `node_modules`, `dist`, credentials, private media, raw crash
  dumps, or user-specific local paths.

## Documentation development policy

Follow the maintainer-approved code-first documentation initiative in
[#1049](https://github.com/morshoto/framekit/issues/1049).

- Keep one authoritative source for each publicly documented technical fact.
  Prefer existing runtime definitions, tool schemas, CLI commands, manifests,
  configuration, error/recovery and capability policies, boundary rules, and
  verified test/release evidence. Add only necessary typed metadata or
  localized descriptions at the owning definition; do not duplicate facts
  in a documentation-only registry.
- Do not manually edit generated reference output. Update its authoritative
  inputs and tests instead. Until build-time generation is migrated, run the
  existing reference generator when its inputs change and commit its required
  output. The target state is automatic generation from a clean checkout,
  with generated reference outputs excluded from source control.
- Generate reference content deterministically from public-safe, local inputs
  and controlled fixtures; no LLM, live Final Cut operation, user data,
  credentials, external provider, or mutable machine state may be required.
  Reuse the existing generator and avoid new frameworks without demonstrated
  need.
- Share technical values across English and Japanese. Maintain only necessary
  localized prose and authored tutorials, guides, and explanations; reference
  source-derived facts and executable examples instead of repeating them.
  Preserve existing routes, anchors, search and machine-readable docs.
- Never infer supported native behavior from a registered tool, generated
  FCPXML, or fixture test. Publish capability and recovery claims only within
  their documented prerequisites and verified evidence scope; explicitly
  label unknown or unavailable states. Do not change safety or public
  contracts merely to simplify documentation.
- Validate source coverage, schema and locale parity, deterministic generation,
  and site/export compatibility in CI as each reference is migrated. The
  existing required validation and root documentation restrictions remain
  in force; migration does not waive any release or native QA gate.

## Pull request workflow

Create agent-authored PRs as Draft by default. Mark Ready for review after implementation and fast CI; CodeQL runs at that point.

## Testing guidance

Prefer deterministic fixtures for runtime and MCP tests. Native Final Cut
validation is a separate macOS concern; do not weaken the runtime contract or
invent timeline data when the native bridge reports a capability as
unavailable.
