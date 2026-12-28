// Synthetic research inspection only: digest and XML syntax are not target authentication.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { SaxesParser } from 'saxes';

function isFcpxml(bytes) {
  const parser = new SaxesParser();
  let root;
  parser.on('opentag', tag => { root ??= tag.name; });
  try {
    parser.write(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).close();
    return root === 'fcpxml';
  } catch {
    // A syntax or decoding error leaves the byte-level digest evidence intact.
    return false;
  }
}

export async function inspectXml(path, expectedDigest) {
  if (typeof expectedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedDigest)) throw new Error('invalid expected digest');
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Error('symlink output');
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > 16 * 1024 * 1024) throw new Error('invalid output');
    const bytes = await handle.readFile();
    const after = await handle.stat();
    const current = await lstat(path);
    if (before.dev !== current.dev || before.ino !== current.ino || before.size !== after.size
        || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || bytes.length !== after.size) throw new Error('output changed');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return {
      sha256,
      digestMatches: sha256 === expectedDigest,
      wellFormedFcpxml: isFcpxml(bytes),
      targetVerified: false,
    };
  } finally { await handle.close(); }
}
