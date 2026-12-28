import { candidate, checkListing, checkOwnership } from '../../scripts/mcp-registry.mjs';
import { registryState } from './manual-deploy.mjs';

function compare(a, b) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(a)) throw Error('LISTING_CONFLICT');
  const right = b.split('.').map(BigInt);
  for (const [i, part] of a.split('.').map(BigInt).entries()) {
    if (part !== right[i]) return part > right[i] ? 1 : -1;
  }
  return 0;
}

async function poll(io, read, timeout) {
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt) await io.sleep(10000);
    const result = await read();
    if (result) return result;
  }
  throw Error(timeout);
}

function verify(entry, record) {
  try {
    checkListing(entry, record);
  } catch {
    throw Error('LISTING_CONFLICT');
  }
}

export async function syncRegistry(target, publish, io) {
  const version = target.tag.slice(1);
  const result = await poll(io, async () => {
    let doc;
    try { doc = await io.npm(); } catch { return; }
    if (!doc) return;
    try {
      const state = registryState(target, doc, io.manifest(target.sha));
      const order = compare(doc['dist-tags'].latest, version);
      if (order > 0) return 'stale';
      if (order < 0 || state === 'absent') return;
      const pkg = doc.versions[version];
      checkOwnership(pkg);
      return { pkg, record: candidate(pkg, version) };
    } catch {
      throw Error('NPM_CONFLICT');
    }
  }, 'NPM_TIMEOUT');
  if (result === 'stale') return result;
  const { pkg, record } = result;

  const lookup = async value => {
    try {
      return await io.lookup(record.name, value);
    } catch {
      throw Error('LOOKUP_FAILED');
    }
  };
  const inspect = async () => {
    const latest = await lookup('latest');
    if (latest) {
      if (latest.server?.name !== record.name) throw Error('LISTING_CONFLICT');
      const order = compare(latest.server.version, version);
      if (order > 0) return 'stale';
      verify(latest, candidate({ ...pkg, version: latest.server.version }, latest.server.version));
    }
    const exact = await lookup(version);
    if (exact) verify(exact, record);
    if (latest?.server.version === version && exact) return 'unchanged';
    if (latest?.server.version === version || exact) return 'partial';
    return 'missing';
  };
  const state = await inspect();
  if (state === 'unchanged' || state === 'stale') return state;
  if (state === 'missing') {
    if (!publish) return 'would-publish';
    // A transport failure can occur after the registry committed the write.
    // Never replay it in this run. Only public readback establishes success.
    try { await io.publish(record); } catch { /* reconcile below */ }
  }
  return poll(io, async () => {
    const current = await inspect();
    if (current === 'unchanged') return 'verified';
    if (current === 'stale') return current;
  }, 'READBACK_TIMEOUT');
}
