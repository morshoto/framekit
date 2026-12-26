// SPDX-License-Identifier: MIT
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { discover, type PluginManifest, type PreviewRequest } from "@morshoto/framekit-sdk";

export const manifest = {
  id: "example.title",
  apiVersion: 1,
  requires: ["headless.edit.preview"],
} as const satisfies PluginManifest;

export async function connect(client: Client, apiVersion: number = manifest.apiVersion) {
  const sdk = await discover(client, { ...manifest, apiVersion });
  return (target: Omit<PreviewRequest, "operations">) => sdk.preview({
    ...target,
    operations: [{
      type: "add-title",
      title: {
        id: "demo-title", text: "Hello Framekit", lane: 1,
        startTime: { value: "0", timescale: "1" },
        durationTime: { value: "1", timescale: "1" },
      },
    }],
  });
}
