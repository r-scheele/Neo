import type { HomesAreaCatalogEntry, HomesSafeAreaViewport } from "./types";

/** Mean Earth radius (IUGG), in metres. */
export const EARTH_RADIUS_METERS = 6_371_008.8;

export type HomesCoordinate = { latitude: number; longitude: number };

export function homesCoordinateIsValid(coordinate: HomesCoordinate): boolean {
  return Number.isFinite(coordinate.latitude) && coordinate.latitude >= -90 && coordinate.latitude <= 90
    && Number.isFinite(coordinate.longitude) && coordinate.longitude >= -180 && coordinate.longitude <= 180;
}

/**
 * Great-circle distance in metres. This is straight-line distance on a sphere.
 * It is never a road, walking or transit distance and must not be labelled as
 * one; the Homes match evidence calls it `great_circle` for that reason.
 */
export function homesGreatCircleDistanceMeters(from: HomesCoordinate, to: HomesCoordinate): number {
  if (!homesCoordinateIsValid(from) || !homesCoordinateIsValid(to)) throw new Error("Homes coordinates must be valid.");
  const radians = Math.PI / 180;
  const dLat = (to.latitude - from.latitude) * radians;
  const dLon = (to.longitude - from.longitude) * radians;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(from.latitude * radians) * Math.cos(to.latitude * radians) * Math.sin(dLon / 2) ** 2;
  return EARTH_RADIUS_METERS * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function homesGreatCircleDistanceKm(from: HomesCoordinate, to: HomesCoordinate): number {
  return Math.round(homesGreatCircleDistanceMeters(from, to) / 10) / 100;
}

export function homesMetersToKm(meters: number): number {
  return Math.round(meters / 10) / 100;
}

/* ---- Slippy map tile maths (Web Mercator, XYZ scheme). ---- */

export type HomesTileCoordinate = { x: number; y: number; zoom: number };

export function homesTileCoordinateAt(coordinate: HomesCoordinate, zoom: number): HomesTileCoordinate {
  const scale = 2 ** zoom;
  const clampedZoom = Math.min(20, Math.max(0, Math.trunc(zoom)));
  const latitude = Math.max(-85.05112878, Math.min(85.05112878, coordinate.latitude));
  const x = Math.floor(((coordinate.longitude + 180) / 360) * scale);
  const radians = (latitude * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(radians) + 1 / Math.cos(radians)) / Math.PI) / 2) * scale);
  return { x: Math.min(scale - 1, Math.max(0, x)), y: Math.min(scale - 1, Math.max(0, y)), zoom: clampedZoom };
}

/**
 * The coordinate under a point inside a tile, given the fractional position of
 * that point inside the tile (0..1 on both axes). Used to turn a tap on the
 * map into a latitude and longitude without asking the device for a GPS fix.
 */
export function homesCoordinateInTile(
  tile: { x: number; y: number; zoom: number },
  fractionX: number,
  fractionY: number,
): HomesCoordinate {
  const scale = 2 ** tile.zoom;
  const globalX = tile.x + Math.min(1, Math.max(0, fractionX));
  const globalY = tile.y + Math.min(1, Math.max(0, fractionY));
  const longitude = (globalX / scale) * 360 - 180;
  const n = Math.PI - 2 * Math.PI * (globalY / scale);
  const latitude = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { latitude, longitude };
}

/* ---- Public area projection. ---- */

/**
 * The public description of a private point. It names a coarse area and gives
 * a radius around an approximate centre, never the point itself.
 */
export function homesSafeAreaViewport(area: HomesAreaCatalogEntry): HomesSafeAreaViewport {
  return {
    areaLabel: area.label,
    approximateCenter: { ...area.approximateCenter },
    privacyRadiusMeters: area.privacyRadiusMeters,
    exactCoordinatesDisclosed: false,
    privacyNotice: "The exact location is withheld. The pin you see marks an area, not the address.",
  };
}

/**
 * The area catalog entry closest to a private point, or undefined when the
 * point is outside every catalogued area.
 */
export function homesNearestArea(
  coordinate: HomesCoordinate,
  catalog: readonly HomesAreaCatalogEntry[],
): { area: HomesAreaCatalogEntry; distanceMeters: number } | undefined {
  let best: { area: HomesAreaCatalogEntry; distanceMeters: number } | undefined;
  for (const area of catalog) {
    const distanceMeters = homesGreatCircleDistanceMeters(coordinate, area.approximateCenter);
    if (!best || distanceMeters < best.distanceMeters) best = { area, distanceMeters };
  }
  return best;
}

/**
 * True when a public area label reads like an exact street address. A public
 * label must stay a neighbourhood or district.
 */
export function homesLooksLikeExactStreetAddress(label: string): boolean {
  const value = label.trim();
  if (!value) return false;
  if (/\b\d+\s+[A-Za-z]/i.test(value)) return true;
  if (/\b(street|st\.?|road|rd\.?|avenue|ave\.?|close|avenue|way|lane|ln\.?|drive|dr\.?|boulevard|blvd\.?|estate|compound|block|flat|apartment|suite|plot)\b/i.test(value)) return true;
  if (/\b(house|flat|apartment|unit|shop|block)\s*(no\.?|number)?\s*\d+/i.test(value)) return true;
  return false;
}
