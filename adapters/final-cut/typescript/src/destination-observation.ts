import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { canonicalFilePath, type DestinationObservation } from "./destination-fcpxml.js";

function identity(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.birthtimeNs].join(":");
}

async function directoryIdentity(path: string): Promise<string> {
  // Walk every component. A Finder alias is a file, never a directory here.
  const parent = dirname(path);
  if (parent !== path) await directoryIdentity(parent);
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory() || await realpath(path) !== path) throw new Error("FCPXML_NONCANONICAL_PARENT");
  return identity(stat);
}

async function observeMedia(url: string) {
  const path = canonicalFilePath(url);
  await directoryIdentity(dirname(path));
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || await realpath(path) !== path) throw new Error("FCPXML_NONCANONICAL_MEDIA");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const digest = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) digest.update(chunk);
    for (const stat of [await file.stat({ bigint: true }), await lstat(path, { bigint: true })]) {
      if (identity(stat) !== identity(before) || stat.ctimeNs !== before.ctimeNs || stat.size !== before.size) {
        throw new Error("FCPXML_MEDIA_CHANGED");
      }
    }
    return { url, identity: identity(before), sha256: digest.digest("hex") };
  } finally {
    await file.close();
  }
}

/** Point-in-time evidence only. No reservation, lock, native call or creation. */
export async function observeDestinationFcpxml(destinationUrl: string, mediaUrls: readonly string[]): Promise<DestinationObservation> {
  const path = canonicalFilePath(destinationUrl, true);
  const parentIdentity = await directoryIdentity(dirname(path));
  const media = [];
  for (const url of mediaUrls) media.push(await observeMedia(url));
  try {
    await lstat(path);
    throw new Error("FCPXML_DESTINATION_OCCUPIED");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (await directoryIdentity(dirname(path)) !== parentIdentity) throw new Error("FCPXML_PARENT_CHANGED");
  return { destinationUrl, parentIdentity, destinationState: "absent", canonicalAncestors: true, media };
}
