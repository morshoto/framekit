import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { analyzeWorkspaceBoundaries } from "../../../scripts/boundary-policy.mjs";

const packages = [
  { id: "runtime", name: "@fixture/runtime", root: "packages/runtime", manifest: "packages/runtime/package.json" },
  { id: "adapter", name: "@fixture/adapter", root: "adapters/native", manifest: "adapters/native/package.json" },
  { id: "server", name: "@fixture/server", root: "apps/server", manifest: "apps/server/package.json" },
];

const policy = {
  allowedDependencies: {
    runtime: [],
    adapter: ["runtime"],
    server: ["runtime", "adapter"],
  },
  allowedExternalDependencies: {
    runtime: [],
    adapter: [],
    server: [],
  },
  productionEntrypoints: ["apps/server/src/index.ts"],
  experimentalModules: ["adapters/native/src/experimental.ts"],
  exceptions: [],
};

test("resolves TypeScript aliases and relative imports into package-owned graph edges", async (t) => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.rootDir, { recursive: true, force: true }));

  const result = await analyzeWorkspaceBoundaries({ ...fixture, packages, policy });

  assert.deepEqual(result.violations, []);
  assert.ok(result.edges.some((edge) => edge.source === "adapters/native/src/index.ts"
    && edge.target === "packages/runtime/src/index.ts"
    && edge.specifier === "@fixture/runtime"));
  assert.ok(result.edges.some((edge) => edge.source === "adapters/native/src/index.ts"
    && edge.target === "adapters/native/src/value.ts"
    && edge.specifier === "./value.js"));
});

test("resolves inherited TypeScript aliases for type-only imports", async (t) => {
  const paths = {
    "@fixture/runtime": ["./packages/runtime/src/index.ts"],
    "@fixture/adapter": ["./adapters/native/src/index.ts"],
    "@fixture/server": ["./apps/server/src/index.ts"],
    "@private/*": ["./adapters/native/src/*"],
  };
  const fixture = await createFixture({
    "tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json" }),
    "tsconfig.base.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths } }),
    "packages/runtime/src/index.ts": 'import type { Secret } from "@private/private"; export type RuntimeShape = Secret; export const runtimeValue = 1;',
    "adapters/native/src/private.ts": "export interface Secret { value: string }",
  });
  t.after(() => rm(fixture.rootDir, { recursive: true, force: true }));
  const result = await analyzeWorkspaceBoundaries({ ...fixture, packages, policy });
  assertViolation(result, "unexported-entrypoint");
});

test("child TypeScript paths replace inherited mappings", async (t) => {
  const fixture = await createFixture({
    "tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json", compilerOptions: { baseUrl: ".", paths: {
      "@fixture/runtime": ["./packages/runtime/src/index.ts"],
      "@fixture/adapter": ["./adapters/native/src/index.ts"],
      "@fixture/server": ["./apps/server/src/index.ts"],
    } } }),
    "tsconfig.base.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@old/*": ["./adapters/native/src/*"] } } }),
    "packages/runtime/src/index.ts": 'import type { Secret } from "@old/private"; export type RuntimeShape = Secret; export const runtimeValue = 1;',
    "adapters/native/src/private.ts": "export interface Secret { value: string }",
  });
  t.after(() => rm(fixture.rootDir, { recursive: true, force: true }));
  const result = await analyzeWorkspaceBoundaries({ ...fixture, packages, policy });
  assertViolation(result, "forbidden-external-dependency");
});

test("resolves paths without baseUrl relative to their nested declaring config", async (t) => {
  const fixture = await createFixture({
    "tsconfig.json": JSON.stringify({ extends: "./config/paths.json" }),
    "config/paths.json": JSON.stringify({ compilerOptions: { paths: {
      "@fixture/runtime": ["../packages/runtime/src/index.ts"],
      "@fixture/adapter": ["../adapters/native/src/private.ts"],
      "@fixture/server": ["../apps/server/src/index.ts"],
    } } }),
    "adapters/native/src/private.ts": "export interface Secret { value: string }",
    "apps/server/src/index.ts": 'import type { Secret } from "@fixture/adapter"; export type ServerShape = Secret;',
  });
  t.after(() => rm(fixture.rootDir, { recursive: true, force: true }));
  const result = await analyzeWorkspaceBoundaries({ ...fixture, packages, policy });
  assertViolation(result, "unexported-entrypoint");
});

