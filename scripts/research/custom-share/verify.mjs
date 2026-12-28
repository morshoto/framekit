// Synthetic research inspection only: digest and XML syntax are not target authentication.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { SaxesParser } from 'saxes';

const maxBytes = 16 * 1024 * 1024;

export async function readSnapshot(handle, size) {
  if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) throw new Error('invalid output');
  const buffer = Buffer.alloc(size + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  if (offset !== size) throw new Error('output changed');
  return buffer.subarray(0, size);
}

function isFcpxml(bytes) {
  const parser = new SaxesParser();
  let root;
  const unsupportedDtd = new Error('unsupported DTD');
  parser.on('doctype', declaration => {
    if (declaration.trim() !== 'fcpxml') throw unsupportedDtd;
  });
  parser.on('opentag', tag => { root ??= tag.name; });
  try {
    parser.write(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)).close();
    return root === 'fcpxml';
  } catch (error) {
    if (error === unsupportedDtd) return null;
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
    if (!before.isFile()) throw new Error('invalid output');
    const bytes = await readSnapshot(handle, before.size);
    const after = await handle.stat();
    const current = await lstat(path);
    if (before.dev !== current.dev || before.ino !== current.ino || before.size !== after.size
        || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || bytes.length !== after.size) throw new Error('output changed');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const wellFormedFcpxml = isFcpxml(bytes);
    return {
      sha256,
      digestMatches: sha256 === expectedDigest,
      wellFormedFcpxml,
      ...(wellFormedFcpxml === null ? { unsupported: 'dtd' } : {}),
      targetVerified: false,
    };
  } finally { await handle.close(); }
}
