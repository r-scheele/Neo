// One local OpenAI-compatible model server for every arm, and one place that counts what it was sent.
import { DEFAULT_MODEL_URL, modelUrl } from "./guard";

export type Usage = { path: string; input: number; output: number; ms: number };
export const usage: Usage[] = [];
export const MODEL_URL = modelUrl(process.env.MODEL_URL ?? DEFAULT_MODEL_URL);

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith(MODEL_URL + "/")) throw new Error("The benchmark may only call the local model: " + new URL(url).host);
  const started = performance.now();
  const response = await realFetch(input, { ...init, redirect: "error" }).catch((error) => {
    usage.push({ path: url.slice(MODEL_URL.length) + " (no answer)", ms: performance.now() - started, input: 0, output: 0 });
    throw error;
  });
  const payload: any = await response.clone().json().catch(() => ({}));
  usage.push({ path: url.slice(MODEL_URL.length), ms: performance.now() - started,
    input: payload.usage?.input_tokens ?? payload.usage?.prompt_tokens ?? 0,
    output: payload.usage?.output_tokens ?? payload.usage?.completion_tokens ?? 0 });
  return response;
};
