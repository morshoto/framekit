export async function schedule(tasks, run, limit = 3) {
  const pending = new Set(tasks);
  const running = new Map();
  const results = new Map();
  let failure = 0;
  while (pending.size || running.size) {
    for (const task of pending) {
      if (running.size >= limit) break;
      if (!task.after.every(id => results.has(id))) continue;
      pending.delete(task);
      if (task.after.some(id => results.get(id) !== 0)) {
        results.set(task.id, "blocked");
        continue;
      }
      running.set(task.id, run(task).then(code => ({ id: task.id, code })));
    }
    if (running.size) {
      const { id, code } = await Promise.race(running.values());
      running.delete(id);
      results.set(id, code);
      failure ||= code;
    } else if (pending.size && ![...pending].some(task => task.after.every(id => results.has(id)))) {
      throw new Error("Missing or cyclic hook dependency");
    }
  }
  return failure;
}
