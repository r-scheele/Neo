// Neo City: a stylised blue-hour city rendered with WebGL2.
//
// Everything is generated procedurally from a fixed seed and the shared district
// contract, so there are no model downloads. Geometry is a handful of primitive
// meshes drawn with instancing (one draw per mesh and pass); windows, roads, water
// and screens are shaded procedurally; vehicles move in the vertex shader. The
// module renders on demand, pauses off-screen, recovers from context loss and
// reports frame times so the page can lower quality or switch to the light map.

import { DISTRICTS, districtCentre } from "./config.js";
import { FOV, eyeFor, lerpAngle, markerPoint, project, viewFor, viewProjection } from "./camera.js";

// ---------------------------------------------------------------- utilities

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** sRGB hex → linear RGB triple. */
function hex(value) {
  const n = parseInt(value.slice(1), 16);
  const lin = (c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return [lin((n >> 16) & 255), lin((n >> 8) & 255), lin(n & 255)];
}

const PALETTE = {
  ground: hex("#3a4352"), plaza: hex("#8c857a"), pad: hex("#5d636f"), road: hex("#252a33"), grass: hex("#3d6a4b"),
  water: hex("#16385a"), walls: ["#ece4d4", "#dccbb0", "#c9b79a", "#e3d6c0", "#b9c3cc", "#d9a48c", "#a9c2b4", "#efe3c7", "#c7c2b8"].map(hex),
  roofs: ["#8b4a39", "#5d6168", "#a9573f", "#6d4a3a"].map(hex), glass: hex("#28435f"), steel: hex("#8e99a5"), concrete: hex("#b8b3aa"),
  tree: ["#2f6a46", "#3b7b4e", "#2c5e43", "#467f4a"].map(hex), trunk: hex("#6a4e3b"), awning: ["#e94f37", "#f2c14e", "#3f88c5", "#44bba4", "#f4efe6", "#d45d79"].map(hex),
  cars: ["#d9d4cc", "#2f3440", "#8a1f2b", "#3d5a80", "#c8c8c8", "#5a6b52", "#1f1f24"].map(hex), danfo: hex("#f2c230"), people: ["#e94f37", "#f2c14e", "#3f88c5", "#44bba4", "#f4efe6", "#d45d79", "#7d5ba6", "#2a9d8f"].map(hex),
  neo: hex("#4cc3ea"), white: hex("#f6f1e6"), containers: ["#a8443a", "#2e6f9e", "#d48a2c", "#3c8d5a", "#6b4f8f", "#b65d2a"].map(hex),
};

// ---------------------------------------------------------------- meshes
// All meshes sit on y = 0 with unit height and a unit footprint centred on x/z.

function pushTri(out, a, b, c, n) {
  out.push(...a, ...n, ...b, ...n, ...c, ...n);
}

function faceNormal(a, b, c) {
  const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
  const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

function quad(out, a, b, c, d) {
  const n = faceNormal(a, b, c);
  pushTri(out, a, b, c, n);
  pushTri(out, a, c, d, n);
}

function boxMesh() {
  const o = [];
  const p = (x, y, z) => [x - 0.5, y, z - 0.5];
  quad(o, p(0, 0, 1), p(1, 0, 1), p(1, 1, 1), p(0, 1, 1));
  quad(o, p(1, 0, 0), p(0, 0, 0), p(0, 1, 0), p(1, 1, 0));
  quad(o, p(1, 0, 1), p(1, 0, 0), p(1, 1, 0), p(1, 1, 1));
  quad(o, p(0, 0, 0), p(0, 0, 1), p(0, 1, 1), p(0, 1, 0));
  quad(o, p(0, 1, 1), p(1, 1, 1), p(1, 1, 0), p(0, 1, 0));
  quad(o, p(0, 0, 0), p(1, 0, 0), p(1, 0, 1), p(0, 0, 1));
  return new Float32Array(o);
}

function cylinderMesh(segments = 12) {
  const o = [];
  for (let i = 0; i < segments; i += 1) {
    const a0 = (i / segments) * Math.PI * 2, a1 = ((i + 1) / segments) * Math.PI * 2;
    const x0 = Math.sin(a0) * 0.5, z0 = Math.cos(a0) * 0.5, x1 = Math.sin(a1) * 0.5, z1 = Math.cos(a1) * 0.5;
    const n0 = [Math.sin(a0), 0, Math.cos(a0)], n1 = [Math.sin(a1), 0, Math.cos(a1)];
    o.push(x0, 0, z0, ...n0, x1, 0, z1, ...n1, x1, 1, z1, ...n1);
    o.push(x0, 0, z0, ...n0, x1, 1, z1, ...n1, x0, 1, z0, ...n0);
    pushTri(o, [0, 1, 0], [x0, 1, z0], [x1, 1, z1], [0, 1, 0]);
  }
  return new Float32Array(o);
}

function coneMesh(segments) {
  const o = [];
  const offset = segments === 4 ? Math.PI / 4 : 0;
  const r = segments === 4 ? Math.SQRT1_2 : 0.5;
  for (let i = 0; i < segments; i += 1) {
    const a0 = offset + (i / segments) * Math.PI * 2, a1 = offset + ((i + 1) / segments) * Math.PI * 2;
    const b0 = [Math.sin(a0) * r, 0, Math.cos(a0) * r], b1 = [Math.sin(a1) * r, 0, Math.cos(a1) * r];
    const apex = [0, 1, 0];
    pushTri(o, b0, b1, apex, faceNormal(b0, b1, apex));
  }
  return new Float32Array(o);
}

function sphereMesh(rings = 8, segments = 14) {
  const o = [];
  const point = (ring, seg) => {
    const phi = (ring / rings) * Math.PI, theta = (seg / segments) * Math.PI * 2;
    const n = [Math.sin(phi) * Math.sin(theta), Math.cos(phi), Math.sin(phi) * Math.cos(theta)];
    return { p: [n[0] * 0.5, n[1] * 0.5 + 0.5, n[2] * 0.5], n };
  };
  for (let r = 0; r < rings; r += 1) {
    for (let s = 0; s < segments; s += 1) {
      const a = point(r, s), b = point(r + 1, s), c = point(r + 1, s + 1), d = point(r, s + 1);
      o.push(...a.p, ...a.n, ...b.p, ...b.n, ...c.p, ...c.n, ...a.p, ...a.n, ...c.p, ...c.n, ...d.p, ...d.n);
    }
  }
  return new Float32Array(o);
}

function vaultMesh(segments = 10) {
  const o = [];
  for (let i = 0; i < segments; i += 1) {
    const a0 = (i / segments) * Math.PI, a1 = ((i + 1) / segments) * Math.PI;
    const y0 = Math.sin(a0), z0 = Math.cos(a0) * 0.5, y1 = Math.sin(a1), z1 = Math.cos(a1) * 0.5;
    const n0 = [0, Math.sin(a0), Math.cos(a0)], n1 = [0, Math.sin(a1), Math.cos(a1)];
    o.push(-0.5, y0, z0, ...n0, 0.5, y0, z0, ...n0, 0.5, y1, z1, ...n1);
    o.push(-0.5, y0, z0, ...n0, 0.5, y1, z1, ...n1, -0.5, y1, z1, ...n1);
    pushTri(o, [0.5, 0, 0], [0.5, y0, z0], [0.5, y1, z1], [1, 0, 0]);
    pushTri(o, [-0.5, 0, 0], [-0.5, y1, z1], [-0.5, y0, z0], [-1, 0, 0]);
  }
  return new Float32Array(o);
}

const MESHES = {
  box: boxMesh,
  cylinder: () => cylinderMesh(12),
  pyramid: () => coneMesh(4),
  cone: () => coneMesh(9),
  sphere: () => sphereMesh(),
  vault: () => vaultMesh(),
};

// ---------------------------------------------------------------- world building

const KIND = { solid: 0, building: 1, water: 2, road: 3, pitch: 4, screen: 5, glass: 6, light: 7, ground: 8, foliage: 9, shadow: 10, crowd: 11 };
const MOTION = { none: 0, ring: 1, shuttle: 2, takeoff: 3, wander: 4, orbit: 5, bob: 6 };
const FLOATS = 24;

class WorldBuilder {
  constructor(quality) {
    this.q = quality;
    this.random = rng(20261216);
    this.batches = new Map();
    this.glows = [];
    this.blockers = [];
  }

  /** Add one instance. Units are metres-ish; rot is yaw in radians. */
  add(mesh, { x = 0, y = 0, z = 0, rot = 0, sx = 1, sy = 1, sz = 1, kind = KIND.solid, color = PALETTE.concrete, district = -1, motion, extra, offset, pass = "solid" }) {
    const key = `${pass}:${mesh}`;
    if (!this.batches.has(key)) this.batches.set(key, { pass, mesh, data: [] });
    const m = motion ?? [0, 0, 0, 0];
    const e = extra ?? [0, 0, this.random() * 100, this.random()];
    const off = offset ?? [0, 0, 0];
    this.batches.get(key).data.push(x, y, z, rot, sx, sy, sz, kind, color[0], color[1], color[2], district, m[0], m[1], m[2], m[3], e[0], e[1], e[2], e[3], off[0], off[1], off[2], 0);
  }

  glow({ x, y, z, size, color, kind = 0, district = -1, motion, offset = [0, 0], phase = this.random() }) {
    this.glows.push(x, y, z, size, color[0], color[1], color[2], kind, ...(motion ?? [0, 0, 0, 0]), offset[0], offset[1], district, phase);
  }

  shadow(x, z, w, d, h, rot = 0) {
    const reach = Math.min(h * 0.42, 9);
    this.add("box", { x: x + reach * 0.5, y: 0.075, z: z + reach * 0.35, rot, sx: w + reach * 0.9, sy: 0.01, sz: d + reach * 0.7, kind: KIND.shadow, pass: "shadow" });
  }

  building({ x, z, w, d, h, rot = 0, color, density = 0.45, district = -1, kind = KIND.building, roof }) {
    this.add("box", { x, y: 0.05, z, rot, sx: w, sy: h, sz: d, kind, color: color ?? this.pick(PALETTE.walls), district, extra: [density, 0, this.random() * 100, 0] });
    if (roof === "pyramid") this.add("pyramid", { x, y: h + 0.05, z, rot, sx: w * 1.12, sy: Math.min(w, d) * 0.42, sz: d * 1.12, color: this.pick(PALETTE.roofs), district });
    else if (roof !== false && h > 3) this.add("box", { x, y: h + 0.05, z, rot, sx: w * 0.4, sy: 0.6, sz: d * 0.35, color: PALETTE.concrete, district });
    this.shadow(x, z, w, d, h, rot);
    this.blockers.push([x, z, Math.max(w, d) * 0.75]);
  }

  tree(x, z, scale = 1, district = -1) {
    const h = (1.4 + this.random() * 0.8) * scale;
    this.add("cylinder", { x, y: 0.05, z, sx: 0.22 * scale, sy: h, sz: 0.22 * scale, color: PALETTE.trunk, district });
    this.add("sphere", { x, y: h * 0.75, z, sx: 1.9 * scale, sy: 1.7 * scale, sz: 1.9 * scale, kind: KIND.foliage, color: this.pick(PALETTE.tree), district });
    this.shadow(x, z, 1.6 * scale, 1.6 * scale, h);
  }

  palm(x, z, scale = 1, district = -1) {
    const h = (3.6 + this.random() * 1.6) * scale;
    this.add("cylinder", { x, y: 0.05, z, sx: 0.2 * scale, sy: h, sz: 0.2 * scale, color: PALETTE.trunk, district });
    const turn = this.random() * Math.PI;
    for (let i = 0; i < 3; i += 1) {
      this.add("box", { x, y: h - 0.05, z, rot: turn + (i * Math.PI) / 3, sx: 3 * scale, sy: 0.14, sz: 0.55 * scale, kind: KIND.foliage, color: PALETTE.tree[1], district });
    }
    this.add("sphere", { x, y: h - 0.35, z, sx: 0.7 * scale, sy: 0.6 * scale, sz: 0.7 * scale, kind: KIND.foliage, color: PALETTE.tree[0], district });
  }

  pick(list) {
    return list[Math.floor(this.random() * list.length) % list.length];
  }

  count(base) {
    return Math.max(1, Math.round(base * this.q.density));
  }

  free(x, z, radius) {
    return this.blockers.every(([bx, bz, br]) => Math.hypot(bx - x, bz - z) > br + radius);
  }
}

const RING_INNER = 21;
const RING_OUTER = 56;
const LAGOON = { x0: -150, x1: 18, z0: -160, z1: -60 };
const SEA_EAST = 68;

function inLagoon(x, z, margin = 0) {
  return x > LAGOON.x0 - margin && x < LAGOON.x1 + margin && z > LAGOON.z0 - margin && z < LAGOON.z1 + margin;
}

function buildGround(b) {
  b.add("box", { x: 0, y: -0.2, z: 0, sx: 520, sy: 0.2, sz: 520, kind: KIND.ground, color: PALETTE.ground, pass: "flat" });
  // Lagoon to the north-west and the sea beyond the harbour.
  b.add("box", { x: (LAGOON.x0 + LAGOON.x1) / 2, y: -0.15, z: (LAGOON.z0 + LAGOON.z1) / 2, sx: LAGOON.x1 - LAGOON.x0, sy: 0.17, sz: LAGOON.z1 - LAGOON.z0, kind: KIND.water, color: PALETTE.water, pass: "flat" });
  b.add("box", { x: SEA_EAST + 90, y: -0.15, z: 0, sx: 180, sy: 0.17, sz: 400, kind: KIND.water, color: PALETTE.water, pass: "flat" });
  // Central plaza.
  b.add("cylinder", { x: 0, y: 0, z: 0, sx: 38, sy: 0.06, sz: 38, kind: KIND.ground, color: PALETTE.plaza, pass: "flat" });
  for (const district of DISTRICTS) {
    const { x, z } = districtCentre(district.id);
    b.add("cylinder", { x, y: 0, z, sx: 25, sy: 0.05, sz: 25, kind: KIND.ground, color: PALETTE.pad, district: DISTRICTS.indexOf(district), pass: "flat" });
  }
}

function buildRoads(b) {
  const ring = (radius, width, segments) => {
    for (let i = 0; i < segments; i += 1) {
      const a = ((i + 0.5) / segments) * Math.PI * 2;
      const length = ((Math.PI * 2 * radius) / segments) * 1.04;
      b.add("box", { x: Math.sin(a) * radius, y: 0.02, z: Math.cos(a) * radius, rot: a, sx: length, sy: 0.06, sz: width, kind: KIND.road, color: PALETTE.road, pass: "flat" });
      if (i % 2 === 0) {
        const lx = Math.sin(a) * (radius + width * 0.75), lz = Math.cos(a) * (radius + width * 0.75);
        b.add("cylinder", { x: lx, y: 0.05, z: lz, sx: 0.12, sy: 3.2, sz: 0.12, color: PALETTE.steel });
        b.glow({ x: lx, y: 3.3, z: lz, size: 2.6, color: hex("#ffc98a"), kind: 1 });
      }
    }
  };
  ring(RING_INNER, 3, 40);
  ring(RING_OUTER, 3.4, 72);
  DISTRICTS.forEach((district) => {
    const a = district.angle + Math.PI / 8;
    const mid = (RING_INNER + RING_OUTER) / 2;
    const length = RING_OUTER - RING_INNER;
    b.add("box", { x: Math.sin(a) * mid, y: 0.02, z: Math.cos(a) * mid, rot: a - Math.PI / 2, sx: length, sy: 0.06, sz: 3, kind: KIND.road, color: PALETTE.road, pass: "flat" });
    for (let i = 1; i < 6; i += 1) {
      const r = RING_INNER + (length * i) / 6;
      const lx = Math.sin(a) * r + Math.cos(a) * 2.1, lz = Math.cos(a) * r - Math.sin(a) * 2.1;
      b.add("cylinder", { x: lx, y: 0.05, z: lz, sx: 0.12, sy: 3.2, sz: 0.12, color: PALETTE.steel });
      b.glow({ x: lx, y: 3.3, z: lz, size: 2.6, color: hex("#ffc98a"), kind: 1 });
    }
    b.blockers.push(...Array.from({ length: 8 }, (_, i) => {
      const r = RING_INNER + (length * i) / 7;
      return [Math.sin(a) * r, Math.cos(a) * r, 2.6];
    }));
  });
  for (let i = 0; i < 40; i += 1) {
    const a = (i / 40) * Math.PI * 2;
    b.blockers.push([Math.sin(a) * RING_INNER, Math.cos(a) * RING_INNER, 2.4]);
  }
  for (let i = 0; i < 72; i += 1) {
    const a = (i / 72) * Math.PI * 2;
    b.blockers.push([Math.sin(a) * RING_OUTER, Math.cos(a) * RING_OUTER, 2.6]);
  }
}

function vehicle(b, { motion, color, bus = false, phase, district = -1 }) {
  const length = bus ? 2.6 : 1.7;
  const extra = [0, 0, 0, phase];
  b.add("box", { y: 0.1, sx: length, sy: bus ? 1.05 : 0.55, sz: 0.85, color, motion, extra, district });
  b.add("box", { y: 0.1, sx: bus ? 2.2 : 0.95, sy: bus ? 0.2 : 0.42, sz: 0.78, color: bus ? hex("#2a2a2a") : hex("#1d2430"), motion, extra, offset: [bus ? 0 : -0.1, bus ? 0.95 : 0.55, 0], district });
  b.glow({ x: 0, y: 0.45, z: 0, size: 1.1, color: hex("#fff3d6"), kind: 3, motion, offset: [length * 0.5, 0.28], phase });
  b.glow({ x: 0, y: 0.45, z: 0, size: 1.1, color: hex("#fff3d6"), kind: 3, motion, offset: [length * 0.5, -0.28], phase });
  b.glow({ x: 0, y: 0.45, z: 0, size: 0.8, color: hex("#ff4a3a"), kind: 3, motion, offset: [-length * 0.5, 0.3], phase });
  b.glow({ x: 0, y: 0.45, z: 0, size: 0.8, color: hex("#ff4a3a"), kind: 3, motion, offset: [-length * 0.5, -0.3], phase });
}

function buildTraffic(b) {
  const lanes = [
    [RING_INNER - 0.75, 0.075], [RING_INNER + 0.75, -0.06],
    [RING_OUTER - 0.85, 0.05], [RING_OUTER + 0.85, -0.045],
  ];
  for (const [radius, speed] of lanes) {
    const cars = b.count(radius > 40 ? 14 : 7);
    for (let i = 0; i < cars; i += 1) {
      const bus = b.random() < 0.22;
      vehicle(b, { motion: [MOTION.ring, (i / cars) * Math.PI * 2 + b.random() * 0.3, radius, speed * (0.85 + b.random() * 0.3)], color: bus ? PALETTE.danfo : b.pick(PALETTE.cars), bus, phase: 0 });
    }
  }
  DISTRICTS.forEach((district) => {
    const a = district.angle + Math.PI / 8;
    const travel = a - Math.PI / 2;
    for (let i = 0; i < b.count(2); i += 1) {
      vehicle(b, { motion: [MOTION.shuttle, travel, RING_OUTER - RING_INNER - 2, 2.4 + b.random()], color: b.pick(PALETTE.cars), bus: b.random() < 0.3, phase: b.random() });
      const last = b.batches.get("solid:box").data;
      // Anchor the shuttle start on the inner ring of this avenue.
      for (let k = 0; k < 2; k += 1) {
        const base = last.length - FLOATS * (2 - k);
        last[base] = Math.sin(a) * (RING_INNER + 1);
        last[base + 2] = Math.cos(a) * (RING_INNER + 1);
      }
      for (let k = 0; k < 4; k += 1) {
        const base = b.glows.length - 16 * (4 - k);
        b.glows[base] = Math.sin(a) * (RING_INNER + 1);
        b.glows[base + 2] = Math.cos(a) * (RING_INNER + 1);
      }
    }
  });
}

function buildLandmark(b) {
  b.add("cylinder", { x: 0, y: 0.05, z: 0, sx: 11, sy: 1.1, sz: 11, color: hex("#cfc6b6") });
  b.add("cylinder", { x: 0, y: 1.15, z: 0, sx: 7.4, sy: 0.12, sz: 7.4, kind: KIND.light, color: PALETTE.neo, extra: [0, 0.6, 0, 0] });
  const segments = [[4.2, 7, 1.2], [3.2, 6, 8.2], [2.2, 5, 14.2]];
  for (const [r, h, y] of segments) {
    b.add("cylinder", { x: 0, y, z: 0, sx: r, sy: h, sz: r, kind: KIND.glass, color: hex("#2f5574"), extra: [0.75, 0, 7, 0] });
    b.add("cylinder", { x: 0, y: y + h - 0.12, z: 0, sx: r + 0.3, sy: 0.18, sz: r + 0.3, color: PALETTE.white });
  }
  b.add("cone", { x: 0, y: 19.2, z: 0, sx: 1.6, sy: 3, sz: 1.6, color: PALETTE.white });
  b.add("sphere", { x: 0, y: 21.2, z: 0, sx: 2.4, sy: 2.4, sz: 2.4, kind: KIND.light, color: PALETTE.neo, extra: [0, 1.6, 0, 1] });
  const ring = (radius, y, count, speed) => {
    for (let i = 0; i < count; i += 1) {
      b.add("box", { x: 0, y, z: 0, sx: 1.3, sy: 0.28, sz: 0.4, kind: KIND.light, color: PALETTE.neo, motion: [MOTION.orbit, (i / count) * Math.PI * 2, radius, speed], extra: [0, 0.9, 0, 1] });
    }
  };
  ring(6.4, 11.5, b.q.density > 0.7 ? 34 : 22, 0.12);
  ring(4.6, 17.2, b.q.density > 0.7 ? 26 : 16, -0.18);
  b.glow({ x: 0, y: 22.4, z: 0, size: 16, color: PALETTE.neo, kind: 5 });
  b.glow({ x: 0, y: 1.4, z: 0, size: 12, color: PALETTE.neo, kind: 5 });
  b.shadow(0, 0, 6, 6, 22);
  b.blockers.push([0, 0, 19]);
  for (let i = 0; i < 12; i += 1) {
    const a = (i / 12) * Math.PI * 2;
    b.palm(Math.sin(a) * 14.5, Math.cos(a) * 14.5, 0.9);
  }
}

// District builders work in world space around the district centre.
function around(id) {
  const { x, z } = districtCentre(id);
  return { cx: x, cz: z, d: DISTRICTS.findIndex((district) => district.id === id) };
}

function buildShopping(b) {
  const { cx, cz, d } = around("shopping");
  b.building({ x: cx - 4.5, z: cz - 2.5, w: 9, d: 6, h: 5.2, district: d, color: hex("#efe3c7"), density: 0.25 });
  b.add("box", { x: cx - 4.5, y: 0.9, z: cz - 2.5, sx: 9.15, sy: 0.9, sz: 6.15, kind: KIND.screen, color: hex("#ef5b24"), district: d, extra: [0, 1, 3, 0] });
  b.add("box", { x: cx - 4.5, y: 5.3, z: cz + 0.2, sx: 5.5, sy: 2.4, sz: 0.3, kind: KIND.screen, color: hex("#ef5b24"), district: d, extra: [0, 1.2, 9, 0] });
  for (let row = 0; row < 4; row += 1) {
    for (let col = 0; col < 4; col += 1) {
      const x = cx + 2.2 + col * 2.3, z = cz - 5 + row * 2.4;
      b.add("box", { x, y: 0.05, z, sx: 1.3, sy: 0.85, sz: 1.3, color: hex("#8a6a4f"), district: d });
      b.add("pyramid", { x, y: 0.85, z, sx: 1.9, sy: 0.75, sz: 1.9, color: b.pick(PALETTE.awning), district: d });
      if ((row + col) % 2 === 0) b.glow({ x, y: 1.5, z, size: 1.6, color: hex("#ffd18a"), kind: 2, district: d });
    }
  }
  b.blockers.push([cx + 5.6, cz - 1.4, 6]);
  for (let i = 0; i < 6; i += 1) {
    const x = cx - 9 + i * 3.3, z = cz + 7.5, h = 3 + b.random() * 3;
    b.building({ x, z, w: 3, d: 3, h, district: d, density: 0.5 });
    b.add("box", { x, y: 0.4, z: z - 1.55, sx: 2.6, sy: 0.15, sz: 0.5, kind: KIND.solid, color: b.pick(PALETTE.awning), district: d });
    b.add("box", { x, y: 0.05, z: z - 1.51, sx: 2.4, sy: 0.8, sz: 0.05, kind: KIND.light, color: hex("#ffcf8a"), district: d, extra: [0, 0.8, 0, 0] });
  }
  for (let i = 0; i < b.count(26); i += 1) {
    b.add("cylinder", { x: cx + 1 + b.random() * 10, y: 0.05, z: cz - 6 + b.random() * 11, sx: 0.34, sy: 0.95, sz: 0.34, color: b.pick(PALETTE.people), district: d, motion: [MOTION.wander, 0, 0.4 + b.random() * 1.2, 0.25 + b.random() * 0.4] });
  }
  for (let i = 0; i < 5; i += 1) b.tree(cx - 10 + i * 4.6, cz + 11, 0.8, d);
}

function buildHomes(b) {
  const { cx, cz, d } = around("homes");
  const wall = hex("#d8cdb9");
  b.add("box", { x: cx, y: 0.05, z: cz - 10.5, sx: 21, sy: 0.9, sz: 0.25, color: wall, district: d });
  b.add("box", { x: cx, y: 0.05, z: cz + 10.5, sx: 21, sy: 0.9, sz: 0.25, color: wall, district: d });
  b.add("box", { x: cx - 10.5, y: 0.05, z: cz, sx: 0.25, sy: 0.9, sz: 21, color: wall, district: d });
  b.add("box", { x: cx + 10.5, y: 0.05, z: cz + 4, sx: 0.25, sy: 0.9, sz: 13, color: wall, district: d });
  const spots = [[-6.5, -6.5], [0, -6.5], [6.5, -6.5], [-6.5, 0], [-6.5, 6.5], [0, 6.5], [6.5, 6.5]];
  for (const [ox, oz] of spots) {
    b.building({ x: cx + ox, z: cz + oz, w: 3.4, d: 3.8, h: 2.9, district: d, density: 0.6, roof: "pyramid", color: b.pick([PALETTE.walls[0], PALETTE.walls[3], PALETTE.walls[7], PALETTE.walls[5]]) });
  }
  b.add("box", { x: cx, y: 0.05, z: cz, sx: 5.2, sy: 0.08, sz: 4, color: hex("#d9d2c3"), district: d });
  b.add("box", { x: cx, y: 0.1, z: cz, sx: 4.2, sy: 0.05, sz: 3, kind: KIND.water, color: hex("#2c8fb0"), district: d });
  for (const [ox, oz] of [[6.8, 0.5], [6.8, -2.8]]) {
    const h = 8.5;
    b.building({ x: cx + ox, z: cz + oz, w: 3.2, d: 3, h, district: d, density: 0.55, color: hex("#ece4d4"), roof: false });
    for (let f = 1; f < 3; f += 1) b.add("box", { x: cx + ox, y: f * 2.8, z: cz + oz, sx: 3.6, sy: 0.12, sz: 3.4, color: PALETTE.white, district: d });
  }
  for (let i = 0; i < b.count(10); i += 1) {
    const a = (i / 10) * Math.PI * 2;
    b.palm(cx + Math.sin(a) * 9.2, cz + Math.cos(a) * 9.2, 0.75, d);
  }
  b.blockers.push([cx, cz, 12]);
}

function buildBusiness(b) {
  const { cx, cz, d } = around("business");
  const towers = [[-4, -4, 4.4, 24], [3, -5, 4, 17], [-5, 3.5, 3.6, 13], [4, 3, 4.6, 20], [0, 8.5, 3.4, 10], [8.5, -1, 3.2, 14]];
  towers.forEach(([ox, oz, w, h], index) => {
    b.building({ x: cx + ox, z: cz + oz, w, d: w, h, district: d, kind: KIND.glass, color: index % 2 ? PALETTE.glass : hex("#33506e"), density: 0.55, roof: false });
    b.add("box", { x: cx + ox, y: h + 0.05, z: cz + oz, sx: w * 0.92, sy: 0.35, sz: w * 0.92, kind: KIND.light, color: index === 0 ? PALETTE.neo : hex("#a3b8ff"), district: d, extra: [0, 0.45, 0, 0] });
  });
  b.glow({ x: cx - 4, y: 25, z: cz - 4, size: 4, color: hex("#ff5a4f"), kind: 4, district: d });
  b.building({ x: cx - 6.5, z: cz + 8.5, w: 5.5, d: 3.6, h: 3.4, district: d, color: hex("#e8e1d3"), density: 0.3 });
  for (let i = 0; i < 5; i += 1) b.add("cylinder", { x: cx - 8.7 + i * 1.1, y: 0.05, z: cz + 6.5, sx: 0.35, sy: 3.2, sz: 0.35, color: PALETTE.white, district: d });
  b.blockers.push([cx, cz, 12]);
}

function buildLogistics(b) {
  const { cx, cz, d } = around("logistics");
  for (const oz of [-5, 3]) {
    b.add("box", { x: cx - 3, y: 0.05, z: cz + oz, sx: 9, sy: 3.2, sz: 5, color: PALETTE.steel, district: d });
    b.add("vault", { x: cx - 3, y: 3.25, z: cz + oz, sx: 9, sy: 1.5, sz: 5, color: hex("#9aa5b1"), district: d });
    b.shadow(cx - 3, cz + oz, 9, 5, 4.5);
    for (let i = 0; i < 3; i += 1) b.add("box", { x: cx - 6 + i * 3, y: 0.05, z: cz + oz + 2.52, sx: 1.8, sy: 1.8, sz: 0.05, kind: KIND.light, color: hex("#ffd27a"), district: d, extra: [0, 0.9, 0, 0] });
  }
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 3; col += 1) {
      for (let level = 0; level < 2 + ((row + col) % 2); level += 1) {
        b.add("box", { x: cx + 4.5 + col * 2.6, y: 0.05 + level * 1.05, z: cz - 6 + row * 1.3, sx: 2.4, sy: 1, sz: 1.1, color: b.pick(PALETTE.containers), district: d });
      }
    }
  }
  b.add("box", { x: cx + 6, y: 0.05, z: cz + 6, sx: 0.5, sy: 8, sz: 0.5, color: hex("#e2a33a"), district: d });
  b.add("box", { x: cx + 9.5, y: 0.05, z: cz + 6, sx: 0.5, sy: 8, sz: 0.5, color: hex("#e2a33a"), district: d });
  b.add("box", { x: cx + 6.8, y: 8, z: cz + 6, sx: 9, sy: 0.6, sz: 0.7, color: hex("#e2a33a"), district: d });
  for (let i = 0; i < b.count(4); i += 1) {
    vehicle(b, { motion: [MOTION.wander, 0, 3 + i * 0.8, 0.16 + i * 0.03], color: i % 2 ? PALETTE.white : PALETTE.danfo, bus: i % 2 === 0, phase: i * 0.25, district: d });
    const data = b.batches.get("solid:box").data;
    for (let k = 0; k < 2; k += 1) {
      data[data.length - FLOATS * (2 - k)] = cx - 1;
      data[data.length - FLOATS * (2 - k) + 2] = cz + 9.5;
    }
    for (let k = 0; k < 4; k += 1) {
      b.glows[b.glows.length - 16 * (4 - k)] = cx - 1;
      b.glows[b.glows.length - 16 * (4 - k) + 2] = cz + 9.5;
    }
  }
  b.blockers.push([cx, cz, 12]);
}

