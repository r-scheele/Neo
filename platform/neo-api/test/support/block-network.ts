// Import this in a test file to keep it offline, in CI and locally. A connection to anywhere but this
// machine is refused before it opens, and the file fails even when the code under test hides the refusal.
import net from "node:net";

const local = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const refused: string[] = [];
const connect = net.Socket.prototype.connect;

// fetch, http, https, tls and pg all open their connections here.
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = typeof first === "object" && first !== null
    ? first as { host?: string; path?: string }
    : typeof first === "string" && Number.isNaN(Number(first)) ? { path: first } : { host: typeof args[1] === "string" ? args[1] : undefined };
  const host = options.host || "localhost";
  if (options.path || local.has(host)) return Reflect.apply(connect, this, args);
  refused.push(host);
  return this.destroy(new Error(`Test network guard refused a connection to ${host}`));
} as typeof connect;

process.on("exit", () => {
  if (!refused.length) return;
  console.error(`Test network guard refused ${refused.length} connection(s): ${[...new Set(refused)].join(", ")}`);
  process.exitCode = 1;
});
