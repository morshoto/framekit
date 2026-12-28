import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { collectDevDoctorReport } from "../../apps/cli/src/dev-doctor.js";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const posixSupportFixture = { skip: process.platform === "win32" && "Requires POSIX file modes, symlinks, or PATH behavior" };
const posixProbeFixture = { skip: process.platform === "win32" && "Requires POSIX shell, symlink, or signal behavior" };
const homeDirectory = join(tmpdir(), "framekit-dev-doctor-home");

function checkNamed(report: Awaited<ReturnType<typeof collectDevDoctorReport>>, name: string) {
  const check = report.checks.find((entry) => entry.name === name);
  assert.ok(check, `expected a ${name} diagnostic`);
  return check;
}

test("fixture doctor checks contributor tools and writable paths without native requirements", async () => {
  const commands: string[] = [];
  const checkedPaths: string[] = [];
  const report = await collectDevDoctorReport({
    profile: "fixture",
    rootDirectory: repositoryRoot,
    environment: {
      HOME: homeDirectory,
      FRAMEKIT_STATE_DIR: join(homeDirectory, ".framekit-state"),
      XDG_CACHE_HOME: join(homeDirectory, ".cache"),
    },
    homeDirectory,
    nodeVersion: "v22.23.5",
    platform: "linux",
    runCommand: async (command) => {
      commands.push(command);
      if (command === "pnpm") return "12.18.0";
      throw new Error("not installed");
    },
    isPathWritable: async (path) => {
      checkedPaths.push(path);
      return true;
    },
  });

  assert.equal(report.profile, "fixture");
  assert.equal(report.ready, true);
  assert.equal(checkNamed(report, "Node.js").status, "pass");
  assert.equal(checkNamed(report, "pnpm").status, "pass");
  assert.equal(checkNamed(report, "FFmpeg").requirement, "optional");
  assert.equal(checkNamed(report, "ffprobe").requirement, "optional");
  assert.equal(checkNamed(report, "SQLite").requirement, "optional");
  assert.deepEqual(checkedPaths, [
    join(homeDirectory, ".framekit-state"),
    join(homeDirectory, ".cache"),
  ]);
  assert.ok(!commands.includes("xcodebuild"));
  assert.ok(!commands.includes("Final Cut Pro"));
});

test("headless doctor reports missing render prerequisites with actionable messages", async () => {
  const commands: string[] = [];
  const report = await collectDevDoctorReport({
    profile: "headless",
    rootDirectory: repositoryRoot,
    environment: { HOME: homeDirectory },
    homeDirectory,
    nodeVersion: "v22.23.5",
    platform: "linux",
    runCommand: async (command) => {
      commands.push(command);
      if (command === "pnpm") return "12.18.0";
      if (command === "ffprobe") return "ffprobe version 7.1";
      throw new Error("not installed");
    },
    isPathWritable: async () => true,
  });

  assert.equal(report.ready, false);
  assert.equal(checkNamed(report, "FFmpeg").status, "fail");
  assert.match(checkNamed(report, "FFmpeg").message, /install|nix develop/i);
  assert.equal(checkNamed(report, "ffprobe").status, "pass");
  assert.equal(checkNamed(report, "SQLite").status, "fail");
  assert.ok(commands.includes("ffmpeg"));
  assert.ok(commands.includes("sqlite3"));
});

test("doctor reports unwritable state and cache paths with override guidance", async () => {
  const report = await collectDevDoctorReport({
    profile: "fixture",
    rootDirectory: repositoryRoot,
    environment: { HOME: homeDirectory },
    homeDirectory,
    nodeVersion: "v22.23.5",
    runCommand: async (command) => {
      if (command === "pnpm") return "12.18.0";
      throw new Error("not installed");
    },
    isPathWritable: async () => false,
  });

  assert.equal(report.ready, false);
  assert.match(checkNamed(report, "State directory").message, /FRAMEKIT_STATE_DIR/);
  assert.match(checkNamed(report, "Cache directory").message, /XDG_CACHE_HOME/);
});