test("rejects relative imports that cross package boundaries", async (t) => {
  const fixture = await createFixture({
    "packages/runtime/src/index.ts": 'import { nativeValue } from "../../../adapters/native/src/index.js"; export const runtimeValue = nativeValue;',
  });
  t.after(() => rm(fixture.rootDir, { recursive: true, force: true }));

  const result = await analyzeWorkspaceBoundaries({ ...fixture, packages, policy });

  assertViolation(result, "relative-cross-package");
});

test("rejects forbidden workspace dependencies reached through TypeScript aliases", async (t) => {
  const fixture = await createFixture({
    "packages/runtime/src/index.ts": 'import { nativeValue } from "@fixture/adapter"; export const runtimeValue = nativeValue;',
  });
  t.after(() => rm(fixture.rootDir, { recursive: true, force: true }));

  const result = await analyzeWorkspaceBoundaries({ ...fixture, packages, policy });

  assertViolation(result, "forbidden-dependency");
});

test("rejects source-level dependency cycles", async (t) => {
  const fixture = await createFixture({
    "packages/runtime/src/index.ts": 'import { cycleValue } from "./cycle.js"; export const runtimeValue = cycleValue;',
    "packages/runtime/src/cycle.ts": 'import { runtimeValue } from "./index.js"; export const cycleValue = runtimeValue;',
  });
  t.after(() => rm(fixture.rootDir, { recursive: true, force: true }));

  const result = await analyzeWorkspaceBoundaries({ ...fixture, packages, policy });

  assertViolation(result, "dependency-cycle");
});

test("rejects undeclared external packages", async (t) => {
  const fixture = await createFixture({
    "adapters/native/src/index.ts": 'import pad from "left-pad"; export const nativeValue = pad("x", 2);',
  });
  t.after(() => rm(fixture.rootDir, { recursive: true, force: true }));

  const result = await analyzeWorkspaceBoundaries({
    ...fixture,
    packages,
    policy: {
      ...policy,
      allowedExternalDependencies: { ...policy.allowedExternalDependencies, adapter: ["left-pad"] },
    },
  });

  assertViolation(result, "undeclared-dependency");
});

test("rejects external packages outside the owner's dependency matrix", async (t) => {
  const fixture = await createFixture({
    "packages/runtime/src/index.ts": 'import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"; export const runtimeValue = McpServer;',
  });
  t.after(() => rm(fixture.rootDir, { recursive: true, force: true }));

  const result = await analyzeWorkspaceBoundaries({ ...fixture, packages, policy });

  assertViolation(result, "forbidden-external-dependency");
});

test("requires workspace package imports to be declared directly", async (t) => {
  const fixture = await createFixture({
    "apps/server/package.json": packageManifest("@fixture/server", { "@fixture/runtime": "workspace:*" }),
  });
  t.after(() => rm(fixture.rootDir, { recursive: true, force: true }));

  const result = await analyzeWorkspaceBoundaries({ ...fixture, packages, policy });

  assertViolation(result, "undeclared-dependency");
});

test("rejects imports outside a workspace package public export map", async (t) => {
  const fixture = await createFixture({
    "apps/server/src/index.ts": 'import { internalValue } from "@fixture/adapter/private.js"; export { internalValue };',
  });
  t.after(() => rm(fixture.rootDir, { recursive: true, force: true }));

  const result = await analyzeWorkspaceBoundaries({ ...fixture, packages, policy });

  assertViolation(result, "unexported-entrypoint");
});

