import type { IncomingMessage } from "node:http";

export class WebhookBodyError extends Error {
  constructor(readonly status: 408 | 413 | 503) {
    super(status === 408 ? "Callback body timed out." : status === 413 ? "Callback body too large." : "Callback intake is busy. Please retry.");
  }
}

export function createWebhookBodyReader(timeoutMs = 5000, byteBudget = 64 * 1024 * 1024) {
  const perAddress = new Map<string, number>();
  let running = 0;
  let buffered = 0;
  return async (request: IncomingMessage, address: string | undefined, maxBytes: number): Promise<string> => {
    const active = address === undefined ? 0 : perAddress.get(address) ?? 0;
    if (running >= 128 || active >= 16) throw new WebhookBodyError(503);
    if (Number(request.headers["content-length"]) > maxBytes) throw new WebhookBodyError(413);
    if (address !== undefined) perAddress.set(address, active + 1);
    running++;
    let bytes = 0;
    try {
      return await new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        const finish = (error?: Error) => {
          clearTimeout(timer);
          request.off("data", data).off("end", end).off("close", close).off("error", errorEvent);
          if (error) {
            request.pause();
            reject(error);
          } else {
            resolve(Buffer.concat(chunks, bytes).toString("utf8"));
          }
        };
        const data = (chunk: Buffer) => {
          if (bytes + chunk.length > maxBytes) return finish(new WebhookBodyError(413));
          if (buffered + chunk.length > byteBudget) return finish(new WebhookBodyError(503));
          bytes += chunk.length;
          buffered += chunk.length;
          chunks.push(chunk);
        };
        const end = () => finish();
        const close = () => finish(new WebhookBodyError(408));
        const errorEvent = () => finish(new WebhookBodyError(408));
        const timer = setTimeout(close, timeoutMs);
        request.on("data", data).once("end", end).once("close", close).once("error", errorEvent);
      });
    } finally {
      running--;
      buffered -= bytes;
      if (address !== undefined) {
        const remaining = perAddress.get(address)! - 1;
        if (remaining) perAddress.set(address, remaining);
        else perAddress.delete(address);
      }
    }
  };
}
