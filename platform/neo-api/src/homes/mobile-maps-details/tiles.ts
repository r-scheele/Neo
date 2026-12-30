import type { ServerResponse } from "node:http";

import { homesMapsProviders } from "./providers/instance";
import { homesProviderFetchBuffer } from "./providers/http";

type TileEntry = { body: Buffer; contentType: string; expiresAt: number };

const TILE_CACHE_KEY = Symbol.for("neo.homes.maps.tile-cache");
/**
 * The OpenStreetMap tile policy asks for at least seven days of caching, and
 * a warm cache keeps the community service free of repeated requests.
 */
const TILE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PROXY_ZOOM = 16;
const MAX_TILES = 512;
const pendingTiles = new Map<string, ReturnType<typeof homesProviderFetchBuffer>>();

function tileCache(): Map<string, TileEntry> {
  const store = globalThis as unknown as Record<symbol, Map<string, TileEntry> | undefined>;
  if (!store[TILE_CACHE_KEY]) store[TILE_CACHE_KEY] = new Map();
  return store[TILE_CACHE_KEY]!;
}

export function homesTileAttribution(): string {
  return homesMapsProviders().tiles?.attribution ?? "© OpenStreetMap contributors";
}

/**
 * Serves one map tile through the backend.
 *
 * Tiles are proxied so a provider key never reaches the app bundle, the
 * request carries an identifying User-Agent, and the tile is cached for the
 * period the tile policy asks for.
 */
export async function homesMapTile(res: ServerResponse, zoom: number, x: number, y: number): Promise<void> {
  const providers = homesMapsProviders();
  const source = providers.tiles;
  if (!source) {
    res.writeHead(503, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end("Map tiles are not configured.");
    return;
  }
  if (!Number.isInteger(zoom) || !Number.isInteger(x) || !Number.isInteger(y)
    || zoom < 0 || zoom > MAX_PROXY_ZOOM || x < 0 || y < 0 || x >= 2 ** zoom || y >= 2 ** zoom) {
    res.writeHead(400, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end("Invalid tile coordinates.");
    return;
  }
  const key = JSON.stringify([source.tileUrlTemplate, source.userAgent, zoom, x, y]);
  const cached = tileCache().get(key);
  if (cached && cached.expiresAt > Date.now()) {
    res.writeHead(200, {
      "content-type": cached.contentType,
      "cache-control": "public, max-age=604800",
      "x-homes-tile-attribution": source.attribution,
    });
    res.end(cached.body);
    return;
  }
  let pending = pendingTiles.get(key);
  if (!pending) {
    const url = source.tileUrlTemplate.replace("{z}", String(zoom)).replace("{x}", String(x)).replace("{y}", String(y));
    pending = homesProviderFetchBuffer(url, undefined, { userAgent: source.userAgent, timeoutMs: 8_000 }).then((result) => {
      if (result.ok) {
        const cache = tileCache();
        if (cache.size >= MAX_TILES) cache.delete(cache.keys().next().value!);
        cache.set(key, { body: result.body, contentType: result.contentType, expiresAt: Date.now() + TILE_TTL_MS });
      }
      return result;
    });
    if (pendingTiles.size < MAX_TILES) {
      pending = pending.finally(() => pendingTiles.delete(key));
      pendingTiles.set(key, pending);
    }
  }
  const outcome = await pending;
  if (!outcome.ok) {
    res.writeHead(502, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end(outcome.message);
    return;
  }
  res.writeHead(200, {
    "content-type": outcome.contentType,
    "cache-control": "public, max-age=604800",
    "x-homes-tile-attribution": source.attribution,
  });
  res.end(outcome.body);
}
