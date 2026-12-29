import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function canAnimate(stdout, stderr, env) {
  return Boolean(stdout && stderr && env.TERM && env.TERM !== "dumb" && env.NO_COLOR === undefined);
}

export function reporter(directory, total) {
  const animate = canAnimate(process.stdout.isTTY, process.stderr.isTTY, process.env);
  const active = new Set();
  const clear = () => { if (animate) process.stdout.write("\r\x1b[2K"); };
  let frame = 0, step = 0;
  const timer = animate && setInterval(() => {
    clear();
    process.stdout.write(`\x1b[36m${"⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[frame++ % 10]} ${[...active].join(", ")}\x1b[0m`);
  }, 80);
  return {
    stop() { clearInterval(timer); clear(); },
    async run({ id, command: [program, ...args] }) {
      clear();
      active.add(id);
      step++;
      console.log(`#${step} [${step}/${total}] ${id}`);
      const start = performance.now();
      const log = join(directory, id);
      let code = 1;
      try {
        const fd = openSync(log, "w");
        try {
          code = await new Promise((resolve, reject) => {
            const executable = program === "pnpm" ? process.env.FRAMEKIT_HOOK_PNPM : program;
            const child = spawn(executable, args, { stdio: ["ignore", fd, fd] });
            child.once("error", reject);
            child.once("close", status => resolve(status ?? 1));
          });
        } finally {
          closeSync(fd);
        }
      } catch (error) {
        clear();
        console.error(`${id} failed: ${error.message}`);
        return 1;
      } finally {
        active.delete(id);
      }
      clear();
      const elapsed = Math.round(performance.now() - start);
      if (code) console.error(`✖ ${id} failed (${elapsed} ms)\n${readFileSync(log, "utf8")}`);
      else console.log(`✔ ${id} (${elapsed} ms)`);
      return code;
    },
  };
}