test("rejects private subpaths referenced only by types", async (t) => {
  for (const source of [
    'import type { InternalType } from "@fixture/adapter/private.js"; export type ServerInternalType = InternalType;',
    'export type { InternalType } from "@fixture/adapter/private.js";',
    'export type InternalType = import("@fixture/adapter/private.js").InternalType;',
    'import { type InternalType } from "@fixture/adapter/private.js"; export type ServerInternalType = InternalType;',
  ]) {
    const fixture = await createFixture({
      "adapters/native/src/private.ts": "export interface InternalType { value: string }",
      "apps/server/src/index.ts": source,
    });
    t.after(() => rm(fixture.rootDir, { recursive: true, force: true }));
    const result = await analyzeWorkspaceBoundaries({ ...fixture, packages, policy });
    assertViolation(result, "unexported-entrypoint");
  }
});

test("rejects forbidden dependencies referenced only by types", async (t) => {
  const fixture = await createFixture({
    "packages/runtime/src/index.ts": 'import type { NativeShape } from "@fixture/adapter"; export type RuntimeShape = NativeShape; export const runtimeValue = 1;',
  });
  t.after(() => rm(fixture.rootDir, { recursive: true, force: true }));

  const result = await analyzeWorkspaceBoundaries({ ...fixture, packages, policy });

  assertViolation(result, "forbidden-dependency");
});

test("rejects type-only relative imports across package boundaries", async (t) => {
  const fixture = await createFixture({
    "packages/runtime/src/index.ts": 'import type { NativeShape } from "../../../adapters/native/src/index.js"; export type RuntimeShape = NativeShape; export const runtimeValue = 1;',
  });
  t.after(() => rm(fixture.rootDir, { recursive: true, force: true }));

  const result = await analyzeWorkspaceBoundaries({ ...fixture, packages, policy });

  assertViolation(result, "relative-cross-package");
  assertViolation(result, "forbidden-dependency");
});

test("type-only edges do not become production runtime reachability", async (t) => {
  const fixture = await createFixture({
    "adapters/native/package.json": JSON.stringify({
      name: "@fixture/adapter",
      private: true,
      type: "module",
      exports: { ".": "./src/index.ts", "./experimental": "./src/experimental.ts" },
      dependencies: { "@fixture/runtime": "workspace:*" },
    }),
    "adapters/native/src/experimental.ts": "export interface ExperimentalShape { value: string }",
    "apps/server/src/index.ts": 'import type { ExperimentalShape } from "@fixture/adapter/experimental"; export type ServerShape = ExperimentalShape;',
  });
  t.after(() => rm(fixture.rootDir, { recursive: true, force: true }));

  const result = await analyzeWorkspaceBoundaries({ ...fixture, packages, policy });

  assert.deepEqual(result.violations, []);
  assert.ok(result.edges.some((edge) => edge.target === "adapters/native/src/experimental.ts"));
});

test("resolves every wildcard in a package export target", async (t) => {
  const fixture = await createFixture({
    "packages/runtime/package.json": JSON.stringify({
      name: "@fixture/runtime",
      private: true,
      type: "module",
      exports: { ".": "./src/index.ts", "./features/*": "./src/features/*/index-*.ts" },
    }),
    "packages/runtime/src/features/example/index-example.ts": "export const feature = 1;",
    "apps/server/src/index.ts": 'import { feature } from "@fixture/runtime/features/example"; export const serverValue = feature;',
  });
  t.after(() => rm(fixture.rootDir, { recursive: true, force: true }));

  const result = await analyzeWorkspaceBoundaries({ ...fixture, packages, policy });

  assert.deepEqual(result.violations, []);
  assert.ok(result.edges.some((edge) => edge.target === "packages/runtime/src/features/example/index-example.ts"));
});

