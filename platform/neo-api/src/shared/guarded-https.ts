import type { LookupAddress } from "node:dns";
import dns from "node:dns/promises";
import https from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";

type GuardedHttpsPolicy = {
  allowedHosts: readonly string[];
  idleTimeoutMs: number;
  /** Null permits a long-lived stream with the idle and byte limits still in force. */
  totalTimeoutMs: number | null;
  maxResponseBytes: number;
  maxRequestBytes?: number;
  maxHeaderBytes?: number;
};

type ErrorCode = "policy" | "dns" | "cancelled" | "idle_timeout" | "total_timeout"
  | "request_size" | "response_size" | "redirect" | "encoding" | "transport";

export class GuardedHttpsError extends Error {
  constructor(readonly code: ErrorCode, readonly sendState: "not_sent" | "may_have_been_sent") {
    super(`Guarded HTTPS request failed (${code}).`);
    this.name = "GuardedHttpsError";
  }
}

// IANA IPv4/IPv6 special-purpose registries, checked 2026-12-22. See DESIGN-SPEC-0758.
const special = new BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["168.63.129.16", 32], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.31.196.0", 24], ["192.52.193.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["192.175.48.0", 24],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) special.addSubnet(address, bits, "ipv4");

const allocatedV6 = new BlockList();
allocatedV6.addSubnet("2000::", 3, "ipv6");
for (const [address, bits] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["2620:4f:8000::", 48], ["3fff::", 20],
] as const) special.addSubnet(address, bits, "ipv6");

function isPublicAddress({ address, family }: LookupAddress): boolean {
  if (address.includes("%") || isIP(address) !== family) return false;
  if (family === 4) return !special.check(address, "ipv4");
  return family === 6 && allocatedV6.check(address, "ipv6") && !special.check(address, "ipv6");
}

export function isPublicOutboundAddress(address: string): boolean {
  return isPublicAddress({ address, family: isIP(address) });
}

/** Build a matcher from validated, normalized subnet addresses and prefix lengths. */
export function createIpRangeMatcher(subnets: ReadonlyArray<readonly [address: string, prefix: number]>): (address: string) => boolean {
  const ranges = new BlockList();
  for (const [address, prefix] of subnets) {
    ranges.addSubnet(address, prefix, isIP(address) === 4 ? "ipv4" : "ipv6");
  }
  return (address) => {
    const family = isIP(address);
    return family !== 0 && ranges.check(address, family === 4 ? "ipv4" : "ipv6");
  };
}

// Manifest validation checks both DNS families directly. Guarded fetch keeps the OS lookup used for connection pinning.
export async function resolveDualStackDns(hostname: string): Promise<string[]> {
  const resolver = new dns.Resolver({ timeout: 1500, tries: 1 });
  const records = await Promise.all([resolver.resolve4(hostname), resolver.resolve6(hostname)].map(async (query) => {
    try {
      return await query;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENODATA") return [];
      throw error;
    }
  }));
  return records.flat();
}

const FORBIDDEN_HEADERS = new Set([
  "connection", "content-length", "expect", "host", "keep-alive", "proxy-authenticate",
  "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
]);

