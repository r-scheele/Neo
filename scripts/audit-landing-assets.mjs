import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const html = readFileSync(resolve(root, "landing.html"), "utf8");

const matches = (pattern) => [...html.matchAll(pattern)].map((match) => match[1]);
const assetPaths = [...new Set([
  ...matches(/<img\b[^>]*\bsrc="([^"]+)"/g),
  ...matches(/<source\b[^>]*\bsrcset="([^"]+)"/g),
])];
const sectionTags = [...html.matchAll(/<section\b([^>]*)>/g)].map((match) => ({
  id: match[1].match(/\bid="([^"]+)"/)?.[1] ?? null,
  className: match[1].match(/\bclass="([^"]+)"/)?.[1] ?? null,
}));
const routeAliases = new Map([["/assets/neo-logo.svg", "assets/brand/neo-logo.svg"]]);
const missingAssets = assetPaths.filter((asset) => {
  if (/^https?:\/\//.test(asset)) return false;
  return !existsSync(resolve(root, routeAliases.get(asset) ?? asset.replace(/^\//, "")));
});

const inventory = {
  entryPoint: "landing.html",
  sections: sectionTags,
  imageAssets: assetPaths,
  remoteImages: assetPaths.filter((asset) => /^https?:\/\//.test(asset)),
  forms: matches(/<form\b[^>]*\baction="([^"]+)"/g),
  links: [...new Set(matches(/<a\b[^>]*\bhref="([^"]+)"/g))],
  videos: (html.match(/<video\b/g) ?? []).length,
  gifs: assetPaths.filter((asset) => /\.gif(?:\?|$)/i.test(asset)),
  canvases: (html.match(/<canvas\b/g) ?? []).length,
  missingAssets,
};

console.log(JSON.stringify(inventory, null, 2));

if (missingAssets.length > 0) process.exitCode = 1;