function buildStadium(b) {
  const { cx, cz, d } = around("stadium");
  const rot = Math.atan2(cx, cz) + Math.PI / 2;
  const cos = Math.cos(rot), sin = Math.sin(rot);
  const place = (lx, lz) => [cx + lx * cos + lz * sin, cz - lx * sin + lz * cos];
  const [px, pz] = place(0, 0);
  b.add("box", { x: px, y: 0.05, z: pz, rot, sx: 13, sy: 0.08, sz: 8.2, kind: KIND.pitch, color: hex("#3f8a4c"), district: d });
  const segments = b.q.density > 0.7 ? 30 : 22;
  for (let i = 0; i < segments; i += 1) {
    const a = (i / segments) * Math.PI * 2;
    for (const [rx, rz, h, depth] of [[8.4, 5.8, 2.4, 2], [10.4, 7.6, 4.4, 2.2]]) {
      const lx = Math.cos(a) * rx, lz = Math.sin(a) * rz;
      const [x, z] = place(lx, lz);
      const tangent = Math.atan2(-Math.sin(a) * rx, Math.cos(a) * rz);
      b.add("box", { x, y: 0.05, z, rot: rot + tangent + Math.PI / 2, sx: ((Math.PI * 2 * ((rx + rz) / 2)) / segments) * 1.12, sy: h, sz: depth, color: hex("#cbc5bb"), district: d });
      if (rx < 9) {
        for (let k = 0; k < (b.q.density > 0.7 ? 2 : 1); k += 1) {
          const [cxw, czw] = place(Math.cos(a) * (rx + 0.2), Math.sin(a) * (rz + 0.2));
          b.add("box", { x: cxw + (b.random() - 0.5), y: h + 0.02, z: czw + (b.random() - 0.5), sx: 0.4, sy: 0.4, sz: 0.4, kind: KIND.crowd, color: b.pick(PALETTE.people), district: d, motion: [MOTION.bob, 0, 0.12, 3 + b.random() * 2] });
        }
      }
    }
  }
  for (const [lx, lz] of [[-9.6, -7.2], [9.6, -7.2], [-9.6, 7.2], [9.6, 7.2]]) {
    const [x, z] = place(lx, lz);
    b.add("cylinder", { x, y: 0.05, z, sx: 0.36, sy: 12, sz: 0.36, color: PALETTE.steel, district: d });
    b.add("box", { x, y: 12, z, rot, sx: 1.8, sy: 0.9, sz: 0.4, kind: KIND.light, color: hex("#f4f8ff"), district: d, extra: [0, 1.2, 0, 0] });
    b.glow({ x, y: 12.4, z, size: 7, color: hex("#eaf3ff"), kind: 2, district: d });
  }
  const [sx, sz] = place(0, -9.4);
  b.add("box", { x: sx, y: 4.6, z: sz, rot, sx: 4.4, sy: 2.2, sz: 0.3, kind: KIND.screen, color: hex("#7bd389"), district: d, extra: [0, 1.1, 5, 0] });
  b.shadow(cx, cz, 18, 14, 5);
  b.blockers.push([cx, cz, 12.5]);
}

