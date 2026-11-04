/**
 * Web Mercator tile maths for the map view.
 *
 * These are plain functions with no React or platform dependency, so the
 * projection can be checked on its own.
 */

export const TILE_SIZE = 256;

export type HomesMapCoordinate = { latitude: number; longitude: number };

export type HomesTilePlacement = {
  x: number;
  y: number;
  /** Screen position of the tile's top-left corner, in points. */
  left: number;
  top: number;
};

export function homesWorldSize(zoom: number): number {
  return TILE_SIZE * 2 ** zoom;
}

export function homesProjectToWorldPixels(coordinate: HomesMapCoordinate, zoom: number): { x: number; y: number } {
  const size = homesWorldSize(zoom);
  const clamped = Math.max(-85.05112878, Math.min(85.05112878, coordinate.latitude));
  const sine = Math.sin((clamped * Math.PI) / 180);
  return {
    x: ((coordinate.longitude + 180) / 360) * size,
    y: (0.5 - Math.log((1 + sine) / (1 - sine)) / (4 * Math.PI)) * size,
  };
}

export function homesUnprojectFromWorldPixels(pixel: { x: number; y: number }, zoom: number): HomesMapCoordinate {
  const size = homesWorldSize(zoom);
  const longitude = (pixel.x / size) * 360 - 180;
  const n = Math.PI - 2 * Math.PI * (pixel.y / size);
  const latitude = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { latitude, longitude };
}

/**
 * The tiles that cover a viewport centred on a coordinate, with the screen
 * position each one takes.
 */
export function homesVisibleTiles(
  center: HomesMapCoordinate,
  zoom: number,
  width: number,
  height: number,
): HomesTilePlacement[] {
  const centerPixels = homesProjectToWorldPixels(center, zoom);
  const scale = 2 ** zoom;
  const firstX = Math.floor((centerPixels.x - width / 2) / TILE_SIZE);
  const lastX = Math.floor((centerPixels.x + width / 2) / TILE_SIZE);
  const firstY = Math.floor((centerPixels.y - height / 2) / TILE_SIZE);
  const lastY = Math.floor((centerPixels.y + height / 2) / TILE_SIZE);
  const tiles: HomesTilePlacement[] = [];
  for (let y = firstY; y <= lastY; y += 1) {
    for (let x = firstX; x <= lastX; x += 1) {
      if (y < 0 || y >= scale) continue;
      tiles.push({
        x: ((x % scale) + scale) % scale,
        y,
        left: x * TILE_SIZE - centerPixels.x + width / 2,
        top: y * TILE_SIZE - centerPixels.y + height / 2,
      });
    }
  }
  return tiles;
}

/**
 * The coordinate under a point inside the viewport, given its position in
 * points. This is how a tap on the map becomes a latitude and longitude.
 */
export function homesCoordinateAtViewportPoint(
  center: HomesMapCoordinate,
  zoom: number,
  width: number,
  height: number,
  pointX: number,
  pointY: number,
): HomesMapCoordinate {
  const centerPixels = homesProjectToWorldPixels(center, zoom);
  return homesUnprojectFromWorldPixels(
    { x: centerPixels.x + (pointX - width / 2), y: centerPixels.y + (pointY - height / 2) },
    zoom,
  );
}

/** Where a coordinate sits inside the viewport, in points. */
export function homesViewportPointFor(
  center: HomesMapCoordinate,
  zoom: number,
  width: number,
  height: number,
  coordinate: HomesMapCoordinate,
): { x: number; y: number } {
  const centerPixels = homesProjectToWorldPixels(center, zoom);
  const pixels = homesProjectToWorldPixels(coordinate, zoom);
  return {
    x: pixels.x - centerPixels.x + width / 2,
    y: pixels.y - centerPixels.y + height / 2,
  };
}

const EARTH_RADIUS_METERS = 6_371_008.8;

/** How many points a distance in metres covers at this zoom and latitude. */
export function homesMetersToPoints(meters: number, zoom: number, latitude: number): number {
  const circumference = 2 * Math.PI * EARTH_RADIUS_METERS * Math.cos((latitude * Math.PI) / 180);
  if (!Number.isFinite(circumference) || circumference <= 0) return 0;
  return (meters / circumference) * homesWorldSize(zoom);
}
