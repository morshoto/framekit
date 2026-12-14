import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  decodeProductionTelemetryBatch,
  MAX_PRODUCTION_TELEMETRY_BYTES,
  type ProductionTelemetryBatch,
} from "@framekit/runtime";

interface IntakeOptions {
  readonly now?: () => number;
  readonly enabled: () => boolean;
  /** Async stores should cancel any pending work when the signal aborts. */
  readonly append: (delta: ProductionTelemetryBatch, signal: AbortSignal) => void | Promise<void>;
  readonly storageTimeoutMs?: number;
  readonly requestsPerMinute?: number;
}

class OversizedRequest extends Error {}

/** The staging ingress authenticates clients before forwarding to this handler. */
export function createTelemetryIntake({
  now = Date.now,
  enabled,
  append,
  requestsPerMinute = 120,
  storageTimeoutMs = 1500,
}: IntakeOptions) {
  let rateWindow = -Infinity;
  let received = 0;
  let active = 0;
  const server = createServer({ headersTimeout: 2000, requestTimeout: 5000, maxHeaderSize: 4096 }, (request, response) => {
    const send = (status: number, close = false) => respond(response, status, close);
    void ingest(request, send).catch(() => send(503, true));
  });
  server.maxRequestsPerSocket = 100;
  return server;

  async function ingest(request: IncomingMessage, send: (status: number, close?: boolean) => void) {
    if (request.method !== "POST" || request.url !== "/v1/metrics") return send(404, true);
    if (!enabled()) return send(503, true);
    const minute = Math.floor(now() / 60_000);
    if (minute > rateWindow) {
      rateWindow = minute;
      received = 0;
    }
    if (received >= requestsPerMinute || active >= 4) return send(429, true);
    received += 1;
    if (request.headers["content-type"] !== "application/json" ||
      (request.headers["content-encoding"] && request.headers["content-encoding"] !== "identity")) return send(415, true);
    if (Number(request.headers["content-length"]) > MAX_PRODUCTION_TELEMETRY_BYTES) return send(413, true);

    active += 1;
    try {
      let text: string;
      try {
        text = await readBody(request);
      } catch (error) {
        return send(error instanceof OversizedRequest ? 413 : 400, true);
      }
      const batch = decodeProductionTelemetryBatch(text, now());
      if (!batch) return send(400);
      if (!enabled()) return send(503, true);
      const controller = new AbortController();
      const deadline = setTimeout(() => {
        controller.abort();
        send(503, true);
      }, storageTimeoutMs);
      deadline.unref();
      try {
        await append(batch, controller.signal);
        if (!controller.signal.aborted) send(204);
      } finally {
        // Keep the slot occupied until the store settles, even after a timeout.
        clearTimeout(deadline);
      }
    } finally {
      active -= 1;
    }
  }
}

function respond(response: ServerResponse, status: number, close: boolean): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, close ? { connection: "close" } : {});
  response.end();
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    const release = () => {
      clearTimeout(deadline);
      request.off("data", onData);
      request.off("end", onEnd);
    };
    const fail = (error: Error) => {
      release();
      request.pause();
      reject(error);
    };
    const onData = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_PRODUCTION_TELEMETRY_BYTES) return fail(new OversizedRequest());
      chunks.push(chunk);
    };
    const onEnd = () => {
      release();
      try {
        resolve(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes)));
      } catch {
        reject(new Error("Invalid request encoding."));
      }
    };
    const deadline = setTimeout(() => fail(new Error("Request body deadline exceeded.")), 3000);
    deadline.unref();
    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", fail);
  });
}