function buildEvents(b) {
  const { cx, cz, d } = around("events");
  b.add("sphere", { x: cx, y: -4.6, z: cz - 1.5, sx: 13, sy: 10, sz: 13, color: hex("#ddd6e6"), district: d });
  b.add("cylinder", { x: cx, y: 0.05, z: cz - 1.5, sx: 13.4, sy: 0.5, sz: 13.4, kind: KIND.light, color: hex("#ff6fa5"), district: d, extra: [0, 0.8, 0, 1] });
  b.add("box", { x: cx, y: 0.05, z: cz + 5.6, sx: 5.6, sy: 2.2, sz: 2.4, color: hex("#efe7f2"), district: d });
  b.add("box", { x: cx, y: 2.2, z: cz + 5.6, sx: 6.4, sy: 0.3, sz: 3.2, kind: KIND.light, color: hex("#ff6fa5"), district: d, extra: [0, 0.7, 0, 1] });
  b.add("box", { x: cx + 7.5, y: 1.2, z: cz + 3, rot: -0.6, sx: 5.2, sy: 3, sz: 0.3, kind: KIND.screen, color: hex("#ff6fa5"), district: d, extra: [0, 1.2, 11, 0] });
  b.add("box", { x: cx + 7.5, y: 0.05, z: cz + 3, rot: -0.6, sx: 0.3, sy: 1.2, sz: 0.3, color: PALETTE.steel, district: d });
  b.shadow(cx, cz - 1.5, 12, 12, 5);
  for (const [ox, oz, hue] of [[-7, 6, "#ff6fa5"], [-4, 8.5, "#b48cff"], [4, 8.5, "#5cc8ff"], [7.5, -6, "#ff6fa5"]]) {
    b.glow({ x: cx + ox, y: 1.2, z: cz + oz, size: 4, color: hex(hue), kind: 2, district: d });
  }
  for (let i = 0; i < b.count(10); i += 1) {
    const x = cx - 9 + (i % 5) * 1.6, z = cz + 9 + Math.floor(i / 5) * 2.2;
    b.add("box", { x, y: 0.1, z, rot: Math.PI / 2, sx: 1.7, sy: 0.55, sz: 0.85, color: b.pick(PALETTE.cars), district: d });
    b.add("box", { x: x + 0.1, y: 0.65, z, rot: Math.PI / 2, sx: 0.95, sy: 0.4, sz: 0.78, color: hex("#1d2430"), district: d });
  }
  b.blockers.push([cx, cz, 12.5]);
}

