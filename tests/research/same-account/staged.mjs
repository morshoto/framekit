import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fsyncSync, fstatSync, linkSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

// A private cooperating-writer store. Publish only complete files, never replace a winner.
export function publish(path, text) {
  const temp = path + '.' + randomUUID();
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    try { linkSync(temp, path); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const dir = openSync(dirname(path), 'r');
    try { fsyncSync(dir); } finally { closeSync(dir); }
    const bytes = readRegular(path);
    if (!bytes.equals(Buffer.from(text))) throw Error('DELIVERY_RECORD_CONFLICT');
    return bytes;
  } finally { unlinkSync(temp); }
}

export function readRegular(path) {
  if (!lstatSync(path).isFile()) throw Error('DELIVERY_FILE_INVALID');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw Error('DELIVERY_FILE_INVALID');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}
