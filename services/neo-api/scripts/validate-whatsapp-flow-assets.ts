import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { LAB_SUPPORTED_FLOW_COMPONENTS } from "../src/shared/whatsapp-lab";

type JsonRecord = Record<string, unknown>;

const directory = resolve(process.cwd(), "assets/whatsapp-flows");
const files = (await readdir(directory)).filter((file) => file.endsWith(".json")).sort();
let components = 0;

for (const file of files) {
  const asset = JSON.parse(await readFile(resolve(directory, file), "utf8")) as JsonRecord;
  if (typeof asset.version !== "string" || !Array.isArray(asset.screens) || asset.screens.length === 0) {
    throw new Error(`${file} is not a versioned Flow asset with screens.`);
  }
  for (const screen of asset.screens) {
    const record = object(screen, `${file} screen`);
    if (typeof record.id !== "string" || !record.id) throw new Error(`${file} has a screen without an id.`);
    const layout = object(record.layout, `${file}:${record.id} layout`);
    if (layout.type !== "SingleColumnLayout") throw new Error(`${file}:${record.id} must use SingleColumnLayout.`);
    visit(layout, `${file}:${record.id}`);
  }
}

console.log(`Validated ${files.length} canonical WhatsApp Flow assets and ${components} renderer components.`);

function visit(value: JsonRecord, location: string): void {
  const type = value.type;
  if (typeof type === "string") {
    components += 1;
    if (!LAB_SUPPORTED_FLOW_COMPONENTS.has(type)) {
      throw new Error(`UNSUPPORTED TEST RENDERER COMPONENT: ${type} at ${location}.`);
    }
  }
  for (const [key, nested] of Object.entries(value)) {
    if (key === "data") continue;
    if (Array.isArray(nested)) {
      nested.forEach((entry, index) => {
        if (entry && typeof entry === "object" && !Array.isArray(entry)) visit(entry as JsonRecord, `${location}.${key}[${index}]`);
      });
    } else if (nested && typeof nested === "object") {
      visit(nested as JsonRecord, `${location}.${key}`);
    }
  }
}

function object(value: unknown, label: string): JsonRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  return value as JsonRecord;
}