function buildTravel(b) {
  const { cx, cz, d } = around("travel");
  const out = Math.atan2(cx, cz);
  const rot = out + Math.PI / 2;
  const fx = Math.sin(out), fz = Math.cos(out);
  const rx = Math.cos(out), rz = -Math.sin(out);
  const at = (forward, right) => [cx + fx * forward + rx * right, cz + fz * forward + rz * right];
  const [tx, tz] = at(-2, 2);
  b.add("box", { x: tx, y: 0.05, z: tz, rot, sx: 13, sy: 2.8, sz: 5, kind: KIND.glass, color: hex("#35546f"), district: d, extra: [0.4, 0, 21, 0] });
  b.add("vault", { x: tx, y: 2.85, z: tz, rot, sx: 13.4, sy: 1.5, sz: 6, color: PALETTE.white, district: d });
  b.shadow(tx, tz, 13, 6, 4);
  const [ctx, ctz] = at(-3, -6);
  b.add("cylinder", { x: ctx, y: 0.05, z: ctz, sx: 1.3, sy: 9, sz: 1.3, color: PALETTE.white, district: d });
  b.add("cylinder", { x: ctx, y: 9, z: ctz, sx: 2.6, sy: 1.3, sz: 2.6, kind: KIND.glass, color: hex("#35546f"), district: d, extra: [0.9, 0, 3, 0] });
  b.add("cone", { x: ctx, y: 10.3, z: ctz, sx: 2.8, sy: 0.8, sz: 2.8, color: PALETTE.white, district: d });
  b.glow({ x: ctx, y: 11.4, z: ctz, size: 2.2, color: hex("#ff5a4f"), kind: 4, district: d });
  const [rwx, rwz] = at(5, -1);
  b.add("box", { x: rwx, y: 0.06, z: rwz, rot, sx: 26, sy: 0.05, sz: 2.4, kind: KIND.road, color: hex("#20252d"), district: d });
  for (let i = -6; i <= 6; i += 1) {
    for (const side of [-1.35, 1.35]) {
      const [lx, lz] = at(5 + side, -1 + i * 2);
      b.glow({ x: lx, y: 0.2, z: lz, size: 0.9, color: hex("#8fd3ff"), kind: 2, district: d });
    }
  }
  const plane = (motion, [x, z], heading, phase) => {
    const extra = [0, 0, 0, phase];
    const white = PALETTE.white;
    b.add("box", { x, y: 0.5, z, rot: heading, sx: 4.2, sy: 0.75, sz: 0.75, color: white, district: d, motion, extra });
    b.add("box", { x, y: 0.5, z, rot: heading, sx: 1, sy: 0.12, sz: 4.6, color: white, district: d, motion, extra, offset: [0.2, 0.3, 0] });
    b.add("box", { x, y: 0.5, z, rot: heading, sx: 0.7, sy: 1, sz: 0.12, color: hex("#4cc3ea"), district: d, motion, extra, offset: [-1.8, 0.6, 0] });
    b.glow({ x, y: 1.6, z, size: 1.2, color: hex("#ff5a4f"), kind: 6, district: d, motion, offset: [-1.9, 0], phase });
  };
  plane([0, 0, 0, 0], at(-1, 5.5), out, 0);
  const [sx, sz] = at(-7, -1);
  plane([MOTION.takeoff, out + Math.PI / 2, 34, 0.045], [sx, sz], 0, 0);
  b.blockers.push([cx, cz, 13]);
}