test("doctor checks missing state and cache paths without creating them", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "framekit-doctor-paths-"));
  const statePath = join(temporaryDirectory, "future-state");
  const cachePath = join(temporaryDirectory, "future-cache");
  try {
    const report = await collectDevDoctorReport({
      profile: "fixture",
      rootDirectory: repositoryRoot,
      environment: { HOME: temporaryDirectory, FRAMEKIT_STATE_DIR: statePath, XDG_CACHE_HOME: cachePath },
      homeDirectory: temporaryDirectory,
      nodeVersion: "v22.23.5",
      runCommand: async (command) => {
        if (command === "pnpm") return "12.18.0";
        throw new Error("not installed");
      },
    });

    assert.equal(report.ready, true);
    assert.deepEqual(await readdir(temporaryDirectory), []);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test("native doctor checks Xcode only for the native profile", async () => {
  const commands: string[] = [];
  const report = await collectDevDoctorReport({
    profile: "native",
    rootDirectory: repositoryRoot,
    environment: { HOME: homeDirectory },
    homeDirectory,
    nodeVersion: "v22.23.5",
    platform: "darwin",
    runCommand: async (command) => {
      commands.push(command);
      if (command === "pnpm") return "12.18.0";
      if (command === "ffmpeg" || command === "ffprobe" || command === "sqlite3" || command === "xcodebuild") return "available";
      throw new Error("not installed");
    },
    isPathWritable: async () => true,
  });

  assert.equal(report.ready, true);
  assert.equal(checkNamed(report, "Xcode").status, "pass");
  assert.ok(commands.includes("xcodebuild"));
});

test("CLI exposes fixture doctor JSON without requiring native tools", () => {
  const result = spawnSync(process.execPath, [
    "--import", "tsx",
    "apps/cli/src/main.ts",
    "doctor", "dev", "--profile", "fixture", "--json",
  ], {
    cwd: repositoryRoot,
    env: process.env,
    encoding: "utf8",
  });

  assert.equal(result.error, undefined);
  const report = JSON.parse(result.stdout) as Awaited<ReturnType<typeof collectDevDoctorReport>>;
  assert.equal(report.profile, "fixture");
  const unavailableRequiredChecks = report.checks.filter((check) => check.requirement === "required" && check.status !== "pass");
  assert.equal(report.ready, unavailableRequiredChecks.length === 0);
  assert.equal(result.status, report.ready ? 0 : 1, result.stderr);
  assert.equal(checkNamed(report, "Node.js").requirement, "required");
  assert.equal(checkNamed(report, "pnpm").requirement, "required");
  assert.ok(!report.checks.some((check) => check.name === "Xcode"));
});

test("CI exercises the Linux Nix fixture bootstrap and stdio smoke", async () => {
  const [workflow, nixReadme, packageJsonText] = await Promise.all([
    readFile(join(repositoryRoot, ".github/workflows/ci.yml"), "utf8"),
    readFile(join(repositoryRoot, "nix/README.md"), "utf8"),
    readFile(join(repositoryRoot, "package.json"), "utf8"),
  ]);
  const packageJson = JSON.parse(packageJsonText) as { scripts?: Record<string, string> };

  assert.match(workflow, /Linux Nix fixture bootstrap/);
  assert.match(workflow, /nix develop \.\/nix/);
  assert.match(workflow, /doctor dev --profile fixture/);
  assert.doesNotMatch(workflow, /pnpm run test:fixtures/);
  assert.match(workflow, /validation-level: deterministic/);
  assert.match(workflow, /pnpm run smoke:fixture-mcp/);
  assert.equal(packageJson.scripts?.["smoke:fixture-mcp"], "node scripts/fixture-mcp-smoke.mjs");
  assert.match(nixReadme, /pnpm install --frozen-lockfile/);
  assert.match(nixReadme, /pnpm run test:fixtures/);
  assert.match(nixReadme, /pnpm run smoke:fixture-mcp/);
});

test("consumer doctor rejects dangling state links and accepts directory links", posixProbeFixture, async () => {
  const { mkdir, symlink } = await import("node:fs/promises");
  const home = await mkdtemp(join(tmpdir(), "framekit-doctor-link-"));
  try {
    const target = join(home, "target");
    const link = join(home, "state-link");
    await symlink(target, link, "dir");
    const run = (path: string) => spawnSync(process.execPath, ["bin/framekit.mjs", "doctor", "runtime", "--json"], {
      cwd: repositoryRoot, env: { HOME: home, PATH: home, FRAMEKIT_STATE_DIR: path }, encoding: "utf8", timeout: 6_000,
    });
    const stateCode = (result: ReturnType<typeof run>) =>
      JSON.parse(result.stdout).checks.find((check: { id: string }) => check.id === "state-directory").code;
    assert.equal(stateCode(run(link)), "STATE_DIRECTORY_UNAVAILABLE");
    assert.equal(stateCode(run(join(link, "subdirectory"))), "STATE_DIRECTORY_UNAVAILABLE");
    await mkdir(target);
    assert.equal(stateCode(run(link)), "STATE_DIRECTORY_OK");
    assert.deepEqual(await readdir(target), []);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("consumer doctor probes the configured render executables", posixProbeFixture, async () => {
  const { writeFile } = await import("node:fs/promises");
  const home = await mkdtemp(join(tmpdir(), "framekit-private-bin-"));
  try {
    for (const file of ["configured-encoder", "configured-probe"]) {
      await writeFile(join(home, file), "#!/bin/sh\n[ \"$1\" = -version ]\n", { mode: 0o755 });
    }
    const result = spawnSync(process.execPath, ["bin/framekit.mjs", "doctor", "runtime", "--json"], {
      cwd: repositoryRoot, env: {
        HOME: home, PATH: home, FFMPEG_BIN: join(home, "configured-encoder"), FFPROBE_BIN: join(home, "configured-probe"),
      }, encoding: "utf8", timeout: 6_000,
    });
    const { checks } = JSON.parse(result.stdout);
    for (const code of ["FFMPEG_OK", "FFPROBE_OK"]) {
      assert.ok(checks.some((check: { code: string }) => check.code === code), code);
    }
    assert.ok(!result.stdout.includes(home));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("consumer doctor reports prerequisites without creating state or exposing paths", async () => {
  const home = await mkdtemp(join(tmpdir(), "private-consumer-home-"));
  try {
    const result = spawnSync(process.execPath, ["bin/framekit.mjs", "doctor", "runtime", "--json"], {
      cwd: repositoryRoot,
      env: { HOME: home, PATH: home, FRAMEKIT_STATE_DIR: join(home, "new-state") },
      encoding: "utf8",
      timeout: 8_000,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stdout);
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.ready, false);
    for (const code of ["FFMPEG_UNAVAILABLE", "FFPROBE_UNAVAILABLE"]) {
      assert.ok(report.checks.some((check: { code: string; required: boolean; remedy: string }) =>
        check.code === code && check.required && check.remedy.includes("PATH")));
    }
    assert.ok(!result.stdout.includes(home));
    assert.deepEqual(await readdir(home), []);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("consumer doctor qualifies matched media releases without disclosing version banners", posixProbeFixture, async t => {
  const { chmod, writeFile } = await import("node:fs/promises");
  const home = await mkdtemp(join(tmpdir(), "private-doctor-release-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const tool = (name: string, banner: string) => writeFile(join(home, name),
    `#!/bin/sh\n[ "$1" = -version ] || exit 1\nprintf '%s\\n' '${banner}' 'private-build-options'\n`, { mode: 0o755 });
  const inspect = (expected: number, overrides: Record<string, string> = {}) => {
    const result = spawnSync(process.execPath, ["bin/framekit.mjs", "doctor", "runtime", "--json"], {
      cwd: repositoryRoot, env: { HOME: home, PATH: home, ...overrides }, encoding: "utf8", timeout: 8000,
    });
    assert.equal(result.status, expected, result.stdout);
    assert.doesNotMatch(result.stdout + result.stderr, /private-|secret/);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ready, expected === 0);
    return Object.fromEntries(report.checks.map((item: { id: string }) => [item.id, item]));
  };
  await tool("ffmpeg", "ffmpeg version 8.0.1-3ubuntu2 Copyright");
  await tool("ffprobe", "ffprobe version 8.0.1-3ubuntu2 Copyright");
  const checks = inspect(0);
  const human = spawnSync(process.execPath, ["bin/framekit.mjs", "doctor", "runtime"], {
    cwd: repositoryRoot, env: { HOME: home, PATH: home }, encoding: "utf8", timeout: 8000,
  });
  assert.equal(human.status, 0);
  assert.match(human.stdout, /ffmpeg .*PATH 8\.0\.1/);
  assert.match(human.stdout, /silentVisual requires visual/);
  assert.doesNotMatch(human.stdout, /private-|secret/);
  assert.equal(checks.ffmpeg.version, "8.0.1");
  assert.equal(checks.ffmpeg.lookup, "PATH");
  assert.equal(checks["media-tool-pair"].code, "MEDIA_TOOL_PAIR_OK");
  assert.equal(checks["media-tool-pair"].architecture, process.arch);
  assert.deepEqual(checks["media-tool-pair"].supportedMajors, [8, 9]);
  await tool("ffprobe", "ffprobe version 8.0.2");
  assert.equal(inspect(1)["media-tool-pair"].code, "MEDIA_TOOL_VERSION_MISMATCH");
  await tool("ffprobe", "ffmpeg version 8.0.1");
  assert.equal(inspect(1)["media-tool-pair"].code, "MEDIA_TOOL_VERSION_UNKNOWN");
  await tool("ffprobe", "ffprobe version 8.0.1secret");
  assert.equal(inspect(1)["media-tool-pair"].code, "MEDIA_TOOL_VERSION_UNKNOWN");
  for (const name of ["ffmpeg", "ffprobe"]) await tool(name, name + " version 7.1");
  assert.equal(inspect(1)["media-tool-pair"].code, "MEDIA_TOOL_VERSION_UNSUPPORTED");
  await chmod(join(home, "ffmpeg"), 0o644);
  assert.equal(inspect(1).ffmpeg.code, "FFMPEG_PERMISSION_DENIED");
  const missing = inspect(1, { FFPROBE_BIN: join(home, "secret-missing") });
  assert.equal(missing.ffprobe.lookup, "override");
  assert.equal(missing.ffprobe.code, "FFPROBE_UNAVAILABLE");
  assert.equal(missing["media-tool-pair"].code, "MEDIA_TOOL_PAIR_UNAVAILABLE");
});

test("consumer doctor times out a nonresponsive version probe and discards its output", posixProbeFixture, async () => {
  const { writeFile } = await import("node:fs/promises");
  const home = await mkdtemp(join(tmpdir(), "framekit-consumer-probe-"));
  try {
    await writeFile(join(home, "ffmpeg"), [
      "#!/bin/sh", "trap '' TERM", "printf 'private-probe-output'",
      '(/bin/sleep 2; printf "survived" > "$HOME/mock-probe-survived") &', "wait", "",
    ].join("\n"), { mode: 0o755 });
    await writeFile(join(home, "ffprobe"), "#!/bin/sh\n[ \"$1\" = -version ]\n", { mode: 0o755 });
    const result = spawnSync(process.execPath, ["bin/framekit.mjs", "doctor", "runtime", "--json"], {
      cwd: repositoryRoot, env: { HOME: home, PATH: home }, encoding: "utf8", timeout: 6_000,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    const checks = JSON.parse(result.stdout).checks;
    assert.equal(checks.find((check: { id: string }) => check.id === "ffmpeg").code, "FFMPEG_TIMEOUT");
    assert.equal(checks.find((check: { id: string }) => check.id === "ffprobe").status, "pass");
    assert.ok(!/private-probe-output/.test(result.stdout + result.stderr));
    await new Promise(resolve => setTimeout(resolve, 1_200));
    assert.deepEqual((await readdir(home)).sort(), ["ffmpeg", "ffprobe"], "the probe descendant must not reach its delayed write");

    await writeFile(join(home, "ffmpeg"), [
      "#!/bin/sh", '(/bin/sleep 1; printf "survived" > "$HOME/mock-probe-survived") &', "exit 0", "",
    ].join("\n"), { mode: 0o755 });
    const detached = spawnSync(process.execPath, ["bin/framekit.mjs", "doctor", "runtime", "--json"], {
      cwd: repositoryRoot, env: { HOME: home, PATH: home }, encoding: "utf8", timeout: 6_000,
    });
    await new Promise(resolve => setTimeout(resolve, 1_200));
    const detachedChecks = JSON.parse(detached.stdout).checks;
    assert.equal(detachedChecks.find((check: { id: string }) => check.id === "ffmpeg").code, "FFMPEG_UNAVAILABLE");
    assert.deepEqual((await readdir(home)).sort(), ["ffmpeg", "ffprobe"], "exiting wrappers must not leave descendants running");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("interrupting the consumer doctor stops its version probes", posixProbeFixture, async () => {
  const { writeFile } = await import("node:fs/promises");
  const home = await mkdtemp(join(tmpdir(), "framekit-interrupted-probe-"));
  try {
    await writeFile(join(home, "ffmpeg"), [
      "#!/bin/sh", 'printf "started" > "$HOME/probe-started"',
      '/bin/sleep 2; printf "survived" > "$HOME/probe-survived"', "",
    ].join("\n"), { mode: 0o755 });
    const child = spawn(process.execPath, ["bin/framekit.mjs", "doctor", "runtime", "--json"], {
      cwd: repositoryRoot, env: { HOME: home, PATH: home }, stdio: "ignore",
    });
    const exited = once(child, "exit");
    try {
      const deadline = Date.now() + 5_000;
      for (;;) {
        try { await access(join(home, "probe-started")); break; } catch {}
        assert.ok(Date.now() < deadline, "the mock version probe was not started");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      child.kill("SIGTERM");
      assert.deepEqual(await exited, [143, null]);
    } finally {
      child.kill();
      await exited;
      await new Promise(resolve => setTimeout(resolve, 2_100));
    }
    assert.deepEqual((await readdir(home)).sort(), ["ffmpeg", "probe-started"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Windows runtime diagnostics discovers media tools without spawning them", async () => {
  const { writeFile } = await import("node:fs/promises");
  const home = await mkdtemp(join(tmpdir(), "framekit-windows-discovery-"));
  try {
    const preload = join(home, "windows.mjs");
    await writeFile(preload, [
      'import childProcess from "node:child_process";',
      'import { syncBuiltinESMExports } from "node:module";',
      'Object.defineProperty(process, "platform", { value: "win32" });',
      'childProcess.spawn = () => { process.stderr.write("unexpected spawn"); throw new Error("blocked"); };',
      'syncBuiltinESMExports();',
    ].join("\n"));
    for (const tool of ["encoder", "probe"]) await writeFile(join(home, tool + ".exe"), "", { mode: 0o755 });
    const result = spawnSync(process.execPath, ["--import", preload, "bin/framekit.mjs", "doctor", "runtime", "--json"], {
      cwd: repositoryRoot, env: {
        HOME: home, PATH: home, FRAMEKIT_STATE_DIR: join(home, "state"),
        FFMPEG_BIN: join(home, "encoder.exe"), FFPROBE_BIN: join(home, "probe.exe"),
      }, encoding: "utf8", timeout: 5_000,
    });
    assert.equal(result.stderr, "");
    assert.equal(result.status, 0, result.stdout);
    const { checks } = JSON.parse(result.stdout);
    assert.ok(checks.some((check: { code: string }) => check.code === "FFMPEG_DISCOVERED"));
    assert.ok(checks.some((check: { code: string }) => check.code === "FFPROBE_DISCOVERED"));
    assert.deepEqual((await readdir(home)).sort(), ["encoder.exe", "probe.exe", "windows.mjs"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("support report allowlists local facts under network and subprocess denial", async () => {
  const { writeFile } = await import("node:fs/promises");
  const home = await mkdtemp(join(tmpdir(), "support-private-user-"));
  try {
    const preload = join(home, "deny.mjs");
    await writeFile(preload, `
      import net from "node:net";
      import childProcess from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      const deny = () => {
        process.stderr.write("FORBIDDEN_DIAGNOSTIC_OPERATION\\n");
        throw new Error("private-exception-canary");
      };
      net.Socket.prototype.connect = deny;
      childProcess.spawn = deny;
      childProcess.execFile = deny;
      globalThis.fetch = deny;
      syncBuiltinESMExports();
    `);
    const env = {
      HOME: home, PATH: home, FRAMEKIT_STATE_DIR: join(home, "private-state"),
      FRAMEKIT_SPEECH_ANALYZER: "private-token-canary", PRIVATE_PROMPT: "private-prompt-canary",
      PRIVATE_MEDIA: "private-media-canary", FRAMEKIT_FINAL_CUT_SOCKET: join(home, "private-socket"),
    };
    for (const args of [["--json"], []]) {
      const result = spawnSync(process.execPath, ["--import", preload, "bin/framekit.mjs", "support", "report", ...args], {
        cwd: repositoryRoot, env, encoding: "utf8", timeout: 5_000,
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.doesNotMatch(result.stdout, /private-(user|state|token|prompt|media|socket|exception)/);
      if (args.length) {
        const report = JSON.parse(result.stdout);
        assert.deepEqual(Object.keys(report).sort(), ["checks", "platform", "schemaVersion", "version"]);
        assert.equal(report.schemaVersion, 1);
        assert.ok(report.checks.some((check: { code: string }) => check.code === "FFMPEG_UNAVAILABLE"));
      } else {
        assert.match(result.stdout, /Review before sharing/);
      }
    }
    assert.deepEqual(await readdir(home), ["deny.mjs"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("support report refuses malformed arguments and existing files without echoing paths", posixSupportFixture, async () => {
  const { writeFile, stat } = await import("node:fs/promises");
  const home = await mkdtemp(join(tmpdir(), "support-output-"));
  try {
    const output = join(home, "private-output.json");
    const run = (...args: string[]) => spawnSync(process.execPath, ["bin/framekit.mjs", "support", "report", ...args], {
      cwd: repositoryRoot, env: { HOME: home, PATH: home }, encoding: "utf8", timeout: 5_000,
    });
    assert.equal(run("--json", "--output", output).status, 0);
    assert.equal((await stat(output)).mode & 0o777, 0o600);
    assert.equal(JSON.parse(await readFile(output, "utf8")).schemaVersion, 1);
    await writeFile(output, "sentinel");
    const collision = run("--output", output);
    assert.equal(collision.status, 1);
    assert.match(collision.stderr, /SUPPORT_OUTPUT_EXISTS/);
    assert.equal(await readFile(output, "utf8"), "sentinel");
    for (const args of [["--unknown-private-argument"], ["--output"], ["--json", "--json"]]) {
      const malformed = run(...args);
      assert.equal(malformed.status, 1);
      assert.match(malformed.stderr, /SUPPORT_INPUT_INVALID/);
      assert.doesNotMatch(malformed.stderr, /private-argument/);
    }
    assert.ok(!collision.stderr.includes(output));
    assert.deepEqual(await readdir(home), ["private-output.json"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("support report stages Windows drive-relative output beside the destination", () => {
  const preload = String.raw`
    import assert from "node:assert/strict";
    import fs from "node:fs/promises";
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";

    Object.defineProperty(process, "platform", { value: "win32" });
    path.dirname = path.win32.dirname;
    path.sep = path.win32.sep;
    const scratch = "R:.framekit-support-abcdef";
    const stagedReport = scratch + "\\report";
    fs.mkdtemp = async (prefix) => {
      assert.equal(prefix, "R:.framekit-support-");
      return scratch;
    };
    fs.writeFile = async (file, content) => {
      assert.equal(file, stagedReport);
      assert.equal(JSON.parse(content).schemaVersion, 1);
    };
    fs.link = async (source, destination) => {
      assert.equal(source, stagedReport);
      assert.equal(destination, "R:report.json");
    };
    fs.rm = async (directory) => assert.equal(directory, scratch);
    syncBuiltinESMExports();
  `;
  const preloadUrl = `data:text/javascript;base64,${Buffer.from(preload).toString("base64")}`;
  const result = spawnSync(process.execPath, [
    "--import", preloadUrl, "bin/framekit.mjs", "support", "report", "--json", "--output", "R:report.json",
  ], { cwd: repositoryRoot, env: { ...process.env, PATH: "" }, encoding: "utf8", timeout: 5_000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Support report saved/);
});

test("support report recognizes empty POSIX PATH entries without executing tools", posixSupportFixture, async () => {
  const { mkdir, symlink, writeFile } = await import("node:fs/promises");
  const home = await mkdtemp(join(tmpdir(), "support-path-check-"));
  try {
    await writeFile(join(home, "ffmpeg"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
    const entry = join(repositoryRoot, "bin", "framekit.mjs");
    const result = spawnSync(process.execPath, [entry, "support", "report", "--json"], {
      cwd: home, env: { HOME: home, PATH: ":" }, encoding: "utf8", timeout: 5_000,
    });
    assert.equal(result.status, 0);
    const report = JSON.parse(result.stdout);
    assert.ok(report.checks.some((check: { code: string }) => check.code === "FFMPEG_FOUND"));
    assert.deepEqual(await readdir(home), ["ffmpeg"]);

    await mkdir(join(home, "nested", "child"), { recursive: true });
    await symlink(join(home, "nested", "child"), join(home, "linked"), "dir");
    await writeFile(join(home, "nested", "ffprobe"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
    const output = "linked/../support.json";
    const viaLink = spawnSync(process.execPath, [entry, "support", "report", "--json", "--output", output], {
      cwd: home, env: { HOME: home, PATH: "linked/.." }, encoding: "utf8", timeout: 5_000,
    });
    assert.equal(viaLink.status, 0, viaLink.stderr);
    const linkedReport = JSON.parse(await readFile(join(home, "nested", "support.json"), "utf8"));
    assert.ok(linkedReport.checks.some((check: { code: string }) => check.code === "FFPROBE_FOUND"));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("support report discovers configured media tools without running them", posixSupportFixture, async () => {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const home = await mkdtemp(join(tmpdir(), "support-overrides-"));
  try {
    const path = join(home, "bin");
    await mkdir(path);
    const encoder = join(home, "private-configured-encoder");
    for (const location of [encoder, join(path, "ffprobe")]) {
      await writeFile(location, "#!/bin/sh\nexit 99\n", { mode: 0o755 });
    }
    const result = spawnSync(process.execPath, ["bin/framekit.mjs", "support", "report", "--json"], {
      cwd: repositoryRoot, env: { HOME: home, PATH: path, FFMPEG_BIN: encoder, FFPROBE_BIN: join(home, "missing-override") },
      encoding: "utf8", timeout: 5_000,
    });
    assert.equal(result.status, 0);
    const { checks } = JSON.parse(result.stdout);
    assert.ok(checks.some((check: { code: string }) => check.code === "FFMPEG_FOUND"));
    assert.ok(checks.some((check: { code: string }) => check.code === "FFPROBE_UNAVAILABLE"));
    assert.ok(!result.stdout.includes(home));

    const entries = [...Array.from({ length: 128 }, (_, index) => join(home, `missing-${index}`)), path];
    const limited = spawnSync(process.execPath, ["bin/framekit.mjs", "support", "report", "--json"], {
      cwd: repositoryRoot, env: { HOME: home, PATH: entries.join(":") }, encoding: "utf8", timeout: 5_000,
    });
    assert.equal(limited.status, 0, limited.stderr);
    const limitedChecks = JSON.parse(limited.stdout).checks;
    assert.ok(limitedChecks.some((check: { code: string }) => check.code === "FFPROBE_DISCOVERY_LIMIT"));
    assert.ok(!limited.stdout.includes(home));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("consumer doctor reports task requirements and discovers providers without running them", async () => {
  const home = await mkdtemp(join(tmpdir(), "private-doctor-"));
  try {
    const { writeFile } = await import("node:fs/promises");
    const file = process.platform === "win32" ? "private-command.exe" : "private-command";
    const command = join(home, file);
    await writeFile(command, '#!/bin/sh\necho ran > "$HOME/ran"\n', { mode: 0o755 });
    const result = spawnSync(process.execPath, ["bin/framekit.mjs", "doctor", "runtime", "--json"], {
      cwd: repositoryRoot, encoding: "utf8", timeout: 8000,
      env: { HOME: home, PATH: home, FRAMEKIT_VISUAL_ANALYZER: command, FRAMEKIT_AUDIO_ANALYZER: "secret-token", FRAMEKIT_METADATA_ANALYZER: command + " " },
    });
    const report = JSON.parse(result.stdout);
    const { analysisRequirements } = await import("@framekit/runtime");
    assert.deepEqual(report.requirements, analysisRequirements);
    assert.deepEqual(report.requirements.silentVisual, ["visual"]);
    assert.equal(report.readiness.visual, "configured");
    assert.equal(report.readiness.audio, "dependency_missing");
    assert.equal(report.readiness.metadata, "dependency_missing");
    assert.equal(report.readiness.noise, "implementation_unavailable");
    assert.equal(report.readiness.speech, "unconfigured");
    assert.doesNotMatch(result.stdout, /private-|secret-token/);
    const bounded = spawnSync(process.execPath, ["bin/framekit.mjs", "doctor", "runtime", "--json"], {
      cwd: repositoryRoot, encoding: "utf8", timeout: 8000,
      env: { HOME: home, PATH: [...Array(128).fill(join(home, "absent")), home].join(delimiter),
        FRAMEKIT_VISUAL_ANALYZER: "private-command", FFMPEG_BIN: join(home, "missing"), FFPROBE_BIN: join(home, "missing") },
    });
    const limited = JSON.parse(bounded.stdout);
    assert.equal(limited.readiness.visual, "discovery_limit");
    assert.ok(limited.checks.some((item: { code: string; remedy?: string }) =>
      item.code === "ANALYZER_DISCOVERY_LIMIT" && item.remedy?.includes("absolute")));
    assert.doesNotMatch(bounded.stdout, /private-command|private-doctor/);
    assert.deepEqual(await readdir(home), [file]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