export function createGuardedFetch(policy: GuardedHttpsPolicy): typeof fetch {
  const allowedHosts = new Set(policy.allowedHosts.map((host) => host.trim().toLowerCase()));
  const { idleTimeoutMs, totalTimeoutMs, maxResponseBytes, maxRequestBytes = 1_048_576, maxHeaderBytes = 16_384 } = policy;
  const positiveInteger = (value: number) => Number.isSafeInteger(value) && value > 0;
  if (![idleTimeoutMs, maxResponseBytes, maxRequestBytes, maxHeaderBytes].every(positiveInteger)
    || idleTimeoutMs > 2_147_483_647
    || (totalTimeoutMs !== null && (!positiveInteger(totalTimeoutMs) || totalTimeoutMs > 2_147_483_647))) {
    throw new GuardedHttpsError("policy", "not_sent");
  }

  return async (input, init) => {
    let request: Request;
    let url: URL;
    try {
      request = new Request(input, init);
      url = new URL(request.url);
    } catch {
      throw new GuardedHttpsError("policy", "not_sent");
    }

    if (url.protocol !== "https:" || url.port || url.username || url.password
      || isIP(url.hostname) || url.hostname.startsWith("[") || !allowedHosts.has(url.hostname)
      || [...request.headers.keys()].some((name) => FORBIDDEN_HEADERS.has(name))) {
      throw new GuardedHttpsError("policy", "not_sent");
    }

    return new Promise<Response>((resolve, reject) => {
      let outgoing: ClientRequest | undefined;
      let agent: https.Agent | undefined;
      let body: ReadableStreamDefaultController<Uint8Array> | undefined;
      let upload: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let idleTimer: NodeJS.Timeout;
      let totalTimer: NodeJS.Timeout | undefined;
      let handedOff = false;
      let done = false;

      function finish(): void {
        done = true;
        clearTimeout(idleTimer);
        clearTimeout(totalTimer);
        request.signal.removeEventListener("abort", abort);
        agent?.destroy();
      }

      function fail(code: ErrorCode): void {
        if (done) return;
        const error = new GuardedHttpsError(code, handedOff ? "may_have_been_sent" : "not_sent");
        finish();
        outgoing?.destroy();
        void upload?.cancel().catch(() => {});
        body?.error(error);
        reject(error);
      }

      function abort(): void {
        fail("cancelled");
      }

      function resetIdle(): void {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => fail("idle_timeout"), idleTimeoutMs);
      }

      if (request.signal.aborted) {
        abort();
        return;
      }
      request.signal.addEventListener("abort", abort, { once: true });
      resetIdle();
      if (totalTimeoutMs !== null) totalTimer = setTimeout(() => fail("total_timeout"), totalTimeoutMs);

      async function send(): Promise<void> {
        let addresses: LookupAddress[];
        try {
          addresses = await dns.lookup(url.hostname, { all: true, verbatim: true });
        } catch {
          fail("dns");
          return;
        }
        if (done) return;
        if (!addresses.length || addresses.some((address) => !isPublicAddress(address))) {
          fail("dns");
          return;
        }
        const pinned = addresses.find(({ family }) => family === 4) ?? addresses[0]!;
        resetIdle();

        const headers = Object.fromEntries(request.headers);
        headers["accept-encoding"] = "identity";
        const chunks: Buffer[] = [];
        let requestBytes = 0;
        if (request.body) {
          upload = request.body.getReader();
          try {
            for (;;) {
              const { value, done: complete } = await upload.read();
              if (done) return;
              if (complete) break;
              requestBytes += value.byteLength;
              if (requestBytes > maxRequestBytes) {
                fail("request_size");
                return;
              }
              chunks.push(Buffer.from(value));
              resetIdle();
            }
          } finally {
            upload.releaseLock();
            upload = undefined;
          }
          headers["content-length"] = String(requestBytes);
        }

        const payload = request.body ? Buffer.concat(chunks, requestBytes) : undefined;
        agent = new https.Agent({ keepAlive: false, maxCachedSessions: 0 });
        const client = outgoing = https.request(url, {
          agent,
          headers,
          maxHeaderSize: maxHeaderBytes,
          method: request.method,
          rejectUnauthorized: true,
          lookup: (_hostname, options, callback) => {
            if (typeof options === "object" && options.all) callback(null, [pinned]);
            else callback(null, pinned.address, pinned.family);
          },
        }, (incoming) => {
          try {
            receive(incoming);
          } catch {
            fail("transport");
          }
        });

        function receive(incoming: IncomingMessage): void {
          incoming.once("error", () => fail("transport"));
          incoming.once("close", () => {
            if (!incoming.complete) fail("transport");
          });
          if (done) return;
          resetIdle();
          const status = incoming.statusCode ?? 0;
          // A blank validator asks nothing, so it cannot justify a 304.
          const hasConditionalValidator = Boolean(request.headers.get("if-none-match") || request.headers.get("if-modified-since"));
          const conditionalNotModified = status === 304 && hasConditionalValidator
            && (request.method === "GET" || request.method === "HEAD");
          if (status >= 300 && status < 400 && !conditionalNotModified) return fail("redirect");
          const encoding = incoming.headers["content-encoding"];
          if (encoding !== undefined && encoding.trim().toLowerCase() !== "identity") return fail("encoding");
          if (!conditionalNotModified && Number(incoming.headers["content-length"]) > maxResponseBytes) return fail("response_size");
          if (status < 200 || status > 599) return fail("transport");

          const responseHeaders = new Headers();
          const raw = incoming.rawHeaders;
          for (let i = 0; i < raw.length; i += 2) responseHeaders.append(raw[i]!, raw[i + 1]!);
          const noBody = request.method === "HEAD" || status === 204 || status === 205 || status === 304;
          let responseBytes = 0;
          const stream = noBody ? null : new ReadableStream<Uint8Array>({
            start(controller) {
              body = controller;
              incoming.pause();
              incoming.on("data", (chunk: Buffer) => {
                if (done) return;
                responseBytes += chunk.length;
                if (responseBytes > maxResponseBytes) return fail("response_size");
                resetIdle();
                controller.enqueue(chunk);
                incoming.pause();
              });
              incoming.once("end", () => {
                if (done) return;
                controller.close();
                finish();
              });
            },
            pull() { incoming.resume(); },
            cancel() { abort(); },
          }, { highWaterMark: 0 });
          const response = new Response(stream, { status, statusText: incoming.statusMessage, headers: responseHeaders });
          Object.defineProperty(response, "url", { value: request.url });
          resolve(response);
          if (noBody) finish();
        }

        // The byte cap bounds headers without silently dropping late headers.
        client.maxHeadersCount = 0;
        client.once("error", () => fail("transport"));
        client.once("upgrade", (_incoming, socket) => {
          socket.destroy();
          fail("transport");
        });
        client.once("socket", (socket) => {
          socket.once("secureConnect", () => {
            if (done) return;
            handedOff = true;
            try {
              client.end(payload);
            } catch {
              fail("transport");
            }
          });
        });
      }

      void send().catch(() => fail("transport"));
    });
  };
}