test("treats dollar sequences in wildcard captures as literal paths", async (t) => {
  const fixture = await createFixture({
    "tsconfig.json": JSON.stringify({
      compilerOptions: { baseUrl: ".", paths: {
        "@fixture/runtime": ["./packages/runtime/src/index.ts"],
        "@fixture/runtime/features/*": ["./packages/runtime/src/features/*/index.ts"],
        "@fixture/adapter": ["./adapters/native/src/index.ts"],
      } },
    }),
    "packages/runtime/package.json": JSON.stringify({
      name: "@fixture/runtime",
      private: true,
      type: "module",
      exports: { ".": "./src/index.ts", "./features/*": "./src/features/*/index.ts" },
    }),
    "packages/runtime/src/features/name$&/index.ts": "export const feature = 1;",
    "apps/server/src/index.ts": 'import { feature } from "@fixture/runtime/features/name$&"; export const serverValue = feature;',
  });
  t.after(() => rm(fixture.rootDir, { recursive: true, force: true }));

  const result = await analyzeWorkspaceBoundaries({ ...fixture, packages, policy });

  assert.deepEqual(result.violations, []);
  assert.ok(result.edges.some((edge) => edge.target === "packages/runtime/src/features/name$&/index.ts"));
});

test("rejects experimental native modules in default production reachability", async (t) => {
  const fixture = await createFixture({
    "adapters/native/src/index.ts": 'export * from "./experimental.js"; export const nativeValue = true;',
    "adapters/native/src/experimental.ts": "export const experimentalNativeValue = true;",
  });
  t.after(() => rm(fixture.rootDir, { recursive: true, force: true }));

  const result = await analyzeWorkspaceBoundaries({ ...fixture, packages, policy });

  assertViolation(result, "experimental-production-import");
});

test("keeps the package-boundary gate in pull request CI", async () => {
  const action = await readFile(new URL("../../../.github/action/lint-static/action.yml", import.meta.url), "utf8");
  assert.match(action, /Package boundary checks[\s\S]*?run: pnpm run check:boundaries/);
});

function assertViolation(result: { violations: Array<{ code: string }> }, code: string): void {
  assert.ok(result.violations.some((violation) => violation.code === code), `expected ${code}; got ${JSON.stringify(result.violations)}`);
}

async function createFixture(overrides: Record<string, string> = {}): Promise<{ rootDir: string }> {
  const rootDir = await mkdtemp(join(os.tmpdir(), "framekit-boundary-fixture-"));
  const files: Record<string, string> = {
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        baseUrl: ".",
        paths: {
          "@fixture/runtime": ["./packages/runtime/src/index.ts"],
          "@fixture/adapter": ["./adapters/native/src/index.ts"],
          "@fixture/server": ["./apps/server/src/index.ts"],
        },
      },
    }),
    "packages/runtime/package.json": packageManifest("@fixture/runtime", {}),
    "packages/runtime/src/index.ts": "export const runtimeValue = 1;",
    "adapters/native/package.json": packageManifest("@fixture/adapter", { "@fixture/runtime": "workspace:*" }),
    "adapters/native/src/index.ts": 'import { runtimeValue } from "@fixture/runtime"; import { localValue } from "./value.js"; export const nativeValue = runtimeValue + localValue;',
    "adapters/native/src/value.ts": "export const localValue = 1;",
    "apps/server/package.json": packageManifest("@fixture/server", {
      "@fixture/runtime": "workspace:*",
      "@fixture/adapter": "workspace:*",
    }),
    "apps/server/src/index.ts": 'import { runtimeValue } from "@fixture/runtime"; import { nativeValue } from "@fixture/adapter"; export const serverValue = runtimeValue + nativeValue;',
    ...overrides,
  };
  for (const [relativePath, contents] of Object.entries(files)) {
    const filePath = join(rootDir, relativePath);
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, contents, "utf8");
  }
  return { rootDir };
}

function packageManifest(name: string, dependencies: Record<string, string>): string {
  return JSON.stringify({
    name,
    private: true,
    type: "module",
    exports: { ".": { types: "./src/index.ts", import: "./src/index.ts" } },
    dependencies,
  });
}

