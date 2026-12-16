// Camera maths shared by the WebGL city and the lightweight map, so district
// markers sit in the same place in both modes. Matrices are column-major.

import { DISTRICTS, districtCentre } from "./config.js";

export const FOV = (30 * Math.PI) / 180;
export const CITY_EXTENT = 60;

export function perspective(fovy, aspect, near, far, shiftX = 0, shiftY = 0) {
  const f = 1 / Math.tan(fovy / 2);
  const nf = 1 / (near - far);
  const out = new Float32Array(16);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = (far + near) * nf;
  out[11] = -1;
  out[14] = 2 * far * near * nf;
  // Shift the image horizontally in clip space (used to keep the focus visible beside the panel).
  out[8] = -shiftX;
  out[9] = -shiftY;
  return out;
}

export function lookAt(eye, target, up = [0, 1, 0]) {
  let zx = eye[0] - target[0], zy = eye[1] - target[1], zz = eye[2] - target[2];
  let len = Math.hypot(zx, zy, zz) || 1;
  zx /= len; zy /= len; zz /= len;
  let xx = up[1] * zz - up[2] * zy, xy = up[2] * zx - up[0] * zz, xz = up[0] * zy - up[1] * zx;
  len = Math.hypot(xx, xy, xz) || 1;
  xx /= len; xy /= len; xz /= len;
  const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
  return new Float32Array([
    xx, yx, zx, 0,
    xy, yy, zy, 0,
    xz, yz, zz, 0,
    -(xx * eye[0] + xy * eye[1] + xz * eye[2]),
    -(yx * eye[0] + yy * eye[1] + yz * eye[2]),
    -(zx * eye[0] + zy * eye[1] + zz * eye[2]),
    1,
  ]);
}

export function multiply(a, b) {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      out[col * 4 + row] = a[row] * b[col * 4] + a[4 + row] * b[col * 4 + 1] + a[8 + row] * b[col * 4 + 2] + a[12 + row] * b[col * 4 + 3];
    }
  }
  return out;
}

export function eyeFor(view) {
  const { target, distance, yaw, pitch } = view;
  return [
    target[0] + Math.sin(yaw) * Math.cos(pitch) * distance,
    target[1] + Math.sin(pitch) * distance,
    target[2] + Math.cos(yaw) * Math.cos(pitch) * distance,
  ];
}

/** Distance at which a sphere of `radius` fits inside the narrower field of view. */
export function fitDistance(radius, aspect, fov = FOV) {
  const vertical = fov / 2;
  const horizontal = Math.atan(Math.tan(vertical) * aspect);
  return radius / Math.sin(Math.min(vertical, horizontal));
}

/**
 * Camera pose for a focus (null = whole city). `panel` reserves room on the right
 * for the conversation panel on wide screens.
 */
export function viewFor(focus, aspect, { panel = false, scene = "meet" } = {}) {
  const narrow = aspect < 0.8;
  if (!focus) {
    const radius = scene === "together" ? CITY_EXTENT * 1.02 : CITY_EXTENT * 0.86;
    return {
      target: [2, 0, 4],
      distance: fitDistance(radius, aspect) * (aspect < 0.8 ? 0.95 : 1.02),
      yaw: scene === "together" ? 0.95 : 0.62,
      pitch: aspect < 0.8 ? 0.92 : 0.8,
      // Wide screens: hero copy sits on the left, the conversation panel on the right.
      shift: aspect > 1.15 ? (panel ? 0.02 : 0.3) : 0,
      // On tall screens the hero copy sits at the top, so the city is drawn lower.
      shiftY: narrow ? (panel ? 0.5 : -0.32) : 0,
    };
  }
  const centre = districtCentre(focus);
  const district = DISTRICTS.find((item) => item.id === focus);
  return {
    target: [centre.x * 0.92, 2, centre.z * 0.92],
    distance: fitDistance(aspect < 0.8 ? 19 : 22, aspect),
    yaw: district.angle + 0.35,
    pitch: 0.62,
    shift: aspect > 1.15 ? (panel ? 0.1 : 0.32) : 0,
    // On tall screens the conversation sheet covers the lower part of the view.
    shiftY: narrow ? (panel ? 0.52 : 0.28) : 0,
  };
}

export function viewProjection(view, aspect) {
  const eye = eyeFor(view);
  const projection = perspective(FOV, aspect, 1, 900, view.shift ?? 0, view.shiftY ?? 0);
  return { matrix: multiply(projection, lookAt(eye, view.target)), eye };
}

/** Project a world point to CSS pixels. */
export function project(matrix, point, width, height) {
  const [x, y, z] = point;
  const cx = matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12];
  const cy = matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13];
  const cw = matrix[3] * x + matrix[7] * y + matrix[11] * z + matrix[15];
  if (cw <= 0.01) return { x: 0, y: 0, visible: false };
  const nx = cx / cw, ny = cy / cw;
  return { x: (nx * 0.5 + 0.5) * width, y: (1 - (ny * 0.5 + 0.5)) * height, visible: nx > -1.1 && nx < 1.1 && ny > -1.1 && ny < 1.1 };
}

/** Shortest-arc interpolation for yaw angles. */
export function lerpAngle(from, to, t) {
  let delta = (to - from) % (Math.PI * 2);
  if (delta > Math.PI) delta -= Math.PI * 2;
  if (delta < -Math.PI) delta += Math.PI * 2;
  return from + delta * t;
}

/** Marker anchor (top of the district's tallest landmark) in world space. */
export function markerPoint(id) {
  const centre = districtCentre(id);
  const heights = { business: 20, stadium: 9, events: 9, shopping: 9, homes: 10, academy: 8, travel: 10, logistics: 8 };
  return [centre.x, heights[id] ?? 8, centre.z];
}