function buildAcademy(b) {
  const { cx, cz, d } = around("academy");
  const cream = hex("#efe3c7"), terracotta = hex("#c97b5d");
  b.building({ x: cx - 2, z: cz - 5.5, w: 12, d: 3, h: 5.2, district: d, color: cream, density: 0.7, roof: false });
  b.building({ x: cx - 6.5, z: cz, w: 3, d: 8, h: 5.2, district: d, color: terracotta, density: 0.7, roof: false });
  b.building({ x: cx + 2.5, z: cz, w: 3, d: 8, h: 5.2, district: d, color: terracotta, density: 0.7, roof: false });
  b.add("box", { x: cx - 2, y: 5.25, z: cz - 5.5, sx: 12.4, sy: 0.25, sz: 3.4, color: PALETTE.white, district: d });
  b.add("cylinder", { x: cx - 2, y: 0.05, z: cz + 1, sx: 0.12, sy: 6.5, sz: 0.12, color: PALETTE.white, district: d });
  const green = hex("#1f8a4c");
  b.add("box", { x: cx - 1.4, y: 5.6, z: cz + 1, sx: 0.4, sy: 0.75, sz: 0.04, color: green, district: d });
  b.add("box", { x: cx - 1, y: 5.6, z: cz + 1, sx: 0.4, sy: 0.75, sz: 0.04, color: PALETTE.white, district: d });
  b.add("box", { x: cx - 0.6, y: 5.6, z: cz + 1, sx: 0.4, sy: 0.75, sz: 0.04, color: green, district: d });
  b.add("box", { x: cx + 7.5, y: 0.05, z: cz + 1, sx: 5.4, sy: 0.07, sz: 9, kind: KIND.pitch, color: hex("#4c8b4f"), district: d });
  b.add("box", { x: cx - 2, y: 0.1, z: cz + 7.5, rot: 0, sx: 3.2, sy: 1.2, sz: 1.1, color: PALETTE.danfo, district: d });
  for (let i = 0; i < 6; i += 1) b.tree(cx - 9 + i * 3.3, cz + 10.5, 0.75, d);
  for (let i = 0; i < b.count(14); i += 1) {
    b.add("cylinder", { x: cx - 4 + b.random() * 5, y: 0.05, z: cz - 2 + b.random() * 5, sx: 0.3, sy: 0.8, sz: 0.3, color: b.pick([hex("#3d5a80"), hex("#f4efe6"), hex("#7d5ba6")]), district: d, motion: [MOTION.wander, 0, 0.5 + b.random(), 0.3 + b.random() * 0.3] });
  }
  b.blockers.push([cx, cz, 12.5]);
}

function buildBridgeAndWater(b) {
  // A long bridge across the lagoon, with traffic, and ferries.
  const angle = Math.PI * 1.12;
  const startR = 60, length = 120;
  const dir = [Math.sin(angle), Math.cos(angle)];
  const mid = startR + length / 2;
  const rot = angle - Math.PI / 2;
  b.add("box", { x: dir[0] * mid, y: 1.2, z: dir[1] * mid, rot, sx: length, sy: 0.4, sz: 3.6, kind: KIND.road, color: hex("#2c313b") });
  for (let i = 0; i < 16; i += 1) {
    const r = startR + 4 + i * 7.4;
    b.add("box", { x: dir[0] * r, y: -0.1, z: dir[1] * r, rot, sx: 0.6, sy: 1.3, sz: 2.4, color: PALETTE.concrete });
    if (i % 2 === 0) b.glow({ x: dir[0] * r + dir[1] * 2, y: 2.6, z: dir[1] * r - dir[0] * 2, size: 2.4, color: hex("#ffc98a"), kind: 1 });
  }
  for (let i = 0; i < b.count(6); i += 1) {
    const phase = i / 6;
    vehicle(b, { motion: [MOTION.shuttle, rot, length - 4, 4 + b.random() * 2], color: i % 3 === 0 ? PALETTE.danfo : b.pick(PALETTE.cars), bus: i % 3 === 0, phase });
    const data = b.batches.get("solid:box").data;
    for (let k = 0; k < 2; k += 1) {
      const base = data.length - FLOATS * (2 - k);
      data[base] = dir[0] * (startR + 2);
      data[base + 1] += 1.4;
      data[base + 2] = dir[1] * (startR + 2);
    }
    for (let k = 0; k < 4; k += 1) {
      const base = b.glows.length - 16 * (4 - k);
      b.glows[base] = dir[0] * (startR + 2);
      b.glows[base + 1] += 1.4;
      b.glows[base + 2] = dir[1] * (startR + 2);
    }
  }
  for (let i = 0; i < b.count(4); i += 1) {
    const x = -90 + i * 22, z = -78 - (i % 2) * 14;
    const motion = [MOTION.shuttle, 0.2 + i * 0.3, 30, 1.4];
    b.add("box", { x, y: -0.05, z, sx: 3, sy: 0.7, sz: 1.2, color: PALETTE.white, motion, extra: [0, 0, 0, i * 0.2] });
    b.add("box", { x, y: -0.05, z, sx: 1.4, sy: 0.6, sz: 1, color: hex("#3d5a80"), motion, extra: [0, 0, 0, i * 0.2], offset: [-0.3, 0.7, 0] });
    b.glow({ x, y: 1.3, z, size: 1.4, color: hex("#fff3d6"), kind: 3, motion, offset: [0, 0], phase: i * 0.2 });
  }
}

function buildFiller(b) {
  const target = b.count(320);
  let placed = 0;
  for (let attempt = 0; attempt < target * 8 && placed < target; attempt += 1) {
    const r = 22 + b.random() * 92;
    const a = b.random() * Math.PI * 2;
    const x = Math.sin(a) * r, z = Math.cos(a) * r;
    if (inLagoon(x, z, 3) || x > SEA_EAST - 3) continue;
    const near = DISTRICTS.some((district) => {
      const c = districtCentre(district.id);
      return Math.hypot(c.x - x, c.z - z) < 14.5;
    });
    if (near || Math.hypot(x, z) < 20) continue;
    const w = 2.2 + b.random() * 2.6, depth = 2.2 + b.random() * 2.4;
    if (!b.free(x, z, Math.max(w, depth) * 0.7)) continue;
    const far = r > 60;
    const h = far ? 2 + b.random() * (b.random() < 0.15 ? 14 : 6) : 2.2 + b.random() * (b.random() < 0.2 ? 9 : 4.5);
    b.building({ x, z, w, d: depth, h, rot: a + (b.random() < 0.5 ? 0 : Math.PI / 2), density: far ? 0.28 : 0.42, roof: b.random() < 0.35 ? "pyramid" : undefined });
    placed += 1;
  }
  let trees = 0;
  for (let attempt = 0; attempt < 1600 && trees < b.count(150); attempt += 1) {
    const r = 22 + b.random() * 80;
    const a = b.random() * Math.PI * 2;
    const x = Math.sin(a) * r, z = Math.cos(a) * r;
    if (inLagoon(x, z, 1) || x > SEA_EAST - 1 || !b.free(x, z, 1)) continue;
    if (DISTRICTS.some((district) => { const c = districtCentre(district.id); return Math.hypot(c.x - x, c.z - z) < 13.5; })) continue;
    if (b.random() < 0.45) b.palm(x, z, 0.8); else b.tree(x, z, 0.85);
    b.blockers.push([x, z, 1.2]);
    trees += 1;
  }
}

function buildWorld(quality) {
  const b = new WorldBuilder(quality);
  buildGround(b);
  buildRoads(b);
  buildLandmark(b);
  buildShopping(b);
  buildHomes(b);
  buildBusiness(b);
  buildLogistics(b);
  buildStadium(b);
  buildEvents(b);
  buildTravel(b);
  buildAcademy(b);
  buildBridgeAndWater(b);
  buildTraffic(b);
  buildFiller(b);
  return b;
}

// ---------------------------------------------------------------- shaders

const MOTION_GLSL = `
vec3 applyMotion(vec4 m, vec3 base, float phase, out float heading) {
  heading = 0.0;
  int type = int(m.x + 0.5);
  if (type == 1) {
    float a = m.y + uTime * m.w;
    heading = a + (m.w < 0.0 ? 3.14159265 : 0.0);
    return vec3(sin(a) * m.z, base.y, cos(a) * m.z);
  }
  if (type == 2) {
    float s = fract(uTime * m.w / max(m.z, 1.0) * 0.5 + phase);
    vec2 dir = vec2(cos(m.y), -sin(m.y));
    vec2 side = vec2(sin(m.y), cos(m.y));
    float back = step(0.5, s);
    float d = mix(s * 2.0, 2.0 - s * 2.0, back) * m.z;
    heading = m.y + back * 3.14159265;
    vec2 p = base.xz + dir * d + side * mix(-0.8, 0.8, back);
    return vec3(p.x, base.y, p.y);
  }
  if (type == 3) {
    float s = fract(uTime * m.w + phase);
    vec2 dir = vec2(cos(m.y), -sin(m.y));
    heading = m.y;
    vec2 p = base.xz + dir * s * m.z;
    float climb = pow(max(s - 0.42, 0.0), 1.4) * 46.0;
    return vec3(p.x, base.y + climb, p.y);
  }
  if (type == 4) {
    float a = uTime * m.w + phase * 6.2831;
    heading = -a;
    return base + vec3(cos(a) * m.z, 0.0, sin(a) * m.z);
  }
  if (type == 5) {
    float a = m.y + uTime * m.w;
    heading = a;
    return vec3(sin(a) * m.z, base.y, cos(a) * m.z);
  }
  if (type == 6) {
    return base + vec3(0.0, max(sin(uTime * m.w + phase * 6.2831), 0.0) * m.z * (0.4 + uCrowd), 0.0);
  }
  return base;
}
vec3 rotateY(vec3 v, float a) {
  float c = cos(a), s = sin(a);
  return vec3(v.x * c + v.z * s, v.y, -v.x * s + v.z * c);
}
`;