test("production entrypoints cannot reach SQLite research providers", async () => {
  const { FRAMEKIT_PACKAGES, FRAMEKIT_BOUNDARY_POLICY } = await import("../../../scripts/boundary-policy.mjs");
  for (const name of ["sqlite-inspection.ts", "sqlite-wal-observation.ts"]) {
    assert.ok(FRAMEKIT_BOUNDARY_POLICY.experimentalModules.includes(`adapters/final-cut/typescript/src/${name}`));
  }
  const result = await analyzeWorkspaceBoundaries({
    rootDir: process.cwd(), packages: FRAMEKIT_PACKAGES, policy: FRAMEKIT_BOUNDARY_POLICY,
  });
  assert.deepEqual(result.violations.filter((item) => item.code === "experimental-production-import"), []);
});

test("SQLite research providers require the experimental entrypoint", async () => {
  const regular = await import("@framekit/final-cut");
  const experimental = await import("@framekit/final-cut/experimental");
  assert.equal("FinalCutSqliteInspectionProvider" in regular, false);
  assert.equal("FinalCutSqliteWalObservationProvider" in regular, false);
  assert.equal(typeof experimental.FinalCutSqliteInspectionProvider, "function");
  assert.equal(typeof experimental.FinalCutSqliteWalObservationProvider, "function");
});

for (const statement of [
  'export { localValue } from "./native-control.js";',
  'export type { NativeControl } from "./native-control.js";',
]) {
  test(`document import restrictions reject transitive native reachability: ${statement}`, async (t) => {
    const fixture = await createFixture({
      "adapters/native/src/value.ts": statement + (statement.startsWith("export type") ? " export const localValue = 1;" : ""),
      "adapters/native/src/native-control.ts": "export const localValue = 1; export interface NativeControl { active: boolean }",
    });
    t.after(() => rm(fixture.rootDir, { recursive: true, force: true }));
    const result = await analyzeWorkspaceBoundaries({ ...fixture, packages, policy: {
      ...policy,
      restrictedReachability: [{
        entrypoints: ["apps/server/src/index.ts"],
        targetPackage: "adapter",
        allowedModules: ["adapters/native/src/index.ts", "adapters/native/src/value.ts"],
      }],
    } });
    assertViolation(result, "forbidden-reachable-module");
  });
}

test("document entrypoint preserves existing compiler and parser exports without native controls", async () => {
  const documents = await import("@framekit/final-cut/fcpxml");
  const existing = await import("@framekit/final-cut");
  assert.equal(documents.FcpxmlDocumentAdapter, existing.FcpxmlDocumentAdapter);
  assert.equal(documents.compileTimelineIrToFcpxml, existing.compileTimelineIrToFcpxml);
  assert.equal(documents.resolveMediaSource, existing.resolveMediaSource);
  assert.equal("FinalCutConnectionManager" in documents, false);
  assert.equal("FinalCutLiveAdapter" in documents, false);
});

test("the standalone SDK cannot import private runtime types", async t => {
  const { FRAMEKIT_PACKAGES, FRAMEKIT_BOUNDARY_POLICY } = await import("../../../scripts/boundary-policy.mjs");
  const sdk = FRAMEKIT_PACKAGES.find(pkg => pkg.root === "packages/sdk");
  assert.ok(sdk);
  assert.deepEqual(FRAMEKIT_BOUNDARY_POLICY.allowedDependencies.sdk, []);
  const fixture = await createFixture({
    "packages/sdk/package.json": packageManifest("@morshoto/framekit-sdk", {}),
    "packages/sdk/src/index.ts": 'export type { TimelineIr } from "../../runtime/src/index.js";',
  });
  t.after(() => rm(fixture.rootDir, { recursive: true, force: true }));
  const result = await analyzeWorkspaceBoundaries({
    ...fixture, packages: [...packages, sdk],
    policy: { ...policy, allowedDependencies: {
      ...policy.allowedDependencies, sdk: FRAMEKIT_BOUNDARY_POLICY.allowedDependencies.sdk,
    } },
  });
  assert.deepEqual(result.violations.filter(item => item.code === "forbidden-dependency")
    .map(item => item.source), ["packages/sdk/src/index.ts"]);
});
