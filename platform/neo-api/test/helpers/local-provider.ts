import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";

type Answer = (response: ServerResponse, request: IncomingMessage, body: string) => void;

/** A real HTTP server that answers like a provider. It records each request and when its answer ended or was dropped. */
export async function localProvider(t: TestContext, answer: Answer) {
  const requests: Array<{ path: string; body: string; at: number; closed: Promise<number> }> = [];
  const server = createServer(async (request, response) => {
    const closed = new Promise<number>((resolve) => { response.on("close", () => resolve(performance.now())); });
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push({ path: request.url ?? "", body, at: performance.now(), closed });
    answer(response, request, body);
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

/** Sends the headers and the first byte, then nothing. It hangs up after 4 s, so code without a limit fails here instead of waiting 5 minutes. */
export function stall(response: ServerResponse, status = 200) {
  response.writeHead(status, { "content-type": "application/json" });
  response.write("{");
  const hangUp = setTimeout(() => response.destroy(), 4_000);
  response.on("close", () => clearTimeout(hangUp));
}

export function answerJson(response: ServerResponse, value: unknown, status = 200, headers: Record<string, string> = {}) {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(value));
}
