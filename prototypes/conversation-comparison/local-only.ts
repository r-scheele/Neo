// Import this before any framework. A proxy would carry even a local request off this machine, and Node fixes its choice when it starts.
if (process.env.NODE_USE_ENV_PROXY || [...process.execArgv, process.env.NODE_OPTIONS ?? ""].some((option) => option.includes("--use-env-proxy"))) {
  throw new Error("This benchmark does not run through a proxy. Start it without NODE_USE_ENV_PROXY and --use-env-proxy.");
}
// Other libraries, such as the one Temporal uses, read these when they connect.
for (const name of Object.keys(process.env)) if (/_proxy$/i.test(name)) delete process.env[name];

// Every arm in this folder uses the global fetch for its model call, so one guard covers them all:
// a request to another machine is refused, and so is a local server's redirect, which could otherwise pass a message on.
const send = globalThis.fetch;
export const refused: string[] = [];
globalThis.fetch = async (to, init) => {
  const url = new URL(to instanceof Request ? to.url : to);
  if (url.hostname !== "127.0.0.1") { refused.push(url.host); throw new Error("Refused: this benchmark sends nothing to " + url.host); }
  return send(to, { ...init, redirect: "error" });
};
// LangChain sends every run to LangSmith when a shell has tracing switched on, and Mastra reports usage unless it is told not to.
for (const name of ["LANGSMITH_TRACING", "LANGSMITH_TRACING_V2", "LANGCHAIN_TRACING", "LANGCHAIN_TRACING_V2"]) process.env[name] = "false";
process.env.MASTRA_TELEMETRY_DISABLED = process.env.MASTRA_OFFLINE = "true";