const MESH_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in vec4 iPosRot;
layout(location=3) in vec4 iScaleKind;
layout(location=4) in vec4 iColor;
layout(location=5) in vec4 iMotion;
layout(location=6) in vec4 iExtra;
layout(location=7) in vec4 iOffset;
uniform mat4 uViewProj;
uniform float uTime;
uniform float uCrowd;
out vec3 vNormal;
out vec3 vWorld;
out vec3 vLocal;
out vec3 vLocalNormal;
out vec3 vScale;
out vec3 vColor;
out float vKind;
out float vDistrict;
out vec4 vExtra;
${MOTION_GLSL}
void main() {
  float heading;
  vec3 base = applyMotion(iMotion, iPosRot.xyz, iExtra.w, heading);
  float scaleFade = 1.0;
  if (int(iMotion.x + 0.5) == 3) scaleFade = 1.0 - smoothstep(0.86, 0.98, fract(uTime * iMotion.w + iExtra.w));
  vec3 local = aPos * iScaleKind.xyz * scaleFade + iOffset.xyz;
  float yaw = iPosRot.w + heading;
  vec3 world = base + rotateY(local, yaw);
  vWorld = world;
  vNormal = rotateY(aNormal, yaw);
  vLocalNormal = aNormal;
  vLocal = aPos;
  vScale = iScaleKind.xyz;
  vColor = iColor.rgb;
  vDistrict = iColor.a;
  vKind = iScaleKind.w;
  vExtra = iExtra;
  gl_Position = uViewProj * vec4(world, 1.0);
}`;

const MESH_FS = `#version 300 es
precision highp float;
in vec3 vNormal;
in vec3 vWorld;
in vec3 vLocal;
in vec3 vLocalNormal;
in vec3 vScale;
in vec3 vColor;
in float vKind;
in float vDistrict;
in vec4 vExtra;
uniform vec3 uCamPos;
uniform vec3 uLightDir;
uniform vec3 uLightColor;
uniform vec3 uSky;
uniform vec3 uGroundAmbient;
uniform vec3 uFog;
uniform float uTime;
uniform float uGlow[8];
uniform vec3 uDistrictColor[8];
uniform float uPulse;
uniform float uDim;
out vec4 outColor;

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }

void main() {
  int kind = int(vKind + 0.5);
  vec3 n = normalize(vNormal);
  vec3 base = vColor;
  vec3 emissive = vec3(0.0);
  vec3 lp = vLocal * vScale;
  float glow = 0.0;
  vec3 districtColor = vec3(0.0);
  if (vDistrict > -0.5) {
    int d = int(vDistrict + 0.5);
    glow = uGlow[d];
    districtColor = uDistrictColor[d];
  }

  if (kind == 10) {
    vec2 q = abs(vLocal.xz) * 2.0;
    float edge = (1.0 - smoothstep(0.35, 1.0, q.x)) * (1.0 - smoothstep(0.35, 1.0, q.y));
    outColor = vec4(vec3(mix(1.0, 0.52, edge)), 1.0);
    return;
  }

  bool side = abs(vLocalNormal.y) < 0.5;
  if ((kind == 1 || kind == 6) && side) {
    float h = abs(vLocalNormal.x) > 0.5 ? lp.z : lp.x;
    float v = lp.y;
    vec2 cellSize = kind == 6 ? vec2(0.85, 1.05) : vec2(1.15, 1.4);
    vec2 cell = vec2(h, v - 0.55) / cellSize;
    vec2 f = fract(cell);
    vec2 id = floor(cell) + vec2(floor(vLocalNormal.x * 3.0 + vLocalNormal.z * 7.0), 0.0);
    float frame = kind == 6 ? 0.12 : 0.24;
    float inside = step(frame, f.x) * step(f.x, 1.0 - frame) * step(frame + 0.04, f.y) * step(f.y, 0.78);
    inside *= step(0.5, v) * step(v, vScale.y - 0.35);
    float density = vExtra.x;
    float r = hash(id + vExtra.z);
    float lit = step(1.0 - density, r);
    float flicker = 0.88 + 0.12 * sin(uTime * 0.3 + r * 40.0);
    vec3 warm = mix(vec3(1.0, 0.62, 0.28), vec3(1.0, 0.78, 0.5), hash(id * 1.7 + vExtra.z));
    vec3 cool = vec3(0.55, 0.78, 1.0);
    vec3 windowColor = kind == 6 ? mix(cool, warm, step(0.7, hash(id * 3.1))) : mix(warm, cool, step(0.9, hash(id * 2.3)));
    base = mix(base, kind == 6 ? vec3(0.03, 0.05, 0.08) : base * 0.35, inside * (1.0 - lit) * 0.9);
    emissive += inside * lit * windowColor * flicker * (kind == 6 ? 0.9 : 1.15) * (1.0 + glow * 0.9) * uDim;
  }
  if (kind == 2) {
    float w = sin(vWorld.x * 0.35 + uTime * 0.7) * sin(vWorld.z * 0.42 - uTime * 0.55);
    float sparkle = pow(max(w, 0.0), 12.0);
    base = mix(vColor, vColor * 1.5, 0.5 + 0.5 * w);
    emissive += vec3(1.0, 0.7, 0.45) * sparkle * 0.25 + uSky * 0.18;
  }
  if (kind == 3) {
    float along = lp.x;
    float dash = step(0.5, fract(along / 3.0)) * (1.0 - step(0.09, abs(lp.z)));
    float edge = step(abs(lp.z), vScale.z * 0.5 - 0.06) * (1.0 - step(abs(lp.z), vScale.z * 0.5 - 0.2));
    base = mix(base, vec3(0.85, 0.8, 0.68), max(dash * 0.7, edge * 0.35));
  }
  if (kind == 4) {
    float stripe = mod(floor(lp.x / 1.1), 2.0);
    base *= 0.9 + stripe * 0.16;
    vec2 q = abs(lp.xz);
    float lines = 1.0 - step(0.08, abs(q.x - (vScale.x * 0.5 - 0.5)));
    lines = max(lines, (1.0 - step(0.08, abs(q.y - (vScale.z * 0.5 - 0.5)))) * step(q.x, vScale.x * 0.5 - 0.5));
    lines = max(lines, 1.0 - step(0.06, abs(lp.x)));
    lines = max(lines, 1.0 - step(0.08, abs(length(lp.xz) - 1.4)));
    if (abs(vLocalNormal.y) > 0.5) base = mix(base, vec3(0.92), lines * 0.85);
    emissive += base * glow * 0.35;
  }
  if (kind == 5) {
    float band = 0.5 + 0.5 * sin(lp.x * 1.4 - uTime * 1.6 + vExtra.z);
    float scan = 0.5 + 0.5 * sin(lp.y * 6.0 + uTime * 2.0);
    vec3 screen = mix(vColor, vec3(1.0, 0.9, 0.75), band * 0.35) * (0.6 + 0.25 * scan);
    emissive += screen * vExtra.y * (0.8 + glow * 1.2) * uDim;
    base *= 0.2;
  }
  if (kind == 7) {
    float pulse = vExtra.w > 0.5 ? uPulse : 0.0;
    emissive += vColor * vExtra.y * (1.0 + glow * 1.5 + pulse * 2.5) * uDim;
  }
  if (kind == 11) {
    emissive += vColor * glow * 0.6;
  }
  if (kind == 9) {
    base *= 0.85 + 0.3 * hash(floor(vWorld.xz * 0.5));
  }
  if (kind == 8) {
    float grain = hash(floor(vWorld.xz * 0.25));
    base *= 0.92 + grain * 0.12;
  }

  float diffuse = max(dot(n, -uLightDir), 0.0);
  float hemi = n.y * 0.5 + 0.5;
  vec3 ambient = mix(uGroundAmbient, uSky, hemi);
  float ao = mix(0.55, 1.0, smoothstep(0.0, 2.5, vWorld.y + 0.3));
  vec3 color = base * (ambient + uLightColor * diffuse) * ao;
  vec3 view = normalize(uCamPos - vWorld);
  if (kind == 6) {
    float fresnel = pow(1.0 - max(dot(n, view), 0.0), 3.0);
    color += uSky * fresnel * 0.45;
  }
  if (glow > 0.001) {
    float rim = pow(1.0 - max(dot(n, view), 0.0), 2.0);
    color += districtColor * glow * (0.07 + rim * 0.35);
  }
  color += emissive;
  float dist = length(vWorld.xz);
  float fog = smoothstep(68.0, 190.0, dist) * 0.92 + smoothstep(300.0, 640.0, length(vWorld - uCamPos)) * 0.4;
  color = mix(color, uFog, clamp(fog, 0.0, 1.0));
  color = color / (1.0 + color * 0.28);
  outColor = vec4(pow(color, vec3(1.0 / 2.2)), 1.0);
}`;

const GLOW_VS = `#version 300 es
precision highp float;
layout(location=0) in vec4 aPosSize;
layout(location=1) in vec4 aColorKind;
layout(location=2) in vec4 aMotion;
layout(location=3) in vec4 aExtra;
uniform mat4 uViewProj;
uniform float uTime;
uniform float uProjScale;
uniform float uGlow[8];
uniform float uPulse;
uniform float uCrowd;
uniform float uMaxPoint;
out vec3 vColor;
out float vAlpha;
${MOTION_GLSL}
void main() {
  float heading;
  vec3 base = applyMotion(aMotion, aPosSize.xyz, aExtra.w, heading);
  vec3 offset = rotateY(vec3(aExtra.x, 0.0, aExtra.y), heading);
  vec3 world = base + offset;
  int kind = int(aColorKind.w + 0.5);
  float glow = aExtra.z > -0.5 ? uGlow[int(aExtra.z + 0.5)] : 0.0;
  float alpha = 0.85;
  float size = aPosSize.w;
  if (kind == 1) alpha = 0.7 + 0.15 * sin(uTime * 0.8 + aExtra.w * 30.0);
  if (kind == 2) { alpha = 0.45 + glow * 0.8; size *= 0.8 + glow * 0.6; }
  if (kind == 4) alpha = step(0.5, fract(uTime * 0.7 + aExtra.w));
  if (kind == 5) { alpha = 0.55 + uPulse * 0.6; size *= 1.0 + uPulse * 0.5; }
  if (kind == 6) alpha = step(0.6, fract(uTime * 1.1));
  if (int(aMotion.x + 0.5) == 3) {
    float s = fract(uTime * aMotion.w + aExtra.w);
    alpha *= 1.0 - smoothstep(0.86, 0.98, s);
  }
  vColor = aColorKind.rgb;
  vAlpha = alpha;
  gl_Position = uViewProj * vec4(world, 1.0);
  gl_PointSize = clamp(size * uProjScale / max(gl_Position.w, 0.1), 1.0, uMaxPoint);
}`;

const GLOW_FS = `#version 300 es
precision mediump float;
in vec3 vColor;
in float vAlpha;
out vec4 outColor;
void main() {
  vec2 c = gl_PointCoord * 2.0 - 1.0;
  float d = dot(c, c);
  if (d > 1.0) discard;
  float a = (exp(-d * 5.0) * 0.85 + exp(-d * 40.0) * 0.6) * vAlpha;
  outColor = vec4(vColor * a, a);
}`;

const ARC_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec2 aArc;
uniform mat4 uViewProj;
out float vT;
out float vArc;
void main() {
  vT = aArc.x;
  vArc = aArc.y;
  gl_Position = uViewProj * vec4(aPos, 1.0);
}`;

