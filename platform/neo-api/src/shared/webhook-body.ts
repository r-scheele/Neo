import type { IncomingMessage } from "node:http";

export class WebhookBodyError extends Error {
  constructor(readonly status: 408 | 413 | 503) {
    super(status === 408 ? "Callback body timed out." : status === 413 ? "Callback body too large." : "Callback intake is busy. Please retry.");
  }
}

export function createWebhookBodyReader(timeoutMs = 5000, byteBudget = 64 * 1024 * 1024, limits = {
  reads: 128, addressReads: 16, addressBytes: 16 * 1024 * 1024,
}) {
  const active = new Map<IncomingMessage, { bucket?: string; evict: () => void }>();
  const perAddress = new Map<string, { reads: number; bytes: number }>();
  let buffered = 0;

  function evictOldest(incoming: IncomingMessage, bucket?: string): boolean {
    for (const [request, read] of active) {
      if (request === incoming || request.complete || (bucket !== undefined && read.bucket !== bucket)) continue;
      read.evict();
      return true;
    }
    return false;
  }

  return async (request: IncomingMessage, bucket: string | undefined, maxBytes: number): Promise<string> => {
    if (Number(request.headers["content-length"]) > maxBytes) throw new WebhookBodyError(413);
    if (bucket !== undefined && (perAddress.get(bucket)?.reads ?? 0) >= limits.addressReads && !evictOldest(request, bucket)) {
      throw new WebhookBodyError(503);
    }
    if (active.size >= limits.reads && !evictOldest(request)) throw new WebhookBodyError(503);

    const address = bucket === undefined ? undefined : perAddress.get(bucket) ?? { reads: 0, bytes: 0 };
    if (bucket !== undefined && address) {
      address.reads++;
      perAddress.set(bucket, address);
    }

    return await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      const finish = (error?: WebhookBodyError) => {
        if (!active.delete(request)) return;
        clearTimeout(timer);
        request.off("data", data).off("end", end).off("close", close).off("error", close);
        buffered -= bytes;
        if (bucket !== undefined && address) {
          address.bytes -= bytes;
          if (--address.reads === 0) perAddress.delete(bucket);
        }
        if (error) {
          request.pause();
          reject(error);
        } else {
          resolve(Buffer.concat(chunks, bytes).toString("utf8"));
        }
      };
      const data = (chunk: Buffer) => {
        if (bytes + chunk.length > maxBytes) return finish(new WebhookBodyError(413));
        while (address && address.bytes + chunk.length > limits.addressBytes) {
          if (!evictOldest(request, bucket)) return finish(new WebhookBodyError(503));
        }
        while (buffered + chunk.length > byteBudget) {
          if (!evictOldest(request)) return finish(new WebhookBodyError(503));
        }
        bytes += chunk.length;
        buffered += chunk.length;
        if (address) address.bytes += chunk.length;
        chunks.push(chunk);
      };
      const end = () => finish();
      const close = () => finish(new WebhookBodyError(408));
      const timer = setTimeout(close, timeoutMs);
      active.set(request, { bucket, evict: () => finish(new WebhookBodyError(503)) });
      request.on("data", data).once("end", end).once("close", close).once("error", close);
    });
  };
}
