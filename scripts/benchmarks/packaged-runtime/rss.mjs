import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function processTreeRss(pid) {
  const { stdout } = await exec("ps", ["-axo", "pid=,ppid=,rss="], { timeout: 2_000, maxBuffer: 2 * 1024 * 1024 });
  const sizes = new Map();
  const children = new Map();
  for (const line of stdout.trim().split("\n")) {
    const [processId, parent, rss] = line.trim().split(/\s+/).map(Number);
    sizes.set(processId, rss);
    const siblings = children.get(parent) ?? [];
    siblings.push(processId);
    children.set(parent, siblings);
  }
  function total(id) {
    return (sizes.get(id) ?? 0) + (children.get(id) ?? []).reduce((sum, child) => sum + total(child), 0);
  }
  return total(pid);
}

export async function measureRender(pid, action) {
  let peakRssKiB = await processTreeRss(pid);
  let pending = Promise.resolve();
  let failure;
  let active = false;
  const timer = setInterval(() => {
    if (active) return;
    active = true;
    pending = processTreeRss(pid).then(rss => {
      peakRssKiB = Math.max(peakRssKiB, rss);
    }).catch(error => { failure = error; }).finally(() => { active = false; });
  }, 20);
  const start = performance.now();
  let value;
  let wallMs;
  try {
    value = await action();
    wallMs = performance.now() - start;
  } finally {
    clearInterval(timer);
    await pending;
  }
  if (failure) throw failure;
  return { value, wallMs, peakRssKiB };
}