const ARC_FS = `#version 300 es
precision highp float;
in float vT;
in float vArc;
uniform float uArcLevel[8];
uniform float uArcHead[8];
uniform vec3 uDistrictColor[8];
uniform vec3 uNeo;
out vec4 outColor;
void main() {
  int i = int(vArc + 0.5);
  float level = uArcLevel[i];
  float head = uArcHead[i];
  float packet = head < -0.5 ? 0.0 : exp(-pow((vT - head) * 9.0, 2.0));
  float a = level * 0.16 + packet * 1.1;
  vec3 color = mix(uNeo, uDistrictColor[i], smoothstep(0.2, 1.0, vT));
  outColor = vec4(color * a, a);
}`;

// ---------------------------------------------------------------- renderer

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Shader compile failed: ${log}`);
  }
  return shader;
}

function program(gl, vs, fs) {
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`Program link failed: ${gl.getProgramInfoLog(p)}`);
  const uniforms = {};
  const count = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < count; i += 1) {
    const info = gl.getActiveUniform(p, i);
    const name = info.name.replace(/\[0\]$/, "");
    uniforms[name] = gl.getUniformLocation(p, info.name);
  }
  return { p, u: uniforms };
}

function arcGeometry() {
  const data = [];
  const top = [0, 21.2, 0];
  DISTRICTS.forEach((district, index) => {
    const end = markerPoint(district.id);
    end[1] = 4;
    const control = [end[0] * 0.5, 34, end[2] * 0.5];
    const steps = 40;
    const width = 0.42;
    const perp = [-end[2], 0, end[0]];
    const len = Math.hypot(perp[0], perp[2]) || 1;
    perp[0] /= len; perp[2] /= len;
    const point = (t) => {
      const u = 1 - t;
      return [u * u * top[0] + 2 * u * t * control[0] + t * t * end[0], u * u * top[1] + 2 * u * t * control[1] + t * t * end[1], u * u * top[2] + 2 * u * t * control[2] + t * t * end[2]];
    };
    for (let i = 0; i < steps; i += 1) {
      const t0 = i / steps, t1 = (i + 1) / steps;
      const a = point(t0), b = point(t1);
      const corners = [
        [a[0] - perp[0] * width, a[1], a[2] - perp[2] * width, t0], [a[0] + perp[0] * width, a[1], a[2] + perp[2] * width, t0],
        [b[0] + perp[0] * width, b[1], b[2] + perp[2] * width, t1], [b[0] - perp[0] * width, b[1], b[2] - perp[2] * width, t1],
      ];
      for (const k of [0, 1, 2, 0, 2, 3]) data.push(corners[k][0], corners[k][1], corners[k][2], corners[k][3], index);
    }
  });
  return new Float32Array(data);
}

export const QUALITY = {
  high: { name: "high", density: 1, dpr: 2, antialias: true, fps: 60 },
  medium: { name: "medium", density: 0.72, dpr: 1.5, antialias: true, fps: 60 },
  low: { name: "low", density: 0.45, dpr: 1, antialias: false, fps: 30 },
};

/**
 * Create the city renderer.
 * @returns {Promise<{project:Function, pick:Function, destroy:Function, ready:boolean}>}
 */
export function createCity(canvas, { store, quality = QUALITY.high, reducedMotion = () => false, onFrame = () => {}, onPerformance = () => {}, onLost = () => {} }) {
  const gl = canvas.getContext("webgl2", { antialias: quality.antialias, alpha: false, depth: true, stencil: false, powerPreference: quality.name === "low" ? "low-power" : "high-performance", preserveDrawingBuffer: false });
  if (!gl) throw new Error("WebGL2 unavailable");

  const world = buildWorld(quality);
  const districtColors = new Float32Array(DISTRICTS.flatMap((district) => hex(district.colour)));
  const glow = new Float32Array(8);
  const glowTarget = new Float32Array(8);
  const arcLevel = new Float32Array(8);
  const arcHead = new Float32Array(8).fill(-1);
  const arcStart = new Float64Array(8).fill(-1);
  const arcReverse = new Uint8Array(8);
  let resources;
  let disposed = false;
  let running = false;
  let visible = true;
  let frame = 0;
  let last = performance.now();
  let time = 8;
  let pulse = 0;
  let lastPulse = null;
  let dragYaw = 0;
  let dragVelocity = 0;
  let idleYaw = 0;
  let ambientTimer = 0;
  let width = 1, height = 1, aspect = 1, dpr = 1;
  let scaleDpr = 1;
  const perf = { frames: 0, total: 0, started: 0, reported: false, slow: 0 };
  let current = viewFor(null, 1.6);
  let matrix = new Float32Array(16);
  let eye = [0, 0, 0];

  function createResources() {
    const mesh = program(gl, MESH_VS, MESH_FS);
    const glowProgram = program(gl, GLOW_VS, GLOW_FS);
    const arc = program(gl, ARC_VS, ARC_FS);
    const meshBuffers = {};
    for (const [name, build] of Object.entries(MESHES)) {
      const data = build();
      const buffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      meshBuffers[name] = { buffer, count: data.length / 6 };
    }
    const batches = [];
    for (const batch of world.batches.values()) {
      const data = new Float32Array(batch.data);
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, meshBuffers[batch.mesh].buffer);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
      const instance = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, instance);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      for (let i = 0; i < 6; i += 1) {
        gl.enableVertexAttribArray(2 + i);
        gl.vertexAttribPointer(2 + i, 4, gl.FLOAT, false, FLOATS * 4, i * 16);
        gl.vertexAttribDivisor(2 + i, 1);
      }
      gl.bindVertexArray(null);
      batches.push({ pass: batch.pass, vao, instance, vertices: meshBuffers[batch.mesh].count, count: data.length / FLOATS });
    }
    const glowData = new Float32Array(world.glows);
    const glowVao = gl.createVertexArray();
    gl.bindVertexArray(glowVao);
    const glowBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, glowBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, glowData, gl.STATIC_DRAW);
    for (let i = 0; i < 4; i += 1) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 4, gl.FLOAT, false, 64, i * 16);
    }
    gl.bindVertexArray(null);
    const arcData = arcGeometry();
    const arcVao = gl.createVertexArray();
    gl.bindVertexArray(arcVao);
    const arcBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, arcBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, arcData, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 20, 12);
    gl.bindVertexArray(null);
    const pointRange = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE);
    return {
      mesh, glowProgram, arc, meshBuffers, batches,
      glow: { vao: glowVao, buffer: glowBuffer, count: glowData.length / 16 },
      arcs: { vao: arcVao, buffer: arcBuffer, count: arcData.length / 5 },
      maxPoint: Math.min(pointRange?.[1] ?? 64, 96),
    };
  }

  function releaseResources() {
    if (!resources || gl.isContextLost()) { resources = undefined; return; }
    for (const batch of resources.batches) { gl.deleteVertexArray(batch.vao); gl.deleteBuffer(batch.instance); }
    for (const mesh of Object.values(resources.meshBuffers)) gl.deleteBuffer(mesh.buffer);
    gl.deleteVertexArray(resources.glow.vao); gl.deleteBuffer(resources.glow.buffer);
    gl.deleteVertexArray(resources.arcs.vao); gl.deleteBuffer(resources.arcs.buffer);
    for (const p of [resources.mesh, resources.glowProgram, resources.arc]) gl.deleteProgram(p.p);
    resources = undefined;
  }

  function resize() {
    const rect = canvas.getBoundingClientRect();
    width = Math.max(1, rect.width);
    height = Math.max(1, rect.height);
    aspect = width / height;
    dpr = Math.min(window.devicePixelRatio || 1, quality.dpr) * scaleDpr;
    const w = Math.round(width * dpr), h = Math.round(height * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    request();
  }

  function targetView() {
    const state = store.get();
    return viewFor(state.focus, aspect, { panel: state.panelOpen, scene: state.scene });
  }

  function updateTargets(dt) {
    const state = store.get();
    const together = state.scene === "together" && !state.focus;
    DISTRICTS.forEach((district, index) => {
      let target = 0;
      if (state.focus === district.id) target = 1;
      else if (state.hover === district.id) target = 0.6;
      else if (together) target = 0.3;
      glowTarget[index] = target;
      glow[index] += (target - glow[index]) * (1 - Math.exp(-dt * 5));
      arcLevel[index] += ((state.focus === district.id ? 1 : together ? 0.45 : 0) - arcLevel[index]) * (1 - Math.exp(-dt * 4));
    });
    if (state.pulse && state.pulse !== lastPulse) {
      lastPulse = state.pulse;
      const index = DISTRICTS.findIndex((district) => district.id === state.pulse.district);
      if (index >= 0) {
        arcStart[index] = time;
        arcReverse[index] = ["order", "register", "payment"].includes(state.pulse.event) ? 1 : 0;
        pulse = 1;
      }
    }
    const motion = !reducedMotion();
    if (together && motion) {
      ambientTimer -= dt;
      if (ambientTimer <= 0) {
        const index = Math.floor(Math.random() * 8);
        if (arcStart[index] < 0) { arcStart[index] = time; arcReverse[index] = Math.random() < 0.5 ? 1 : 0; pulse = Math.max(pulse, 0.6); }
        ambientTimer = 0.9 + Math.random() * 0.8;
      }
    }
    for (let i = 0; i < 8; i += 1) {
      if (arcStart[i] < 0) { arcHead[i] = -1; continue; }
      const t = (time - arcStart[i]) / 1.6;
      if (t > 1.15 || !motion) { arcStart[i] = -1; arcHead[i] = -1; continue; }
      arcHead[i] = arcReverse[i] ? 1 - t : t;
    }
    pulse = Math.max(0, pulse - dt * 0.9);
  }

  function updateCamera(dt) {
    const target = targetView();
    const state = store.get();
    const motion = !reducedMotion();
    if (!state.focus && motion && !dragging) idleYaw += dt * 0.018;
    if (state.focus) idleYaw += (0 - idleYaw) * (1 - Math.exp(-dt * 2));
    if (!dragging) {
      dragYaw += dragVelocity;
      dragVelocity *= Math.exp(-dt * 4);
      if (state.focus) dragYaw += (0 - dragYaw) * (1 - Math.exp(-dt * 1.2));
    }
    const k = motion ? 1 - Math.exp(-dt * 2.6) : 1;
    current = {
      target: current.target.map((value, i) => value + (target.target[i] - value) * k),
      distance: current.distance + (target.distance - current.distance) * k,
      pitch: current.pitch + (target.pitch - current.pitch) * k,
      yaw: lerpAngle(current.yaw, target.yaw, k),
      shift: current.shift + ((target.shift ?? 0) - current.shift) * k,
      shiftY: (current.shiftY ?? 0) + ((target.shiftY ?? 0) - (current.shiftY ?? 0)) * k,
    };
    const view = { ...current, yaw: current.yaw + dragYaw + idleYaw };
    const result = viewProjection(view, aspect);
    matrix = result.matrix;
    eye = result.eye;
    const settled = Math.abs(target.distance - current.distance) < 0.05 && Math.abs(lerpAngle(current.yaw, target.yaw, 1) - current.yaw) < 0.001 && Math.abs(dragVelocity) < 0.0001;
    return settled;
  }

  function draw() {
    if (!resources) return;
    gl.viewport(0, 0, canvas.width, canvas.height);
    const fog = hex("#1a2340");
    gl.clearColor(...fog.map((c) => c ** (1 / 2.2)), 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    const { mesh } = resources;
    gl.useProgram(mesh.p);
    gl.uniformMatrix4fv(mesh.u.uViewProj, false, matrix);
    gl.uniform1f(mesh.u.uTime, time);
    gl.uniform1f(mesh.u.uCrowd, glow[3]);
    gl.uniform3fv(mesh.u.uCamPos, eye);
    const light = [-0.62, -0.42, -0.66];
    const l = Math.hypot(...light);
    gl.uniform3f(mesh.u.uLightDir, light[0] / l, light[1] / l, light[2] / l);
    gl.uniform3fv(mesh.u.uLightColor, [0.62, 0.42, 0.3]);
    gl.uniform3fv(mesh.u.uSky, [0.2, 0.26, 0.48]);
    gl.uniform3fv(mesh.u.uGroundAmbient, [0.1, 0.08, 0.12]);
    gl.uniform3fv(mesh.u.uFog, fog);
    gl.uniform1fv(mesh.u.uGlow, glow);
    gl.uniform3fv(mesh.u.uDistrictColor, districtColors);
    gl.uniform1f(mesh.u.uPulse, pulse);
    gl.uniform1f(mesh.u.uDim, 1);

    gl.depthMask(true);
    gl.disable(gl.BLEND);
    for (const batch of resources.batches) if (batch.pass === "flat") drawBatch(batch);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.DST_COLOR, gl.ZERO);
    gl.depthMask(false);
    for (const batch of resources.batches) if (batch.pass === "shadow") drawBatch(batch);
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    for (const batch of resources.batches) if (batch.pass === "solid") drawBatch(batch);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.depthMask(false);
    const { arc } = resources;
    gl.useProgram(arc.p);
    gl.uniformMatrix4fv(arc.u.uViewProj, false, matrix);
    gl.uniform1fv(arc.u.uArcLevel, arcLevel);
    gl.uniform1fv(arc.u.uArcHead, arcHead);
    gl.uniform3fv(arc.u.uDistrictColor, districtColors);
    gl.uniform3fv(arc.u.uNeo, hex("#4cc3ea"));
    gl.bindVertexArray(resources.arcs.vao);
    gl.drawArrays(gl.TRIANGLES, 0, resources.arcs.count);

    const g = resources.glowProgram;
    gl.useProgram(g.p);
    gl.uniformMatrix4fv(g.u.uViewProj, false, matrix);
    gl.uniform1f(g.u.uTime, time);
    gl.uniform1f(g.u.uProjScale, (canvas.height / 2) / Math.tan(FOV / 2));
    gl.uniform1fv(g.u.uGlow, glow);
    gl.uniform1f(g.u.uPulse, pulse);
    gl.uniform1f(g.u.uCrowd, glow[3]);
    gl.uniform1f(g.u.uMaxPoint, resources.maxPoint);
    gl.bindVertexArray(resources.glow.vao);
    gl.drawArrays(gl.POINTS, 0, resources.glow.count);
    gl.bindVertexArray(null);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
  }

  function drawBatch(batch) {
    gl.bindVertexArray(batch.vao);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, batch.vertices, batch.count);
  }

  function loop(now) {
    frame = 0;
    if (disposed || !running) return;
    const raw = Math.min(0.1, (now - last) / 1000);
    const minInterval = 1 / quality.fps - 0.004;
    if (raw < minInterval) { frame = requestAnimationFrame(loop); return; }
    last = now;
    const motion = !reducedMotion();
    if (motion) time += raw;
    updateTargets(raw);
    const settled = updateCamera(raw);
    draw();
    onFrame();
    measure(raw);
    const animating = motion || !settled || pulse > 0 || arcHead.some((head) => head >= 0) || glow.some((value, i) => Math.abs(value - glowTarget[i]) > 0.01);
    if (animating) frame = requestAnimationFrame(loop);
    else running = false;
  }

  function measure(dt) {
    if (perf.reported || reducedMotion()) return;
    const now = performance.now();
    if (!perf.started) { perf.started = now; return; }
    if (now - perf.started < 1500) return;
    perf.frames += 1;
    perf.total += dt;
    if (perf.total >= 2.5) {
      const fps = perf.frames / perf.total;
      perf.reported = true;
      const canReduce = scaleDpr > 0.6;
      // `final` means resolution is already as low as it goes; the page decides whether to fall back.
      onPerformance({ fps, quality: quality.name, dpr, final: !(fps < quality.fps * 0.6 && canReduce) });
      if (fps < quality.fps * 0.6 && canReduce) {
        scaleDpr *= 0.75;
        resize();
        perf.reported = false; perf.frames = 0; perf.total = 0; perf.started = 0; perf.slow += 1;
      }
    }
  }

  function request() {
    if (disposed || !visible || document.hidden || !resources) return;
    if (!running) {
      running = true;
      last = performance.now();
      frame = requestAnimationFrame(loop);
    }
  }

  // ---------------------------------------------------------------- input
  let dragging = false;
  let dragStart = null;
  function onPointerDown(event) {
    if (event.button !== 0) return;
    dragStart = { x: event.clientX, y: event.clientY, yaw: dragYaw, moved: false, id: event.pointerId };
  }
  function onPointerMove(event) {
    if (!dragStart || event.pointerId !== dragStart.id) {
      const hit = pick(event.clientX, event.clientY);
      if (hit !== store.get().hover && event.pointerType === "mouse") store.set({ hover: hit });
      canvas.style.cursor = hit ? "pointer" : "grab";
      return;
    }
    const dx = event.clientX - dragStart.x;
    if (!dragStart.moved && Math.abs(dx) > 6) {
      dragStart.moved = true;
      dragging = true;
      canvas.setPointerCapture?.(event.pointerId);
    }
    if (dragging) {
      const next = dragStart.yaw - dx * 0.006;
      dragVelocity = (next - dragYaw) * 0.5;
      dragYaw = next;
      request();
    }
  }
  function onPointerUp(event) {
    if (!dragStart) return;
    const wasDrag = dragStart.moved;
    dragStart = null;
    dragging = false;
    if (!wasDrag) {
      const hit = pick(event.clientX, event.clientY);
      canvas.dispatchEvent(new CustomEvent("cityselect", { detail: { district: hit } }));
    }
    request();
  }
  function onPointerLeave() {
    if (store.get().hover) store.set({ hover: null });
  }

  function pick(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left, y = clientY - rect.top;
    let best = null;
    let bestDistance = Infinity;
    for (const district of DISTRICTS) {
      const centre = districtCentre(district.id);
      for (const lift of [0, 6]) {
        const q = projectPoint([centre.x, lift, centre.z]);
        if (!q.visible) continue;
        const distance = Math.hypot(q.x - x, q.y - y);
        if (distance < bestDistance) { bestDistance = distance; best = district.id; }
      }
    }
    const radius = Math.max(48, Math.min(width, height) * 0.12);
    return bestDistance < radius ? best : null;
  }

  function projectPoint(point) {
    return project(matrix, point, width, height);
  }

  // ---------------------------------------------------------------- lifecycle
  function onLostContext(event) {
    event.preventDefault();
    running = false;
    cancelAnimationFrame(frame);
    resources = undefined;
    onLost("lost");
  }
  function onRestoredContext() {
    try {
      resources = createResources();
      onLost("restored");
      request();
    } catch (error) {
      onLost("failed", error);
    }
  }

  const unsubscribe = store.subscribe(() => request());
  const resizeObserver = new ResizeObserver(resize);
  const intersection = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    if (visible) request();
  }, { rootMargin: "64px" });
  const onVisibility = () => { if (!document.hidden) { last = performance.now(); request(); } };

  resources = createResources();
  canvas.addEventListener("webglcontextlost", onLostContext);
  canvas.addEventListener("webglcontextrestored", onRestoredContext);
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerUp);
  canvas.addEventListener("pointerleave", onPointerLeave);
  document.addEventListener("visibilitychange", onVisibility);
  resizeObserver.observe(canvas);
  intersection.observe(canvas);
  resize();
  current = targetView();
  updateCamera(0);
  draw();

  return {
    project: projectPoint,
    pick,
    request,
    renderNow() { updateTargets(0); updateCamera(1); draw(); onFrame(); },
    stats: () => ({ instances: [...world.batches.values()].reduce((sum, batch) => sum + batch.data.length / FLOATS, 0), glows: world.glows.length / 16, quality: quality.name, dpr }),
    destroy() {
      disposed = true;
      running = false;
      cancelAnimationFrame(frame);
      unsubscribe();
      resizeObserver.disconnect();
      intersection.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      canvas.removeEventListener("webglcontextlost", onLostContext);
      canvas.removeEventListener("webglcontextrestored", onRestoredContext);
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerUp);
      canvas.removeEventListener("pointerleave", onPointerLeave);
      releaseResources();
    },
  };
}
