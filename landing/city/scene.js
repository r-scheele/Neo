// Neo City: a late-afternoon architectural model of a contemporary Nigerian city, rendered with WebGL2.
//
// Everything is generated procedurally from a fixed seed and the shared district
// contract, so there are no model downloads. Geometry is a handful of primitive
// meshes drawn with instancing (one draw per mesh and pass); walls, roofs, roads and
// water are shaded procedurally and vehicles move in the vertex shader. The module
// renders on demand, pauses off-screen, recovers from context loss and reports frame
// times so the page can lower quality or switch to the light map.

import { DISTRICTS, districtCentre } from "./config.js";
import { lerpAngle, markerPoint, project, viewFor, viewProjection } from "./camera.js";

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

/** The page background. Clear colour and haze resolve to exactly this. */
const PAPER = "#f3eee5";

const PALETTE = {
  paper: hex(PAPER),
  ground: hex("#d8cebb"), laterite: hex("#c39a78"), paving: hex("#d5cbb9"), apron: hex("#c9c2b5"), sand: hex("#dcc7a0"),
  asphalt: hex("#55545a"), street: hex("#6b696c"), lawn: hex("#a7ae82"), pitch: hex("#76a060"), water: hex("#8aa3a1"), shore: hex("#ddd2bb"),
  walls: ["#efe6d3", "#e3d2b4", "#d6ad74", "#c98b6b", "#9fbab3", "#b9c7cf", "#f2efe8", "#e2c1b2"].map(hex),
  roofs: ["#935947", "#586f83", "#607964", "#8d9196"].map(hex),
  awnings: ["#7f9188", "#b4644a", "#5f7f9a", "#c9a45a", "#e8e3d8"].map(hex),
  stone: hex("#d9d1c2"), concrete: hex("#c7c0b4"), steel: hex("#8f9399"), darkSteel: hex("#3d4045"), tank: hex("#3a3c40"), dish: hex("#e8e6e1"),
  canopy: ["#5d7a4c", "#6b8a55", "#566f46", "#7a9159"].map(hex), palm: hex("#62844f"), trunk: hex("#7d6955"),
  cars: ["#eeeeec", "#eeeeec", "#c3c6ca", "#c3c6ca", "#2a2c30", "#2c3b57", "#9b2f2a"].map(hex),
  danfo: hex("#e5b32e"), coach: ["#f0eee8", "#e4e6e8", "#d9e0e6"].map(hex),
  clothes: ["#3e5c8a", "#8c3b3b", "#d0a640", "#f0ece2", "#3f7a6a", "#c46a3a", "#5a4a7a", "#2f2f33", "#b9867a"].map(hex),
  umbrellas: ["#3f6fb0", "#b8483a", "#e0b23a"].map(hex),
  goods: ["#c98a3a", "#7b8f4a", "#b8483a", "#d9c27a", "#8a5a3a"].map(hex),
  containers: ["#a5574a", "#4f6f8c", "#5f7d5e", "#8a8d90", "#b7774a", "#d8cdb5"].map(hex),
  neo: { lime: hex("#9ed93c"), teal: hex("#16a6a6"), blue: hex("#3b6fd8") },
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

function boxInto(o, x0, y0, z0, x1, y1, z1) {
  const p = (x, y, z) => [x ? x1 : x0, y ? y1 : y0, z ? z1 : z0];
  quad(o, p(0, 0, 1), p(1, 0, 1), p(1, 1, 1), p(0, 1, 1));
  quad(o, p(1, 0, 0), p(0, 0, 0), p(0, 1, 0), p(1, 1, 0));
  quad(o, p(1, 0, 1), p(1, 0, 0), p(1, 1, 0), p(1, 1, 1));
  quad(o, p(0, 0, 0), p(0, 0, 1), p(0, 1, 1), p(0, 1, 0));
  quad(o, p(0, 1, 1), p(1, 1, 1), p(1, 1, 0), p(0, 1, 0));
  quad(o, p(0, 0, 0), p(1, 0, 0), p(1, 0, 1), p(0, 0, 1));
}

function boxMesh() {
  const o = [];
  boxInto(o, -0.5, 0, -0.5, 0.5, 1, 0.5);
  return new Float32Array(o);
}

function cylinderMesh(segments) {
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
  for (let i = 0; i < segments; i += 1) {
    const a0 = (i / segments) * Math.PI * 2, a1 = ((i + 1) / segments) * Math.PI * 2;
    const b0 = [Math.sin(a0) * 0.5, 0, Math.cos(a0) * 0.5], b1 = [Math.sin(a1) * 0.5, 0, Math.cos(a1) * 0.5];
    pushTri(o, b0, b1, [0, 1, 0], faceNormal(b0, b1, [0, 1, 0]));
  }
  return new Float32Array(o);
}

function sphereMesh(rings, segments) {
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

/** Hip roof: four slopes rising to a short ridge along x. */
function hipMesh(ridge = 0.22) {
  const o = [];
  quad(o, [-0.5, 0, 0.5], [0.5, 0, 0.5], [ridge, 1, 0], [-ridge, 1, 0]);
  quad(o, [0.5, 0, -0.5], [-0.5, 0, -0.5], [-ridge, 1, 0], [ridge, 1, 0]);
  pushTri(o, [0.5, 0, 0.5], [0.5, 0, -0.5], [ridge, 1, 0], faceNormal([0.5, 0, 0.5], [0.5, 0, -0.5], [ridge, 1, 0]));
  pushTri(o, [-0.5, 0, -0.5], [-0.5, 0, 0.5], [-ridge, 1, 0], faceNormal([-0.5, 0, -0.5], [-0.5, 0, 0.5], [-ridge, 1, 0]));
  return new Float32Array(o);
}

/** Gable (long-span) roof: two slopes with the ridge along x. */
function gableMesh() {
  const o = [];
  quad(o, [-0.5, 0, 0.5], [0.5, 0, 0.5], [0.5, 1, 0], [-0.5, 1, 0]);
  quad(o, [0.5, 0, -0.5], [-0.5, 0, -0.5], [-0.5, 1, 0], [0.5, 1, 0]);
  pushTri(o, [0.5, 0, 0.5], [0.5, 0, -0.5], [0.5, 1, 0], [1, 0, 0]);
  pushTri(o, [-0.5, 0, -0.5], [-0.5, 0, 0.5], [-0.5, 1, 0], [-1, 0, 0]);
  return new Float32Array(o);
}

/** A palm crown: arching, drooping fronds around the top of the trunk. */
function palmMesh(fronds = 9, steps = 4) {
  const o = [];
  for (let f = 0; f < fronds; f += 1) {
    const a = (f / fronds) * Math.PI * 2 + (f % 2) * 0.25;
    const dir = [Math.sin(a), Math.cos(a)], side = [Math.cos(a), -Math.sin(a)];
    const lift = f % 2 ? 0.22 : 0.42;
    const point = (s, w) => {
      const r = 0.5 * s, y = lift * Math.sin(Math.PI * s * 0.7) - 0.6 * s * s;
      const half = 0.085 * Math.sin(Math.PI * Math.min(1, s * 1.1)) + 0.01;
      return [dir[0] * r + side[0] * half * w, y, dir[1] * r + side[1] * half * w];
    };
    for (let i = 0; i < steps; i += 1) {
      quad(o, point(i / steps, -1), point((i + 1) / steps, -1), point((i + 1) / steps, 1), point(i / steps, 1));
    }
  }
  return new Float32Array(o);
}

/** A standing figure: tapered body and a small head. */
function personMesh(segments = 6) {
  const o = [];
  const p = (a, y, r) => [Math.sin(a) * r, y, Math.cos(a) * r];
  const bands = [[0, 0.46, 0.42, 0.5], [0.42, 0.5, 0.74, 0.44], [0.74, 0.44, 0.8, 0.16], [0.8, 0.2, 0.9, 0.3], [0.9, 0.3, 1, 0.02]];
  for (const [y0, r0, y1, r1] of bands) {
    for (let i = 0; i < segments; i += 1) {
      const a0 = (i / segments) * Math.PI * 2, a1 = ((i + 1) / segments) * Math.PI * 2;
      quad(o, p(a0, y0, r0), p(a1, y0, r0), p(a1, y1, r1), p(a0, y1, r1));
    }
  }
  return new Float32Array(o);
}

/** Compound wall: a square ring of wall with a gate opening at +z. */
function compoundMesh(t = 0.03, gate = 0.11) {
  const o = [];
  boxInto(o, -0.5, 0, -0.5, 0.5, 1, -0.5 + t);
  boxInto(o, -0.5, 0, -0.5 + t, -0.5 + t, 1, 0.5);
  boxInto(o, 0.5 - t, 0, -0.5 + t, 0.5, 1, 0.5);
  boxInto(o, -0.5 + t, 0, 0.5 - t, -gate, 1, 0.5);
  boxInto(o, gate, 0, 0.5 - t, 0.5 - t, 1, 0.5);
  return new Float32Array(o);
}

const MESHES = {
  box: boxMesh,
  disc: () => cylinderMesh(48),
  cylinder: () => cylinderMesh(10),
  cone: () => coneMesh(8),
  sphere: () => sphereMesh(5, 9),
  hip: () => hipMesh(),
  gable: gableMesh,
  palm: () => palmMesh(),
  person: () => personMesh(),
  compound: () => compoundMesh(),
};

// ---------------------------------------------------------------- world building

const KIND = { solid: 0, building: 1, water: 2, road: 3, pitch: 4, roof: 5, office: 6, lamp: 7, ground: 8, foliage: 9, shadow: 10, person: 11, kerb: 12, zebra: 13, vehicle: 14 };
const MOTION = { none: 0, ring: 1, shuttle: 2 };
const FLOATS = 24;
/** Storey height. Heights are a little exaggerated against plan sizes, as in a presentation model. */
const FLOOR = 1.35;

// Late-afternoon sun from the west-south-west (north is -z, the sea lies to the east),
// so shadows fall east and the walls facing the default camera are warmly lit.
const SUN = (() => {
  const elevation = 0.56, horizontal = [-0.88, 0.47];
  const h = Math.cos(elevation) / Math.hypot(...horizontal);
  return [horizontal[0] * h, Math.sin(elevation), horizontal[1] * h];
})();
/** Ground offset of a shadow per unit of caster height. */
const SHADOW_STEP = [-SUN[0] / SUN[1], -SUN[2] / SUN[1]];
const SHADE = 0.34;
const SHADOW_Y = 0.19;

function offsetPoint(x, z, rot, lx, lz) {
  const c = Math.cos(rot), s = Math.sin(rot);
  return { x: x + lx * c + lz * s, z: z - lx * s + lz * c };
}

class WorldBuilder {
  constructor(quality) {
    this.q = quality;
    this.random = rng(20261216);
    this.batches = new Map();
    this.blockers = [];
  }

  /** Add one instance. Units are model units; rot is yaw in radians; shear leans the top along local x. */
  add(mesh, { x = 0, y = 0, z = 0, rot = 0, sx = 1, sy = 1, sz = 1, kind = KIND.solid, color = PALETTE.concrete, district = -1, motion, extra, offset, shear = 0, pass = "solid" }) {
    const key = `${pass}:${mesh}`;
    if (!this.batches.has(key)) this.batches.set(key, { pass, mesh, data: [] });
    const m = motion ?? [0, 0, 0, 0];
    const e = extra ?? [0, 0, this.random() * 100, 0];
    const off = offset ?? [0, 0, 0];
    this.batches.get(key).data.push(x, y, z, rot, sx, sy, sz, kind, color[0], color[1], color[2], district, m[0], m[1], m[2], m[3], e[0], e[1], e[2], e[3], off[0], off[1], off[2], shear);
  }

  flat(mesh, options) {
    this.add(mesh, { ...options, pass: "flat" });
  }

  /**
   * Soft ground shadow of a box (or a round canopy) of height h, swept along the sun
   * direction. The fragment shader evaluates the swept shape, so it stays soft and
   * consistent for any rotation. `start` skips the part of the sweep below a canopy.
   */
  shadow(x, z, w, d, h, rot = 0, { round = false, start = 0, strength = Math.min(SHADE, 0.08 + Math.min(w, d) * 0.2), y = 0 } = {}) {
    const reach = Math.min(h, 11);
    const ox = SHADOW_STEP[0] * reach, oz = SHADOW_STEP[1] * reach;
    const c = Math.cos(rot), s = Math.sin(rot);
    const lx = ox * c - oz * s, lz = ox * s + oz * c;
    const blur = 0.3 + reach * 0.06;
    const margin = blur * 1.6;
    const x0 = Math.min(lx * start, lx) - w / 2 - margin, x1 = Math.max(lx * start, lx) + w / 2 + margin;
    const z0 = Math.min(lz * start, lz) - d / 2 - margin, z1 = Math.max(lz * start, lz) + d / 2 + margin;
    this.add("box", {
      x, y: y + SHADOW_Y, z, rot, sx: x1 - x0, sy: 0.01, sz: z1 - z0, kind: KIND.shadow, pass: "shadow",
      color: [round ? -strength : strength, start, blur], extra: [w / 2, d / 2, lx, lz], offset: [(x0 + x1) / 2, 0, (z0 + z1) / 2],
    });
  }

  /** Contact shadow that travels with a vehicle. */
  contactShadow({ x, y, z, rot, length, width, motion, phase, district }) {
    this.add("box", {
      x, y: y + SHADOW_Y, z, rot, sx: length + 0.9, sy: 0.01, sz: width + 0.9, kind: KIND.shadow, pass: "shadow", motion, district,
      color: [0.3, -1, 0.32], extra: [length / 2, width / 2, 0, phase],
    });
  }

  /**
   * A plastered building with an optional hip, gable or flat roof. Flat roofs carry the
   * usual clutter: black water tanks, a satellite dish, a stair head.
   */
  building({ x, y = 0, z, w, d, h, rot = 0, color, district = -1, roof = "flat", roofColor, lit = 0.6, shop = false, tanks = 1, dish = false, kind = KIND.building }) {
    const flags = (shop ? 1 : 0) + (roof === "flat" ? 2 : 0);
    this.add("box", { x, y, z, rot, sx: w, sy: h, sz: d, kind, color: color ?? this.pick(PALETTE.walls), district, extra: [lit, flags, this.random() * 100, 0] });
    let top = y + h;
    if (roof === "hip" || roof === "gable") {
      const along = d > w;
      const rh = Math.min(w, d) * (roof === "hip" ? 0.3 : 0.2);
      this.add(roof, { x, y: top, z, rot: rot + (along ? Math.PI / 2 : 0), sx: (along ? d : w) + 0.45, sy: rh, sz: (along ? w : d) + 0.45, kind: KIND.roof, color: roofColor ?? this.pick(PALETTE.roofs), district });
      top += rh * 0.6;
    } else if (roof === "flat") {
      this.rooftop({ x, z, w, d, h: top, rot, district, tanks, dish });
    }
    this.shadow(x, z, w, d, top, rot);
    this.blockers.push([x, z, Math.hypot(w, d) * 0.5]);
  }

  rooftop({ x, z, w, d, h, rot, district, tanks, dish }) {
    if (w < 2.2 || d < 2.2) return;
    // Tanks sit together in one corner, as they are plumbed in.
    const cx = (w / 2 - 0.55) * (this.random() < 0.5 ? -1 : 1), cz = (d / 2 - 0.55) * (this.random() < 0.5 ? -1 : 1);
    for (let i = 0; i < Math.min(tanks, Math.floor(w / 0.6)); i += 1) {
      const p = offsetPoint(x, z, rot, cx - Math.sign(cx) * i * 0.56, cz);
      this.add("cylinder", { ...p, y: h, sx: 0.44, sy: 0.48, sz: 0.44, color: PALETTE.tank, district });
    }
    if (dish) {
      const p = offsetPoint(x, z, rot, -cx, -cz);
      this.add("cylinder", { ...p, y: h, sx: 0.07, sy: 0.32, sz: 0.07, color: PALETTE.steel, district });
      this.add("cone", { ...p, y: h + 0.26, sx: 0.6, sy: 0.16, sz: 0.6, color: PALETTE.dish, district });
    }
    if (w * d > 26 && d > 3.1 && this.random() < 0.5) {
      const p = offsetPoint(x, z, rot, 0, 0);
      this.add("box", { ...p, y: h, rot, sx: 1.2, sy: 0.9, sz: 1.3, color: PALETTE.walls[0], district });
    }
  }

  /** Front balconies: one slab and parapet per upper floor. */
  balconies({ x, z, w, d, rot, floors, district, color }) {
    const p = offsetPoint(x, z, rot, 0, d / 2 + 0.28);
    for (let f = 1; f < floors; f += 1) {
      this.add("box", { ...p, y: f * FLOOR, rot, sx: w * 0.84, sy: 0.42, sz: 0.56, color: color ?? PALETTE.walls[6], district });
    }
  }

  awning({ x, z, w, d, rot, district }) {
    const p = offsetPoint(x, z, rot, 0, d / 2 + 0.45);
    this.add("box", { ...p, y: FLOOR * 0.8, rot, sx: w * 0.9, sy: 0.08, sz: 0.9, color: this.pick(PALETTE.awnings), district });
  }

  /** A walled plot with its gate (opening at local +z). */
  compound({ x, z, w, d, rot = 0, district = -1, color, gate }) {
    this.add("compound", { x, z, rot, sx: w, sy: 0.75, sz: d, color: color ?? PALETTE.walls[this.random() < 0.5 ? 0 : 1], district });
    const g = offsetPoint(x, z, rot, 0, d / 2 - 0.05);
    this.add("box", { ...g, rot, sx: w * 0.22, sy: 0.7, sz: 0.08, color: gate ?? this.pick([PALETTE.darkSteel, hex("#3f5a4a"), hex("#5b3a32")]), district });
  }

  /** Overhead tank on a steel stand, common in compounds without a flat roof. */
  tankStand(x, z, district = -1) {
    this.add("box", { x, z, sx: 0.5, sy: 2.1, sz: 0.5, color: PALETTE.concrete, district });
    this.add("cylinder", { x, y: 2.1, z, sx: 0.62, sy: 0.62, sz: 0.62, color: PALETTE.tank, district });
    this.shadow(x, z, 0.6, 0.6, 2.7);
  }

  tree(x, z, scale = 1, district = -1) {
    const h = (1.1 + this.random() * 0.5) * scale;
    const r = (1.7 + this.random() * 0.5) * scale;
    this.add("cylinder", { x, z, sx: 0.2 * scale, sy: h + 0.3, sz: 0.2 * scale, color: PALETTE.trunk, district });
    this.add("sphere", { x, y: h, z, rot: this.random() * 6, sx: r, sy: r * 0.8, sz: r * 0.92, kind: KIND.foliage, color: this.pick(PALETTE.canopy), district });
    this.shadow(x, z, r * 0.85, r * 0.8, h + r * 0.5, 0, { round: true, start: 0.35, strength: 0.2 });
  }

  palm(x, z, scale = 1, district = -1) {
    const h = (3.3 + this.random() * 1.4) * scale;
    const lean = (this.random() - 0.5) * 0.7 * scale;
    const rot = this.random() * Math.PI * 2;
    this.add("cylinder", { x, z, rot, sx: 0.17 * scale, sy: h, sz: 0.17 * scale, shear: lean, color: PALETTE.trunk, district });
    const top = offsetPoint(x, z, rot, lean, 0);
    this.add("palm", { ...top, y: h, rot: this.random() * 6, sx: 3.6 * scale, sy: 1.7 * scale, sz: 3.6 * scale, kind: KIND.foliage, color: PALETTE.palm, district });
    this.shadow(x, z, 0.17 * scale, 0.17 * scale, h * 0.8, 0, { strength: 0.14 });
    this.shadow(top.x, top.z, 1.9 * scale, 1.9 * scale, h, 0, { round: true, start: 0.8, strength: 0.15 });
  }

  person(x, z, { district = -1, scale = 1, color } = {}) {
    this.add("person", { x, z, rot: this.random() * Math.PI * 2, sx: 0.3 * scale, sy: 0.72 * scale, sz: 0.3 * scale, kind: KIND.person, color: color ?? this.pick(PALETTE.clothes), district });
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

// Vehicles are an instance or two plus a contact shadow; all parts share the motion.
const VEHICLE = {
  car: { length: 1.75, width: 0.82 },
  danfo: { length: 2.3, width: 0.95 },
  keke: { length: 1.05, width: 0.62 },
  coach: { length: 4.4, width: 1.05 },
  schoolBus: { length: 2.9, width: 1 },
  truck: { length: 3.5, width: 0.98 },
};

function vehicle(b, type, { x = 0, y = 0, z = 0, rot = 0, motion, phase = 0, district = -1, color, cargo }) {
  const { length, width } = VEHICLE[type];
  const extra = (band = 0, stripe = 0) => [band, stripe, b.random() * 100, phase];
  const part = { x, z, rot: motion ? 0 : rot, motion, district };
  if (type === "car") {
    const paint = color ?? b.pick(PALETTE.cars);
    b.add("box", { ...part, y: y + 0.1, sx: length, sy: 0.36, sz: width, color: paint, extra: extra() });
    b.add("box", { ...part, y: y + 0.1, sx: 0.98, sy: 0.3, sz: width - 0.1, offset: [-0.08, 0.36, 0], kind: KIND.vehicle, color: paint, extra: extra(0.02) });
  } else if (type === "danfo") {
    b.add("box", { ...part, y: y + 0.1, sx: length, sy: 0.92, sz: width, kind: KIND.vehicle, color: PALETTE.danfo, extra: extra(0.56, 1) });
  } else if (type === "keke") {
    b.add("box", { ...part, y: y + 0.1, sx: length, sy: 0.8, sz: width, kind: KIND.vehicle, color: PALETTE.danfo, extra: extra(0.42, 0) });
  } else if (type === "coach") {
    b.add("box", { ...part, y: y + 0.12, sx: length, sy: 1.3, sz: width, kind: KIND.vehicle, color: color ?? b.pick(PALETTE.coach), extra: extra(0.5, 1) });
  } else if (type === "schoolBus") {
    b.add("box", { ...part, y: y + 0.1, sx: length, sy: 1.05, sz: width, kind: KIND.vehicle, color: PALETTE.danfo, extra: extra(0.52, 0) });
  } else if (type === "truck") {
    b.add("box", { ...part, y: y + 0.1, sx: 0.95, sy: 1.05, sz: width, offset: [length / 2 - 0.48, 0, 0], kind: KIND.vehicle, color: color ?? PALETTE.coach[0], extra: extra(0.55) });
    b.add("box", { ...part, y: y + 0.18, sx: 2.45, sy: 1.0, sz: width, offset: [-0.5, 0, 0], color: cargo ?? b.pick(PALETTE.containers), extra: extra() });
  }
  b.contactShadow({ ...part, y, length, width, phase });
}

// ---------------------------------------------------------------- city plan

const RING_INNER = 21;
const RING_OUTER = 56;
const AVENUE_HALF = 1.8;
const AVENUES = DISTRICTS.map((district) => district.angle + Math.PI / 8);
const LOCAL_STREETS = [71, 86];
const BRIDGE_ANGLE = Math.PI + Math.PI / 8;
const HAZE_NEAR = 56;
const HAZE_FAR = 98;

// Water is a lagoon to the north-west, the sea to the east and a harbour inlet.
const WATER = [
  { x: -46, z: -74, r: 24 }, { x: -78, z: -62, r: 24 }, { x: -22, z: -97, r: 26 },
  { x: -72, z: -110, r: 40 }, { x: -122, z: -72, r: 40 }, { x: -120, z: -125, r: 52 },
  { x0: 70, x1: 260, z0: -260, z1: 260 },
  { x0: 41, x1: 74, z0: -11.5, z1: -3.5 },
];

function inWater(x, z, margin = 0) {
  return WATER.some((w) => (w.r ? Math.hypot(x - w.x, z - w.z) < w.r + margin : x > w.x0 - margin && x < w.x1 + margin && z > w.z0 - margin && z < w.z1 + margin));
}

function angleGap(a, b) {
  const d = (((a - b) % (Math.PI * 2)) + Math.PI * 3) % (Math.PI * 2) - Math.PI;
  return Math.abs(d);
}

/**
 * Local frame of a district: +x runs along the ring, +z points away from the
 * centre (towards the district's camera), so fronts face +z.
 */
function districtFrame(id) {
  const index = DISTRICTS.findIndex((district) => district.id === id);
  const angle = DISTRICTS[index].angle;
  const { x: cx, z: cz } = districtCentre(id);
  return { d: index, rot: angle, at: (lx, lz, r = 0) => ({ ...offsetPoint(cx, cz, angle, lx, lz), rot: angle + r, district: index }) };
}

// ---------------------------------------------------------------- ground, water and roads

function buildGround(b) {
  b.flat("disc", { y: -0.2, sx: 360, sy: 0.2, sz: 360, kind: KIND.ground, color: PALETTE.ground });
  for (const w of WATER) {
    if (w.r) {
      b.flat("disc", { x: w.x, y: -0.1, z: w.z, sx: (w.r + 1.6) * 2, sy: 0.112, sz: (w.r + 1.6) * 2, kind: KIND.ground, color: PALETTE.shore });
      b.flat("disc", { x: w.x, y: -0.1, z: w.z, sx: w.r * 2, sy: 0.125, sz: w.r * 2, kind: KIND.water, color: PALETTE.water });
    } else {
      const edge = w.x1 - w.x0 > 60 ? 2.6 : 0.7;
      const x = (w.x0 + w.x1) / 2, z = (w.z0 + w.z1) / 2;
      b.flat("box", { x, y: -0.1, z, sx: w.x1 - w.x0 + edge * 2, sy: 0.112, sz: w.z1 - w.z0 + edge * 2, kind: KIND.ground, color: edge > 1 ? PALETTE.shore : PALETTE.apron });
      b.flat("box", { x, y: -0.1, z, sx: w.x1 - w.x0, sy: 0.125, sz: w.z1 - w.z0, kind: KIND.water, color: PALETTE.water });
    }
  }
}

function road(b, x0, z0, x1, z1, width, { marked = true, color = PALETTE.asphalt } = {}) {
  const dx = x1 - x0, dz = z1 - z0;
  b.flat("box", { x: (x0 + x1) / 2, z: (z0 + z1) / 2, rot: Math.atan2(-dz, dx), sx: Math.hypot(dx, dz), sy: 0.06, sz: width, kind: KIND.road, color, extra: [marked ? 1 : 0, 0, 0, 0] });
}

function radialRoad(b, angle, r0, r1, width, options) {
  const s = Math.sin(angle), c = Math.cos(angle);
  road(b, s * r0, c * r0, s * r1, c * r1, width, options);
}

/** Distance along a radial line from r0 to the first water, capped at r1. */
function shoreAlong(angle, r0, r1) {
  let r = r0;
  while (r < r1 && !inWater(Math.sin(angle) * r, Math.cos(angle) * r, 1)) r += 0.5;
  return r;
}

function ringRoad(b, radius, width, segments) {
  for (let i = 0; i < segments; i += 1) {
    const a = ((i + 0.5) / segments) * Math.PI * 2;
    const length = ((Math.PI * 2 * radius) / segments) * 1.03;
    b.flat("box", { x: Math.sin(a) * radius, z: Math.cos(a) * radius, rot: a, sx: length, sy: 0.06, sz: width, kind: KIND.road, color: PALETTE.asphalt, extra: [1, 0, 0, 0] });
  }
}

function sectorOf(angle) {
  return ((Math.round(angle / (Math.PI / 4)) % 8) + 8) % 8;
}

/** Neighbourhood streets: unpaved laterite towards the lagoon, worn asphalt elsewhere. */
function streetColour(angle) {
  return [5, 6].includes(sectorOf(angle)) ? PALETTE.laterite : PALETTE.street;
}

const LOCAL_RADIALS = DISTRICTS.flatMap((district) => [-1, 0, 1].map((k) => district.angle + (k * Math.PI) / 16));

function buildRoads(b) {
  ringRoad(b, RING_INNER, 4.4, 48);
  ringRoad(b, RING_OUTER, 4, 80);
  for (const angle of AVENUES) {
    radialRoad(b, angle, RING_INNER + 2.2, RING_OUTER - 2, AVENUE_HALF * 2);
    radialRoad(b, angle, RING_OUTER + 2, shoreAlong(angle, RING_OUTER + 2, 118), AVENUE_HALF * 2);
    // Zebra crossing where the avenue meets the roundabout.
    const r = RING_INNER + 4.4;
    b.flat("box", { x: Math.sin(angle) * r, y: 0.01, z: Math.cos(angle) * r, rot: angle, sx: AVENUE_HALF * 2 - 0.3, sy: 0.06, sz: 1.3, kind: KIND.zebra, color: PALETTE.asphalt });
  }
  // Local streets: arcs between the avenues and short radial streets.
  for (const radius of LOCAL_STREETS) {
    AVENUES.forEach((from, index) => {
      const a0 = from + (AVENUE_HALF - 0.2) / radius;
      const a1 = from + Math.PI / 4 - (AVENUE_HALF - 0.2) / radius;
      const pieces = Math.ceil(((a1 - a0) * radius) / 9);
      for (let i = 0; i < pieces; i += 1) {
        const s0 = a0 + ((a1 - a0) * i) / pieces, s1 = a0 + ((a1 - a0) * (i + 1)) / pieces;
        const mid = (s0 + s1) / 2;
        if (inWater(Math.sin(mid) * radius, Math.cos(mid) * radius, 1.5)) continue;
        const length = (s1 - s0) * radius * 1.02;
        b.flat("box", { x: Math.sin(mid) * radius, z: Math.cos(mid) * radius, rot: mid, sx: length, sy: 0.05, sz: 2.2, kind: KIND.road, color: streetColour(mid), extra: [0, index, 0, 0] });
      }
    });
  }
  for (const angle of LOCAL_RADIALS) {
    const end = shoreAlong(angle, RING_OUTER + 2, LOCAL_STREETS.at(-1) + 1.1);
    if (end > RING_OUTER + 6) radialRoad(b, angle, RING_OUTER + 2, end, 2.2, { marked: false, color: streetColour(angle) });
  }
}

function buildBridge(b) {
  const s = Math.sin(BRIDGE_ANGLE), c = Math.cos(BRIDGE_ANGLE);
  const start = shoreAlong(BRIDGE_ANGLE, RING_OUTER + 2, 118) - 0.5, end = 175;
  const mid = (start + end) / 2, length = end - start, rot = BRIDGE_ANGLE - Math.PI / 2;
  b.add("box", { x: s * mid, y: 0.2, z: c * mid, rot, sx: length, sy: 0.42, sz: 4.4, color: PALETTE.concrete });
  b.add("box", { x: s * mid, y: 0.62, z: c * mid, rot, sx: length, sy: 0.02, sz: 3.6, kind: KIND.road, color: PALETTE.asphalt, extra: [1, 0, 0, 0] });
  for (let r = start + 5; r < 130; r += 8) b.add("box", { x: s * r, y: -0.1, z: c * r, rot, sx: 0.8, sy: 0.32, sz: 3.4, color: PALETTE.concrete });
  b.shadow(s * mid, c * mid, length, 4.4, 0.62, rot);
  for (let i = 0; i < b.count(5); i += 1) {
    vehicle(b, i % 3 === 0 ? "danfo" : "car", { x: s * (start + 1), y: 0.58, z: c * (start + 1), motion: [MOTION.shuttle, rot, 70, 1.9], phase: i / b.count(5) });
  }
}

// ---------------------------------------------------------------- the roundabout and Neo's monument

function buildLandmark(b) {
  // Island layers step up by 0.01 so they never fight in the depth buffer; all stay under the shadow plane.
  b.flat("disc", { sx: 38.8, sy: 0.12, sz: 38.8, kind: KIND.kerb, color: PALETTE.stone });
  b.flat("disc", { sx: 38.2, sy: 0.13, sz: 38.2, kind: KIND.ground, color: hex("#7f9461") });
  b.flat("disc", { sx: 35.6, sy: 0.14, sz: 35.6, kind: KIND.ground, color: PALETTE.lawn });
  for (const rot of [0.62, 0.62 + Math.PI / 2]) b.flat("box", { rot, sx: 37.6, sy: 0.15, sz: 1.6, kind: KIND.ground, color: PALETTE.paving, extra: [1, 0, 0, 0] });
  b.flat("disc", { sx: 17, sy: 0.16, sz: 17, kind: KIND.ground, color: PALETTE.paving, extra: [1, 0, 0, 0] });
  b.flat("disc", { sx: 9.6, sy: 0.17, sz: 9.6, kind: KIND.ground, color: PALETTE.lawn });

  // The Neo "N": two uprights and a diagonal on a stone plinth, facing the default view.
  const R = 0.62, top = 1.35, height = 6.1;
  const at = (lx) => offsetPoint(0, 0, R, lx, 0);
  b.add("box", { rot: R, sx: 7.4, sy: 0.38, sz: 3.6, color: PALETTE.stone });
  b.add("box", { y: 0.38, rot: R, sx: 6.2, sy: 0.97, sz: 2.5, color: hex("#cbc1ae") });
  b.add("box", { ...at(-1.75), y: top, rot: R, sx: 1.2, sy: height, sz: 0.9, color: PALETTE.neo.lime });
  b.add("box", { ...at(1.75), y: top, rot: R, sx: 1.2, sy: height, sz: 0.9, color: PALETTE.neo.blue });
  b.add("box", { ...at(1.2), y: top, rot: R, sx: 1.2, sy: height, sz: 0.6, shear: -2.4, color: PALETTE.neo.teal });
  b.shadow(0, 0, 7.4, 3.6, top, R);
  b.shadow(0, 0, 4.7, 0.9, top + height, R);
  for (let i = 0; i < 8; i += 1) {
    const a = R + (i / 8) * Math.PI * 2 + Math.PI / 8;
    b.add("sphere", { x: Math.sin(a) * 3.9, y: 0.1, z: Math.cos(a) * 3.9, sx: 1.3, sy: 0.7, sz: 1.3, kind: KIND.foliage, color: PALETTE.canopy[3] });
  }
  for (let i = 0; i < 8; i += 1) {
    const a = R + (i / 8) * Math.PI * 2 + Math.PI / 8;
    b.palm(Math.sin(a) * 14, Math.cos(a) * 14, 1.14);
  }
  for (let i = 0; i < 5; i += 1) {
    const p = offsetPoint(0, 0, R, -3 + i * 1.4 + b.random() * 0.4, 5.6 + b.random() * 1.2);
    b.person(p.x, p.z);
  }
  b.blockers.push([0, 0, RING_INNER + 2]);
}

// ---------------------------------------------------------------- districts
// Each builder works in its district frame: +x along the ring, +z towards its camera.

function buildShopping(b) {
  const F = districtFrame("shopping"), district = F.d;
  b.flat("box", { ...F.at(0, -0.5), sx: 24, sy: 0.04, sz: 22, kind: KIND.ground, color: PALETTE.paving, extra: [1, 0, 0, 0] });
  // Two-storey plaza with lock-up shops on the ground floor.
  const plaza = F.at(0, -8);
  b.building({ ...plaza, w: 17, d: 5.4, h: FLOOR * 2 + 0.25, color: PALETTE.walls[0], shop: true, tanks: 3, dish: true, lit: 0.75 });
  for (let i = 0; i < 6; i += 1) {
    b.awning({ ...F.at((i - 2.5) * 2.75, -8), w: 3, d: 5.4 });
  }
  // Stalls under umbrellas: the colourful accent of the market.
  for (const lz of [-1.6, 2.4, 6.4]) {
    for (const lx of [-3.1, 0.3, 3.7, 7.1]) {
      const p = F.at(lx + (b.random() - 0.5) * 0.4, lz + (b.random() - 0.5) * 0.4);
      b.add("box", { ...p, sx: 1.7, sy: 0.7, sz: 1.1, color: hex("#8a6a4f") });
      b.add("box", { ...p, y: 0.7, sx: 1.5, sy: 0.14, sz: 0.9, color: b.pick(PALETTE.goods) });
      b.add("cylinder", { ...p, sx: 0.07, sy: 1.9, sz: 0.07, color: PALETTE.darkSteel });
      b.add("cone", { ...p, y: 1.45, sx: 2.55, sy: 0.5, sz: 2.55, color: b.pick(PALETTE.umbrellas) });
      b.shadow(p.x, p.z, 2.5, 2.5, 1.9, 0, { round: true, start: 0.7 });
    }
  }
  // Open market shed with a long-span roof.
  for (const lz of [-2.2, 2.2, 6.6]) for (const lx of [-9.8, -6.2]) b.add("cylinder", { ...F.at(lx, lz), sx: 0.18, sy: 2.1, sz: 0.18, color: PALETTE.steel });
  b.add("gable", { ...F.at(-8, 2.2, Math.PI / 2), y: 2.1, sx: 10.6, sy: 0.7, sz: 4.6, kind: KIND.roof, color: PALETTE.roofs[3] });
  for (const lz of [-1, 1.6, 4.2]) for (const lx of [-8.9, -7.1]) {
    b.add("box", { ...F.at(lx, lz), sx: 1.1, sy: 0.7, sz: 1.9, color: hex("#8a6a4f") });
    b.add("box", { ...F.at(lx, lz), y: 0.7, sx: 0.9, sy: 0.12, sz: 1.7, color: b.pick(PALETTE.goods) });
  }
  const shed = F.at(-8, 2.2);
  b.shadow(shed.x, shed.z, 4.6, 10.6, 2.6, F.rot);
  // Lock-up shops facing the yard.
  for (const lz of [-2.4, 1.2, 4.8]) {
    const p = F.at(10.9, lz, -Math.PI / 2);
    b.building({ ...p, w: 3.2, d: 2.4, h: FLOOR + 0.2, roof: "gable", roofColor: PALETTE.roofs[b.random() < 0.5 ? 0 : 3], shop: true, lit: 0.9 });
    b.awning({ ...p, w: 3.2, d: 2.4 });
  }
  // Shoppers in the aisles.
  const aisles = [[-1.4, null], [2, null], [5.4, null], [null, 0.4], [null, 4.4], [null, 8.6]];
  for (let i = 0; i < b.count(30); i += 1) {
    const [ax, az] = b.pick(aisles);
    const lx = ax ?? -3 + b.random() * 12, lz = az ?? -3.6 + b.random() * 12;
    const p = F.at(lx + (b.random() - 0.5) * 0.6, lz + (b.random() - 0.5) * 0.6);
    b.person(p.x, p.z, { district });
  }
  vehicle(b, "danfo", { ...F.at(-6, 10.4), district });
  vehicle(b, "keke", { ...F.at(-2.4, 10.5), district });
  vehicle(b, "keke", { ...F.at(-0.8, 10.6, 0.2), district });
  vehicle(b, "car", { ...F.at(3.4, 10.4), district });
  for (const [lx, lz] of [[-10, 10], [9.8, 9.6]]) {
    const p = F.at(lx, lz);
    b.tree(p.x, p.z, 1.05, district);
  }
  const { x, z } = districtCentre("shopping");
  b.blockers.push([x, z, 13]);
}

// Taper the back corners where the two avenues converge towards the roundabout.
function boundaryWalls(b, F, color) {
  b.add("box", { ...F.at(0, -11.7), sx: 17.4, sy: 1, sz: 0.26, color });
  for (const side of [-1, 1]) {
    b.add("box", { ...F.at(side * 10.2, -7.9, side * Math.atan2(3, 7.6)), sx: 0.26, sy: 1, sz: 8.25, color });
    b.add("box", { ...F.at(side * 11.7, 3.8), sx: 0.26, sy: 1, sz: 15.8, color });
  }
}

function buildHomes(b) {
  const F = districtFrame("homes"), district = F.d;
  b.flat("box", { ...F.at(0, 0), sx: 23.6, sy: 0.035, sz: 23.6, kind: KIND.ground, color: hex("#d3c9b2") });
  // Estate wall and gate.
  const wall = PALETTE.walls[1];
  boundaryWalls(b, F, wall);
  for (const lx of [-7.2, 7.2]) b.add("box", { ...F.at(lx, 11.7), sx: 9.2, sy: 1, sz: 0.28, color: wall });
  for (const lx of [-2.5, 2.5]) b.add("box", { ...F.at(lx, 11.7), sx: 0.7, sy: 1.6, sz: 0.7, color: PALETTE.stone });
  b.add("box", { ...F.at(0, 11.7), y: 0.85, sx: 4.3, sy: 0.12, sz: 0.1, color: PALETTE.darkSteel });
  // Estate roads.
  b.flat("box", { ...F.at(0, 3), sx: 2.6, sy: 0.05, sz: 26, kind: KIND.road, color: PALETTE.street });
  b.flat("box", { ...F.at(0, 0), sx: 22.8, sy: 0.05, sz: 2.4, kind: KIND.road, color: PALETTE.street });
  b.flat("box", { ...F.at(-6.4, -2.6), sx: 9, sy: 0.045, sz: 2.4, kind: KIND.ground, color: PALETTE.lawn });
  // Two blocks of flats with balconies.
  const flats = (lx, lz, r, w, d, color) => {
    const p = F.at(lx, lz, r);
    b.building({ ...p, w, d, h: 4 * FLOOR + 0.25, color, tanks: 4, dish: true, lit: 0.7 });
    b.balconies({ ...p, w, d, floors: 4 });
  };
  flats(-5.8, -7, 0, 7.4, 4.2, PALETTE.walls[1]);
  flats(6.5, -6, -Math.PI / 2, 8.4, 4, PALETTE.walls[5]);
  for (let i = 0; i < 4; i += 1) vehicle(b, "car", { ...F.at(-9.2 + i * 1.3, -3.8, Math.PI / 2), district });
  // Walled compounds: duplexes and bungalows facing the estate road.
  [-8.9, -3.9, 3.9, 8.9].forEach((lx, index) => {
    b.compound({ ...F.at(lx, 6.3, Math.PI), w: 4.6, d: 9 });
    const duplex = index === 0 || index === 2;
    b.building({ ...F.at(lx, 8.2, Math.PI), w: 3.7, d: 4, h: duplex ? 2 * FLOOR + 0.1 : FLOOR + 0.15, roof: "hip", roofColor: PALETTE.roofs[[0, 2, 1, 3][index]], color: [PALETTE.walls[0], PALETTE.walls[7], PALETTE.walls[6], PALETTE.walls[2]][index], lit: 0.7 });
    vehicle(b, "car", { ...F.at(lx + 0.6, 3.6, Math.PI / 2), district });
    if (!duplex) {
      const t = F.at(lx - 1.6, 4.4);
      b.tankStand(t.x, t.z, district);
    }
    const p = F.at(lx + (index % 2 ? 1.6 : -1.6), 3);
    b.palm(p.x, p.z, 0.75, district);
  });
  for (const [lx, lz] of [[-1.6, -9], [1.9, -9.5], [-1.9, -4.5], [1.9, -3], [-5, 1.5], [5.5, 1.5], [-10, 1.5], [10, 1.5]]) {
    const p = F.at(lx, lz);
    b.palm(p.x, p.z, 0.8, district);
  }
  const { x, z } = districtCentre("homes");
  b.blockers.push([x, z, 13]);
}

function buildBusiness(b) {
  const F = districtFrame("business"), district = F.d;
  b.flat("box", { ...F.at(0, 0), sx: 24, sy: 0.04, sz: 24, kind: KIND.ground, color: PALETTE.paving, extra: [1, 0, 0, 0] });
  b.flat("box", { ...F.at(2.6, 9.6), sx: 15, sy: 0.05, sz: 4.4, kind: KIND.road, color: PALETTE.street });
  const office = (lx, lz, w, d, floors, color, base = 0) => {
    const p = F.at(lx, lz);
    const h = floors * 1.1 + 0.45;
    b.building({ ...p, y: base, w, d, h, kind: KIND.office, color, roof: "none", lit: 0.7 });
    b.add("box", { ...F.at(lx - w * 0.15, lz - d * 0.1), y: base + h, sx: w * 0.42, sy: 0.75, sz: d * 0.38, color: PALETTE.concrete, district });
  };
  // Podium and the tallest tower, then two mid-rise towers; no more than three tall ones.
  b.building({ ...F.at(-6.1, -5), w: 7.4, d: 7.4, h: FLOOR * 2, color: PALETTE.walls[6], shop: true, tanks: 0, lit: 0.8 });
  office(-6.1, -5.4, 5, 5, 10, hex("#dcd7cd"), FLOOR * 2);
  office(6.8, -3.6, 5, 6, 8, hex("#c9c4bb"));
  office(-6.6, 5.6, 4.6, 4.6, 6, hex("#e4dfd5"));
  office(1.4, -8.8, 6.4, 3.6, 5, hex("#d3cdc2"));
  const annex = F.at(6.8, 6.2);
  b.building({ ...annex, w: 5.8, d: 4.2, h: 3 * FLOOR + 0.2, color: PALETTE.walls[2], shop: true, tanks: 2, dish: true });
  b.awning({ ...annex, w: 5.8, d: 4.2 });
  b.building({ ...F.at(0.4, 2.4), w: 4.6, d: 3.6, h: FLOOR + 0.5, color: PALETTE.walls[5], tanks: 1, lit: 0.9 });
  for (let i = 0; i < 9; i += 1) {
    if (b.random() < 0.2) continue;
    vehicle(b, "car", { ...F.at(-4 + i * 1.45, 9.6, Math.PI / 2), district });
  }
  for (const [lx, lz] of [[-2.4, 6.6], [-0.4, -3.4], [3.4, 2], [-10.4, 10.4]]) {
    const p = F.at(lx, lz);
    b.tree(p.x, p.z, 0.85, district);
  }
  for (const lz of [-1, 1.6]) {
    const p = F.at(-10.6, lz);
    b.palm(p.x, p.z, 0.85, district);
  }
  for (let i = 0; i < 6; i += 1) {
    const p = F.at(-3 + b.random() * 6, 4.6 + b.random() * 1.6);
    b.person(p.x, p.z, { district });
  }
  const { x, z } = districtCentre("business");
  b.blockers.push([x, z, 13]);
}

function buildLogistics(b) {
  const F = districtFrame("logistics"), district = F.d;
  // Concrete apron, kept clear of the harbour inlet that runs out to the sea.
  b.flat("box", { ...F.at(-4.4, 0), sx: 15.4, sy: 0.04, sz: 24, kind: KIND.ground, color: PALETTE.apron, extra: [1, 0, 0, 0] });
  b.flat("box", { ...F.at(7.5, -4.6), sx: 8.6, sy: 0.04, sz: 14.8, kind: KIND.ground, color: PALETTE.apron, extra: [1, 0, 0, 0] });
  b.add("box", { ...F.at(3.4, 7.5), sx: 0.3, sy: 0.3, sz: 9, color: PALETTE.concrete });
  // The ring road crosses the inlet on a short bridge.
  for (const lz of [15.3, 19.9]) b.add("box", { ...F.at(7.5, lz), sx: 9, sy: 0.45, sz: 0.25, color: PALETTE.concrete });
  // Warehouses with long-span roofs and loading doors.
  [[-4.4, 9.2, 6.4, PALETTE.roofs[1]], [5.4, 7.2, 6, PALETTE.roofs[3]]].forEach(([lx, w, d, roofColor]) => {
    b.building({ ...F.at(lx, -7.8), w, d, h: 3, roof: "gable", roofColor, color: PALETTE.walls[6], lit: 0.4 });
    const doors = Math.floor(w / 3.4);
    for (let i = 0; i < doors; i += 1) {
      const lxDoor = lx - ((doors - 1) * 3.4) / 2 + i * 3.4;
      b.add("box", { ...F.at(lxDoor, -7.8 + d / 2 + 0.02), sx: 1.9, sy: 2, sz: 0.06, kind: KIND.lamp, color: hex("#55575b"), extra: [0, 1, 0, 0] });
      if (i < 2) vehicle(b, "truck", { ...F.at(lxDoor, -7.8 + d / 2 + 2.1, -Math.PI / 2), district });
    }
  });
  // Container stacks in muted colours.
  for (const lx of [-9.6, -6.9, -4.2]) {
    for (let row = 0; row < 6; row += 1) {
      const lz = 0.1 + row * 1.12;
      const levels = 1 + Math.floor(b.random() * 3);
      for (let level = 0; level < levels; level += 1) b.add("box", { ...F.at(lx, lz), y: level * 1.02, sx: 2.5, sy: 1, sz: 1, color: b.pick(PALETTE.containers) });
    }
    const p = F.at(lx, 2.9);
    b.shadow(p.x, p.z, 2.5, 6.6, 2.4, F.rot);
  }
  // Ship-to-shore gantry crane on the quay, its boom over the water.
  const crane = hex("#b05a4c"), boom = hex("#e6e1d6");
  for (const lx of [0.7, 2.9]) for (const lz of [6.2, 9.8]) {
    const p = F.at(lx, lz);
    b.add("box", { ...p, sx: 0.32, sy: 7.2, sz: 0.32, color: crane });
    b.shadow(p.x, p.z, 0.32, 0.32, 7.2, F.rot);
  }
  for (const lx of [0.7, 2.9]) b.add("box", { ...F.at(lx, 8), y: 7.2, sx: 0.32, sy: 0.4, sz: 3.6, color: crane });
  for (const lz of [6.2, 9.8]) b.add("box", { ...F.at(1.8, lz), y: 7.2, sx: 2.6, sy: 0.4, sz: 0.36, color: crane });
  b.add("box", { ...F.at(4.4, 8), y: 7.6, sx: 13.6, sy: 0.45, sz: 0.7, color: boom });
  b.add("box", { ...F.at(-1.4, 8), y: 7.2, sx: 2.2, sy: 1.1, sz: 2.4, color: boom });
  b.add("box", { ...F.at(7.6, 8), y: 6.2, sx: 0.9, sy: 1.4, sz: 0.9, color: PALETTE.darkSteel });
  const boomAt = F.at(4.4, 8);
  b.shadow(boomAt.x, boomAt.z, 13.6, 0.7, 8, F.rot);
  // A small feeder vessel moored in the inlet.
  const hull = F.at(7.7, 9.2);
  b.add("box", { ...hull, y: -0.3, sx: 3, sy: 1.3, sz: 11, color: hex("#43515e") });
  b.add("box", { ...F.at(7.7, 13.4), y: 1, sx: 2.6, sy: 1.8, sz: 1.9, kind: KIND.building, color: PALETTE.walls[6], extra: [0.8, 0, 3, 0] });
  for (let i = 0; i < 4; i += 1) b.add("box", { ...F.at(7.7, 5.2 + i * 1.9), y: 1, sx: 2.5, sy: 1, sz: 1.1, color: b.pick(PALETTE.containers) });
  b.shadow(hull.x, hull.z, 3, 11, 1.6, F.rot);
  b.building({ ...F.at(-9, 9.4), w: 4.4, d: 3.4, h: 2 * FLOOR + 0.2, color: PALETTE.walls[5], tanks: 2, lit: 0.8 });
  vehicle(b, "truck", { ...F.at(-1.4, 2, -Math.PI / 2), district });
  for (let i = 0; i < 4; i += 1) {
    const p = F.at(-1.6 + b.random() * 1.7, 4.1 + b.random() * 2.3);
    b.person(p.x, p.z, { district, color: hex("#d9a43a") });
  }
  const { x, z } = districtCentre("logistics");
  b.blockers.push([x, z, 13]);
}

function buildStadium(b) {
  const { x: cx, z: cz } = districtCentre("stadium");
  const district = DISTRICTS.findIndex((item) => item.id === "stadium");
  const rot = Math.atan2(cx, cz) + Math.PI / 2;
  const place = (lx, lz) => offsetPoint(cx, cz, rot, lx, lz);
  b.flat("disc", { x: cx, z: cz, rot, sx: 26, sy: 0.04, sz: 22.6, kind: KIND.ground, color: PALETTE.paving, district });
  b.flat("disc", { x: cx, z: cz, rot, sx: 17.4, sy: 0.08, sz: 13, kind: KIND.ground, color: hex("#b97d62"), district });
  b.flat("box", { x: cx, z: cz, rot, sx: 12, sy: 0.12, sz: 7.4, kind: KIND.pitch, color: PALETTE.pitch, district });
  const segments = b.q.density > 0.7 ? 32 : 24;
  const green = hex("#3f7a52");
  for (let i = 0; i < segments; i += 1) {
    const a = (i / segments) * Math.PI * 2;
    for (const [rx, rz, h, depth, color] of [[9.4, 7, 1.5, 2, hex("#d8d2c7")], [11.3, 8.8, 3.2, 2, hex("#ccc5b9")]]) {
      const { x, z } = place(Math.cos(a) * rx, Math.sin(a) * rz);
      const tangent = Math.atan2(-Math.sin(a) * rx, Math.cos(a) * rz);
      const length = ((Math.PI * 2 * ((rx + rz) / 2)) / segments) * 1.14;
      const segRot = rot + tangent + Math.PI / 2;
      b.add("box", { x, z, rot: segRot, sx: length, sy: h, sz: depth, color, district });
      if (rx > 10) {
        const band = place(Math.cos(a) * (rx + 0.78), Math.sin(a) * (rz + 0.78));
        b.add("box", { ...band, y: h - 0.55, rot: segRot, sx: length, sy: 0.4, sz: 0.5, color: green, district });
      }
    }
    // Cantilevered roof over the main stand.
    if (Math.sin(a) < -0.86) {
      const p = place(Math.cos(a) * 11.6, Math.sin(a) * 9.1);
      b.add("cylinder", { ...p, y: 3.2, sx: 0.24, sy: 1.1, sz: 0.24, color: PALETTE.steel, district });
      b.add("box", { ...p, y: 4.3, rot: rot + Math.atan2(-Math.sin(a) * 11.3, Math.cos(a) * 8.8) + Math.PI / 2, sx: 4.6, sy: 0.16, sz: 3.4, color: PALETTE.walls[6], district });
    }
  }
  // Floodlight masts, off in daylight; they come on with the district's lights.
  for (const [lx, lz] of [[-11.2, -8.6], [11.2, -8.6], [-11.2, 8.6], [11.2, 8.6]]) {
    const p = place(lx, lz);
    b.add("cylinder", { ...p, sx: 0.3, sy: 10.4, sz: 0.3, color: PALETTE.steel, district });
    b.add("box", { ...p, y: 10.4, rot: rot + Math.atan2(lx, lz), sx: 1.8, sy: 1, sz: 0.4, kind: KIND.lamp, color: hex("#dedcd5"), district, extra: [0, 1.6, 0, 0] });
    b.shadow(p.x, p.z, 0.4, 0.4, 11, 0);
  }
  b.shadow(cx, cz, 24.6, 19.6, 3.6, rot, { round: true });
  for (let i = 0; i < b.count(12); i += 1) {
    const p = place(-3 + b.random() * 6, -11.6 - b.random() * 1.2);
    b.person(p.x, p.z, { district, color: b.random() < 0.5 ? green : PALETTE.walls[6] });
  }
  b.blockers.push([cx, cz, 13]);
}

function buildEvents(b) {
  const F = districtFrame("events"), district = F.d;
  b.flat("box", { ...F.at(0, 0), sx: 24, sy: 0.035, sz: 24, kind: KIND.ground, color: hex("#d4cab7") });
  b.flat("box", { ...F.at(6.8, -1), sx: 9.4, sy: 0.045, sz: 12.6, kind: KIND.ground, color: PALETTE.lawn });
  b.flat("box", { ...F.at(-3.4, 8.6), sx: 16.4, sy: 0.05, sz: 5.8, kind: KIND.road, color: PALETTE.street });
  // The event hall with a hipped roof and a porte-cochère.
  b.building({ ...F.at(-3.7, -4), w: 12.2, d: 8.4, h: 3.7, color: PALETTE.walls[6], roof: "hip", roofColor: PALETTE.roofs[3], lit: 0.85 });
  b.add("box", { ...F.at(-4, 1.7), y: 2.35, sx: 6.2, sy: 0.3, sz: 3, color: PALETTE.walls[6] });
  for (const lx of [-6.7, -1.3]) b.add("cylinder", { ...F.at(lx, 2.9), sx: 0.3, sy: 2.35, sz: 0.3, color: PALETTE.walls[6] });
  const porch = F.at(-4, 1.7);
  b.shadow(porch.x, porch.z, 6.2, 3, 2.6, F.rot, { start: 0.6 });
  // White marquee over the lawn, which glows when the lights come on.
  const tent = F.at(6.8, -1.2, Math.PI / 2);
  for (const lx of [3.6, 10]) for (const lz of [-5.6, -1.2, 3.2]) b.add("cylinder", { ...F.at(lx, lz), sx: 0.14, sy: 1.7, sz: 0.14, color: PALETTE.walls[6] });
  b.add("hip", { ...tent, y: 1.7, sx: 9.6, sy: 1.5, sz: 6.8, kind: KIND.lamp, color: hex("#f6f3ec"), extra: [0, 0.55, 0, 0] });
  b.shadow(tent.x, tent.z, 9.6, 6.8, 2.6, tent.rot, { start: 0.55 });
  for (const [lx, lz] of [[5.4, -4], [8.2, -4], [5.4, -1], [8.2, -1], [5.4, 2], [8.2, 2]]) b.add("cylinder", { ...F.at(lx, lz), sx: 1, sy: 0.38, sz: 1, color: PALETTE.walls[6] });
  for (const lz of [7.2, 10]) {
    for (let i = 0; i < 10; i += 1) {
      if (b.random() < 0.25) continue;
      vehicle(b, "car", { ...F.at(-10.6 + i * 1.5, lz, Math.PI / 2), district });
    }
  }
  for (let i = 0; i < b.count(10); i += 1) {
    const p = F.at(-6.5 + b.random() * 5, 3.6 + b.random() * 1.6);
    b.person(p.x, p.z, { district });
  }
  for (const side of [-1, 1]) for (const lz of [-10, -3]) {
    const p = F.at(side * (lz < -5 ? 9 : 11), lz);
    b.palm(p.x, p.z, 0.85, district);
  }
  const { x, z } = districtCentre("events");
  b.blockers.push([x, z, 13]);
}

function buildTravel(b) {
  const F = districtFrame("travel"), district = F.d;
  // Interstate motor park: a tarmac yard, a long canopy shed, coaches in bays and ticket kiosks.
  b.flat("box", { ...F.at(0, 0.6), sx: 24, sy: 0.05, sz: 22.8, kind: KIND.road, color: hex("#646368") });
  for (const lz of [-4.6, -0.8]) for (let i = 0; i < 7; i += 1) b.add("cylinder", { ...F.at(-9 + i * 3, lz), sx: 0.22, sy: 2.8, sz: 0.22, color: PALETTE.walls[6] });
  const canopy = F.at(0, -2.7);
  b.add("gable", { ...canopy, y: 2.8, sx: 20.4, sy: 0.55, sz: 5.4, kind: KIND.roof, color: hex("#e6e2da") });
  b.shadow(canopy.x, canopy.z, 20.4, 5.4, 3.3, F.rot, { start: 0.55 });
  for (let i = 0; i < 6; i += 1) b.add("box", { ...F.at(-7.5 + i * 3, -2.7), sx: 1.8, sy: 0.4, sz: 0.5, color: PALETTE.darkSteel });
  const terminal = F.at(-4.6, -9.4);
  b.building({ ...terminal, w: 8.4, d: 4, h: 2 * FLOOR + 0.2, color: PALETTE.walls[3], shop: true, tanks: 2, dish: true, lit: 0.8 });
  b.awning({ ...terminal, w: 8.4, d: 4 });
  b.building({ ...F.at(5.6, -9.4), w: 6.2, d: 3.4, h: FLOOR + 0.35, color: PALETTE.walls[4], shop: true, tanks: 1, lit: 0.9 });
  for (let i = 0; i < 5; i += 1) vehicle(b, "coach", { ...F.at(-8 + i * 3.4, 2.8, -Math.PI / 2), district });
  for (let i = 0; i < 4; i += 1) {
    const p = F.at(-9.4 + i * 2.3, 9.8);
    b.building({ ...p, w: 1.6, d: 1.3, h: 1.35, tanks: 0, shop: true, color: PALETTE.walls[[0, 4, 2, 7][i]], lit: 1 });
  }
  for (let i = 0; i < 3; i += 1) vehicle(b, "danfo", { ...F.at(10.4, -0.4 + i * 2.8, -Math.PI / 2), district });
  vehicle(b, "coach", { ...F.at(-9, 7.1), motion: [MOTION.shuttle, F.rot, 18, 1.1], district });
  vehicle(b, "danfo", { ...F.at(-9, 7.1), motion: [MOTION.shuttle, F.rot, 18, 1.1], phase: 0.5, district });
  for (let i = 0; i < b.count(16); i += 1) {
    const p = b.random() < 0.5 ? F.at(-9.6 + b.random() * 9, 8.4 + b.random() * 0.6) : F.at(-8 + b.random() * 16, -2.6 + (b.random() - 0.5) * 2.4);
    b.person(p.x, p.z, { district });
  }
  const { x, z } = districtCentre("travel");
  b.blockers.push([x, z, 13]);
}

/** A two-storey school block with a covered corridor along its front. */
function schoolBlock(b, p, w, d, roofColor, district) {
  const at = (lx, lz) => offsetPoint(p.x, p.z, p.rot, lx, lz);
  const h = 2 * FLOOR + 0.1;
  b.building({ ...p, w, d, h, color: PALETTE.walls[0], roof: "none", lit: 0.8 });
  b.add("gable", { ...at(0, 0.65), y: h, rot: p.rot, sx: w + 0.5, sy: 0.85, sz: d + 1.8, kind: KIND.roof, color: roofColor, district });
  b.add("box", { ...at(0, d / 2 + 0.65), y: FLOOR - 0.12, rot: p.rot, sx: w, sy: 0.16, sz: 1.3, color: PALETTE.walls[6], district });
  b.add("box", { ...at(0, d / 2 + 1.25), y: FLOOR, rot: p.rot, sx: w, sy: 0.5, sz: 0.1, color: hex("#5b7fa6"), district });
  const columns = Math.round(w / 2.2);
  for (let i = 0; i <= columns; i += 1) b.add("box", { ...at(-w / 2 + 0.1 + ((w - 0.2) * i) / columns, d / 2 + 1.2), rot: p.rot, sx: 0.2, sy: h, sz: 0.2, color: PALETTE.walls[6], district });
  b.shadow(p.x, p.z, w, d + 1.8, h + 0.5, p.rot);
}

function buildAcademy(b) {
  const F = districtFrame("academy"), district = F.d;
  b.flat("box", { ...F.at(0, 0), sx: 23.6, sy: 0.035, sz: 23.6, kind: KIND.ground, color: hex("#d6cbb5") });
  const wall = PALETTE.walls[0];
  boundaryWalls(b, F, wall);
  for (const lx of [-6.9, 6.9]) b.add("box", { ...F.at(lx, 11.7), sx: 9.8, sy: 0.9, sz: 0.25, color: wall });
  schoolBlock(b, F.at(-3, -7.6), 12, 3.2, PALETTE.roofs[1], district);
  schoolBlock(b, F.at(-9.4, 1.6, Math.PI / 2), 9.4, 3.2, PALETTE.roofs[1], district);
  b.building({ ...F.at(-4.6, 9), w: 6, d: 3, h: FLOOR + 0.15, roof: "hip", roofColor: PALETTE.roofs[0], color: PALETTE.walls[0], lit: 0.9 });
  // Assembly ground with the flag.
  b.flat("box", { ...F.at(-2.6, 0.6), sx: 8, sy: 0.045, sz: 8.4, kind: KIND.ground, color: PALETTE.paving, extra: [1, 0, 0, 0] });
  b.add("cylinder", { ...F.at(-2.6, 4.2), sx: 0.1, sy: 5, sz: 0.1, color: PALETTE.walls[6] });
  [hex("#1f8a4c"), PALETTE.walls[6], hex("#1f8a4c")].forEach((color, i) => b.add("box", { ...F.at(-2.35 + i * 0.42, 4.2), y: 4.25, sx: 0.42, sy: 0.7, sz: 0.04, color }));
  for (let row = 0; row < 4; row += 1) {
    for (let col = 0; col < 7; col += 1) {
      if (b.random() > b.q.density + 0.2) continue;
      const p = F.at(-5.6 + col * 0.95, -2.2 + row * 1.05);
      b.person(p.x, p.z, { district, scale: 0.78, color: row % 2 ? hex("#5f7fae") : hex("#7b4a5a") });
    }
  }
  // Sandy football field with goalposts.
  const field = F.at(6.2, 0.8, Math.PI / 2);
  b.flat("box", { ...field, sx: 14, sy: 0.06, sz: 8, kind: KIND.pitch, color: PALETTE.sand, extra: [1, 0, 0, 0] });
  for (const end of [-6.4, 6.4]) {
    for (const side of [-1.1, 1.1]) b.add("cylinder", { ...offsetPoint(field.x, field.z, field.rot, end, side), sx: 0.1, sy: 0.95, sz: 0.1, color: PALETTE.walls[6], district });
    b.add("box", { ...offsetPoint(field.x, field.z, field.rot, end, 0), y: 0.9, rot: field.rot, sx: 0.1, sy: 0.1, sz: 2.3, color: PALETTE.walls[6], district });
  }
  for (let i = 0; i < b.count(8); i += 1) {
    const p = offsetPoint(field.x, field.z, field.rot, (b.random() - 0.5) * 10, (b.random() - 0.5) * 5);
    b.person(p.x, p.z, { district, scale: 0.78, color: i % 2 ? hex("#5f7fae") : PALETTE.walls[6] });
  }
  vehicle(b, "schoolBus", { ...F.at(4.6, 10.2), district });
  for (const lz of [-7.8, -5.2, 7.4, 10.2]) {
    const p = F.at(lz < -6 ? 8.3 : 10.7, lz);
    b.tree(p.x, p.z, 0.9, district);
  }
  const { x, z } = districtCentre("academy");
  b.blockers.push([x, z, 13]);
}

// ---------------------------------------------------------------- neighbourhoods

// Plot rows follow the ring roads; `face` says which side the street (and the front) is on.
const ROWS = [
  { r0: 49.4, r1: 53.6, face: 1, frontage: true },
  { r0: 58.4, r1: 63.8, face: -1, frontage: true },
  { r0: 64.4, r1: 69.6, face: 1 },
  { r0: 72.4, r1: 78, face: -1 },
  { r0: 78.6, r1: 84.6, face: 1, far: true },
  { r0: 87.4, r1: 93.2, face: -1, far: true },
];

function mixedUse(b, { x, z, rot, width, depth }) {
  const w = width - 0.5, d = depth * (0.65 + b.random() * 0.19), floors = 1 + Math.floor(b.random() * 3);
  const p = offsetPoint(x, z, rot, 0, depth / 2 - d / 2 - 0.75);
  b.building({ ...p, rot, w, d, h: floors * FLOOR + 0.2, shop: true, tanks: 1 + Math.floor(b.random() * 2), dish: b.random() < 0.3, lit: 0.55 });
  b.awning({ ...p, rot, w, d });
}

function flatsBlock(b, { x, z, rot, width, depth }) {
  const w = width - 0.6, d = depth * 0.78, floors = width > 5.8 ? 4 : 3;
  const p = offsetPoint(x, z, rot, 0, depth / 2 - d / 2 - 0.3);
  b.building({ ...p, rot, w, d, h: floors * FLOOR + 0.25, tanks: 2 + Math.floor(b.random() * 2), dish: b.random() < 0.5, lit: 0.6 });
  b.balconies({ ...p, rot, w, d, floors });
}

function compoundHouse(b, { x, z, rot, width, depth }, duplex) {
  b.compound({ x, z, rot, w: width - 0.3, d: depth - 0.3 });
  const w = Math.min(width - 1.4, duplex ? 4.4 : 4), d = Math.min(depth - 2.3, duplex ? 3.8 : 3.4);
  const flatRoof = duplex && b.random() < 0.3;
  const p = offsetPoint(x, z, rot, (b.random() - 0.5) * (width - 1.4 - w), -depth / 2 + d / 2 + 0.55);
  b.building({ ...p, rot, w, d, h: duplex ? 2 * FLOOR + 0.1 : FLOOR + 0.15, roof: flatRoof ? "flat" : "hip", tanks: 2, lit: 0.6 });
  const yard = depth / 2 - 0.3 - (-depth / 2 + d + 0.55);
  const roll = b.random();
  if (yard > 1.1 && roll < 0.3) {
    vehicle(b, "car", { ...offsetPoint(x, z, rot, (b.random() - 0.5) * (width - 3), depth / 2 - 0.3 - yard / 2), rot });
  } else if (!flatRoof && roll < 0.55) {
    const t = offsetPoint(x, z, rot, (width / 2 - 0.75) * (b.random() < 0.5 ? -1 : 1), depth / 2 - 0.9);
    b.tankStand(t.x, t.z);
  } else if (roll < 0.75) {
    const t = offsetPoint(x, z, rot, (width / 2 - 0.9) * (b.random() < 0.5 ? -1 : 1), depth / 2 - 1);
    b.palm(t.x, t.z, 0.7);
  }
}

function vacantPlot(b, { x, z, rot, width, depth }) {
  const roll = b.random();
  if (roll < 0.45) b.tree(x, z, 0.8 + b.random() * 0.3);
  else if (roll < 0.75) b.flat("box", { x, z, rot, sx: width - 0.6, sy: 0.03, sz: depth - 0.6, kind: KIND.ground, color: PALETTE.laterite });
  else {
    const p = offsetPoint(x, z, rot, 0, depth / 2 - 0.9);
    b.add("box", { ...p, rot, sx: 2.4, sy: 1.05, sz: 1, color: b.pick(PALETTE.containers), kind: KIND.building, extra: [0.8, 1, b.random() * 100, 0] });
    b.shadow(p.x, p.z, 2.4, 1, 1.05, rot);
  }
}

function plot(b, site) {
  if (b.random() > (site.frontage ? 0.48 : 0.12) + 0.88 * b.q.density) return;
  const roll = b.random();
  const { x, z, rot, width, depth } = site;
  if (site.frontage && roll < 0.48) mixedUse(b, site);
  else if (roll < 0.52 && !site.frontage) compoundHouse(b, site, roll >= 0.32);
  else if (roll < 0.66 && !site.frontage) flatsBlock(b, site);
  else if (roll < 0.8) {
    const w = width * (0.62 + b.random() * 0.24), d = depth * 0.62;
    b.building({ ...offsetPoint(x, z, rot, 0, depth / 2 - d / 2 - 0.9), rot, w, d, h: (roll < 0.62 ? 1 : 2) * FLOOR + 0.2, roof: roll < 0.7 ? "hip" : "flat", dish: b.random() < 0.4 });
  } else if (roll < 0.92) {
    const d = depth * 0.55;
    b.building({ ...offsetPoint(x, z, rot, 0, depth / 2 - d / 2 - 0.6), rot, w: width - 0.6, d, h: FLOOR + 0.1, roof: "gable", roofColor: PALETTE.roofs[b.random() < 0.6 ? 0 : 3] });
  } else vacantPlot(b, site);
}

function buildFiller(b) {
  const rows = ROWS.filter((row) => !row.far || b.q.density > 0.7);
  for (const row of rows) {
    const depth = row.r1 - row.r0, r = (row.r0 + row.r1) / 2;
    // Blocks run between consecutive radial roads; each is filled edge to edge with plots.
    const edges = [...AVENUES.map((angle) => [angle, AVENUE_HALF]), ...(r > RING_OUTER ? LOCAL_RADIALS.map((angle) => [angle, 1.1]) : [])]
      .map(([angle, half]) => [((angle % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2), half])
      .sort((a, b) => a[0] - b[0]);
    edges.forEach(([angle, half], index) => {
      const [nextAngle, nextHalf] = edges[(index + 1) % edges.length];
      const start = angle + (half + 0.5) / r;
      const end = (nextAngle > angle ? nextAngle : nextAngle + Math.PI * 2) - (nextHalf + 0.5) / r;
      const length = (end - start) * r;
      if (length < 3.4) return;
      const widths = Array.from({ length: Math.max(1, Math.round(length / 5.6)) }, () => 0.7 + b.random() * 0.6);
      const scale = (length - 0.5 * (widths.length - 1)) / widths.reduce((sum, w) => sum + w, 0);
      let at = start;
      for (const share of widths) {
        const width = share * scale;
        const centre = at + width / 2 / r;
        at += (width + 0.5) / r;
        if (width < 3.2) continue;
        const x = Math.sin(centre) * r, z = Math.cos(centre) * r;
        const reach = Math.hypot(width, depth) / 2;
        if (inWater(x, z, reach + 0.8)) continue;
        // Keep the inner shopfronts clear of square compound corners and gate approaches.
        if (r < RING_OUTER) {
          const a = centre - sectorOf(centre) * Math.PI / 4;
          const setback = Math.abs(Math.sin(a)) * row.r0 - Math.cos(a) * width / 2;
          if (setback < 12.2) {
            if (setback > 9) b.tree(x, z, 0.95);
            continue;
          }
        }
        const avenue = Math.min(...AVENUES.map((av) => angleGap(centre, av))) * r;
        plot(b, { x, z, rot: row.face > 0 ? centre : centre + Math.PI, width, depth, frontage: row.frontage || avenue < width / 2 + 6 });
      }
    });
  }
}

/** Street trees along the avenues and neighbourhood streets, where there is room. */
function buildStreetTrees(b) {
  const spots = [];
  for (const angle of AVENUES) {
    for (let r = RING_INNER + 6; r < HAZE_FAR; r += 7) {
      if (Math.abs(r - RING_OUTER) < 3 || LOCAL_STREETS.some((street) => Math.abs(r - street) < 2)) continue;
      for (const side of [-1, 1]) spots.push([angle + (side * (AVENUE_HALF + 0.9)) / r, r]);
    }
  }
  for (const radius of LOCAL_STREETS) {
    for (let a = 0; a < Math.PI * 2; a += 10 / radius) {
      if (AVENUES.some((av) => angleGap(a, av) * radius < 2.6) || LOCAL_RADIALS.some((av) => angleGap(a, av) * radius < 2)) continue;
      spots.push([a, radius + (b.random() < 0.5 ? -1.9 : 1.9)]);
    }
  }
  let planted = 0;
  const target = b.count(90);
  for (const [angle, r] of spots) {
    if (planted >= target) break;
    const x = Math.sin(angle) * r, z = Math.cos(angle) * r;
    if (b.random() < 0.35 || inWater(x, z, 1.5) || !b.free(x, z, 1)) continue;
    if (r < RING_OUTER) b.palm(x, z, 0.85); else b.tree(x, z, 0.8);
    b.blockers.push([x, z, 1.2]);
    planted += 1;
  }
}

// ---------------------------------------------------------------- traffic

function buildTraffic(b) {
  const type = () => {
    const roll = b.random();
    return roll < 0.7 ? "car" : roll < 0.9 ? "danfo" : "keke";
  };
  // Right-hand traffic: the roundabout runs anticlockwise; the outer ring is two-way.
  const lane = (radius, speed, count) => {
    for (let i = 0; i < count; i += 1) {
      vehicle(b, type(), { y: 0.06, motion: [MOTION.ring, (i / count) * Math.PI * 2 + b.random() * 0.12, radius, speed / radius], phase: 0 });
    }
  };
  lane(RING_INNER - 1.1, 1.4, b.count(8));
  lane(RING_INNER + 1.1, 1.4, b.count(9));
  lane(RING_OUTER - 1, -1.7, b.count(13));
  lane(RING_OUTER + 1, 1.7, b.count(13));
  for (const angle of AVENUES) {
    const s = Math.sin(angle), c = Math.cos(angle);
    const inner = b.count(2);
    for (let i = 0; i < inner; i += 1) {
      vehicle(b, type(), { x: s * (RING_INNER + 2.8), y: 0.06, z: c * (RING_INNER + 2.8), motion: [MOTION.shuttle, angle - Math.PI / 2, RING_OUTER - RING_INNER - 5.6, 1.5], phase: i / inner + 0.1 });
    }
    if (angle === BRIDGE_ANGLE) continue;
    const run = shoreAlong(angle, RING_OUTER + 2, 94) - RING_OUTER - 4;
    if (run < 4) continue;
    vehicle(b, type(), { x: s * (RING_OUTER + 2.6), y: 0.06, z: c * (RING_OUTER + 2.6), motion: [MOTION.shuttle, angle - Math.PI / 2, run, 1.6], phase: b.random() });
  }
  // Ferries on the lagoon.
  [[WATER[0], 0.7], [WATER[1], 2.3]].slice(0, b.count(2)).forEach(([pool, heading], i) => {
    const length = pool.r * 1.1;
    const x = pool.x - Math.cos(heading) * length / 2, z = pool.z + Math.sin(heading) * length / 2;
    const motion = [MOTION.shuttle, heading, length, 0.8];
    const extra = () => [0, 0, b.random() * 100, i * 0.4];
    b.add("box", { x, y: -0.1, z, sx: 2.8, sy: 0.55, sz: 1.1, color: PALETTE.walls[6], motion, extra: extra() });
    b.add("box", { x, y: -0.1, z, sx: 1.4, sy: 0.5, sz: 0.9, offset: [-0.2, 0.55, 0], color: hex("#5f7f9a"), motion, extra: extra() });
  });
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
  buildBridge(b);
  buildFiller(b);
  buildStreetTrees(b);
  buildTraffic(b);
  return b;
}

// ---------------------------------------------------------------- shaders

const EXPOSURE = 1.6;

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
out vec3 vNormal;
out vec3 vWorld;
out vec3 vLocalPos;
out vec3 vUnit;
out vec3 vLocalNormal;
out vec3 vScale;
out vec3 vColor;
out float vKind;
out float vDistrict;
out vec4 vExtra;

vec3 rotateY(vec3 v, float a) {
  float c = cos(a), s = sin(a);
  return vec3(v.x * c + v.z * s, v.y, -v.x * s + v.z * c);
}

// 1: ring lane (y = start angle, z = radius, w = angular speed).
// 2: there-and-back along a road (y = heading, z = length, w = speed), keeping right.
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
    float back = step(0.5, s);
    float e = mix(s * 2.0, 2.0 - s * 2.0, back);
    float d = mix(e, e * e * (3.0 - 2.0 * e), 0.5) * m.z;
    vec2 dir = vec2(cos(m.y), -sin(m.y));
    vec2 right = vec2(sin(m.y), cos(m.y));
    heading = m.y + back * 3.14159265;
    vec2 p = base.xz + dir * d + right * mix(0.9, -0.9, back);
    return vec3(p.x, base.y, p.y);
  }
  return base;
}

void main() {
  float heading;
  vec3 base = applyMotion(iMotion, iPosRot.xyz, iExtra.w, heading);
  vec3 scale = iScaleKind.xyz;
  float shear = iOffset.w;
  vec3 local = aPos * scale + iOffset.xyz;
  local.x += aPos.y * shear;
  vec3 n = aNormal / scale;
  n.y -= n.x * shear / scale.y;
  float yaw = iPosRot.w + heading;
  vec3 world = base + rotateY(local, yaw);
  vWorld = world;
  vNormal = rotateY(normalize(n), yaw);
  vLocalNormal = aNormal;
  vLocalPos = local;
  vUnit = aPos;
  vScale = scale;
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
in vec3 vLocalPos;
in vec3 vUnit;
in vec3 vLocalNormal;
in vec3 vScale;
in vec3 vColor;
in float vKind;
in float vDistrict;
in vec4 vExtra;
uniform vec3 uCamPos;
uniform vec3 uSun;
uniform vec3 uSunColor;
uniform vec3 uSky;
uniform vec3 uBounce;
uniform vec3 uPaper;
uniform float uTime;
uniform float uFocus[8];
uniform float uHover[8];
uniform float uLights[8];
uniform vec3 uFocusPoint;
out vec4 outColor;

const float FLOOR = ${FLOOR.toFixed(2)};
const vec3 WARM = vec3(1.0, 0.43, 0.105);

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
// Antialiased mask for |d| < w.
float line(float d, float w) {
  float aa = fwidth(d) + 1e-4;
  return 1.0 - smoothstep(w - aa, w + aa, d);
}
float sdBox(vec2 p, vec2 b) {
  vec2 d = abs(p) - b;
  return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
}
// The model dissolves into the paper towards its edge.
float haze() {
  float radial = smoothstep(${HAZE_NEAR.toFixed(1)}, ${HAZE_FAR.toFixed(1)}, length(vWorld.xz));
  float far = smoothstep(170.0, 460.0, length(vWorld - uCamPos)) * 0.3;
  return clamp(max(radial, far), 0.0, 1.0);
}
vec3 encode(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

void main() {
  int kind = int(vKind + 0.5);
  float fog = haze();
  if (kind == 10) {
    // Soft shadow of a box or canopy swept along the sun direction (or a still contact shadow).
    vec2 p = vLocalPos.xz;
    vec2 halfSize = vExtra.xy;
    bool contact = vColor.y < 0.0;
    vec2 o = contact ? vec2(0.0) : vExtra.zw;
    float start = max(vColor.y, 0.0);
    bool round = vColor.x < 0.0;
    float blur = vColor.z;
    float tp = clamp(dot(p, o) / max(dot(o, o), 1e-4), start, 1.0);
    float shade = 0.0;
    for (int i = 0; i <= 6; i++) {
      float t = i == 6 ? tp : mix(start, 1.0, float(i) / 5.0);
      vec2 q = p - o * t;
      float dist = round ? (length(q / halfSize) - 1.0) * min(halfSize.x, halfSize.y) : sdBox(q, halfSize);
      float soft = blur * (0.4 + t);
      shade = max(shade, (1.0 - smoothstep(-soft * 0.6, soft, dist)) * mix(1.0, 0.55, t));
    }
    outColor = vec4(vec3(1.0 - abs(vColor.x) * shade * (1.0 - fog)), 1.0);
    return;
  }

  vec3 n = normalize(vNormal);
  vec3 view = normalize(uCamPos - vWorld);
  vec3 lp = vLocalPos;
  vec3 ln = vLocalNormal;
  bool side = abs(ln.y) < 0.5;
  bool top = ln.y > 0.5;
  vec3 base = vColor;
  vec3 emissive = vec3(0.0);
  float glass = 0.0;
  float seed = vExtra.z;
  int d = vDistrict > -0.5 ? int(vDistrict + 0.5) : -1;
  float lights = d >= 0 ? uLights[d] : 0.0;
  int flags = int(vExtra.y + 0.5);

  if (kind == 1 && side) {
    // Plaster facade: window bays per storey, a painted plinth and a shop front on the ground floor.
    float across = abs(ln.x) > 0.5 ? lp.z : lp.x;
    float width = abs(ln.x) > 0.5 ? vScale.z : vScale.x;
    float bays = max(1.0, floor(width / (1.18 + 0.38 * fract(seed))));
    float u = (across / width + 0.5) * bays;
    float storey = lp.y / FLOOR;
    float level = floor(storey), fv = fract(storey);
    float floors = floor(vScale.y / FLOOR + 0.01);
    float win = line(abs(fract(u) - 0.5), 0.18 + 0.1 * fract(seed * 3.7)) * line(abs(fv - 0.56), 0.2) * step(level, floors - 1.0);
    bool shop = (flags & 1) != 0 && ln.z > 0.5 && level < 0.5;
    if (shop) win = line(abs(fract(u) - 0.5), 0.4) * line(abs(fv - 0.4), 0.34);
    float lit = step(1.0 - vExtra.x, hash(vec2(floor(u), level) + seed + floor(ln.x * 2.0 + ln.z * 5.0) * 7.0));
    base *= 0.95 + 0.07 * noise(vec2(across * 2.5 + seed, lp.y * 0.7));
    base *= 1.0 - 0.14 * step(lp.y, 0.22);
    base = mix(base, shop ? vec3(0.12, 0.11, 0.1) : vec3(0.07, 0.085, 0.1), win * 0.92);
    glass = win;
    emissive += win * lit * WARM * lights * 1.25;
  }
  if (kind == 1 && top && (flags & 2) != 0) {
    // Flat concrete roof inside a parapet.
    float edge = min(vScale.x * 0.5 - abs(lp.x), vScale.z * 0.5 - abs(lp.z));
    vec3 slab = vec3(0.5, 0.47, 0.43) * (0.92 + 0.12 * noise(vWorld.xz * 1.3));
    base = mix(slab * (1.0 - 0.2 * line(edge - 0.16, 0.18)), base * 1.04, line(edge, 0.16));
  }
  if (kind == 6 && side) {
    // Office curtain wall: concrete spandrels and mullions with tinted glass.
    float across = abs(ln.x) > 0.5 ? lp.z : lp.x;
    float storey = lp.y / 1.1;
    float level = floor(storey), fv = fract(storey);
    float frame = max(line(abs(fv - 0.1), 0.13), line(abs(fract(across + 0.5) - 0.5), 0.05));
    float pane = (1.0 - frame) * step(0.55, lp.y) * step(lp.y, vScale.y - 0.3);
    vec3 tint = mix(vec3(0.15, 0.2, 0.24), vec3(0.19, 0.24, 0.23), hash(vec2(seed, 2.0)));
    tint *= 0.85 + 0.4 * smoothstep(0.0, vScale.y, lp.y);
    float lit = step(1.0 - vExtra.x, hash(vec2(floor(across), level) + seed + floor(ln.x * 2.0 + ln.z * 5.0) * 7.0));
    base = mix(base, tint, pane);
    glass = pane;
    emissive += pane * lit * WARM * lights * 1.3;
  }
  if (kind == 6 && top) base = vec3(0.48, 0.46, 0.42) * (0.94 + 0.1 * noise(vWorld.xz));
  if (kind == 5) {
    // Long-span aluminium roofing: corrugations run down the slope; fade them out when too fine.
    float along = abs(ln.z) > abs(ln.x) ? lp.x : lp.z;
    float fine = 1.0 - smoothstep(0.06, 0.16, fwidth(along));
    base *= 1.0 + fine * 0.07 * sin(along * 19.6);
    base *= 0.9 + 0.14 * hash(vec2(seed, 1.0)) + 0.06 * noise(vWorld.xz * 0.9);
  }
  if (kind == 2) {
    float ripple = noise(vWorld.xz * 0.09 + vec2(uTime * 0.012, uTime * 0.008)) * 0.6 + noise(vWorld.xz * 0.31 - vec2(uTime * 0.02, 0.0)) * 0.4;
    base *= 0.93 + 0.12 * ripple;
    emissive += uSunColor * pow(max(normalize(view + uSun).y, 0.0), 120.0) * 0.3;
  }
  if (kind == 3 && top) {
    base *= 0.94 + 0.08 * noise(vWorld.xz * 2.1);
    if (vExtra.x > 0.5) {
      float edgeLine = line(abs(abs(lp.z) - (vScale.z * 0.5 - 0.3)), 0.055);
      float dash = line(abs(lp.z), 0.055) * step(0.5, fract(lp.x / 2.6));
      base = mix(base, vec3(0.7, 0.68, 0.63), max(edgeLine * 0.55, dash * 0.65));
    }
  }
  if (kind == 13 && top) {
    float stripe = line(abs(fract(lp.x / 0.6) - 0.5), 0.15) * step(abs(lp.z), vScale.z * 0.5 - 0.05);
    base = mix(base, vec3(0.72, 0.7, 0.66), stripe * 0.8);
  }
  if (kind == 4 && top) {
    vec2 q = abs(lp.xz);
    vec2 h = vScale.xz * 0.5 - 0.45;
    float lines = line(abs(q.x - h.x), 0.05) * step(q.y, h.y + 0.05);
    lines = max(lines, line(abs(q.y - h.y), 0.05) * step(q.x, h.x + 0.05));
    lines = max(lines, line(abs(lp.x), 0.04) * step(q.y, h.y));
    lines = max(lines, line(abs(length(lp.xz) - h.y * 0.3), 0.04));
    float box = h.x - 1.5;
    lines = max(lines, line(abs(q.x - box), 0.04) * step(q.y, h.y * 0.5));
    lines = max(lines, line(abs(q.y - h.y * 0.5), 0.04) * step(box, q.x) * step(q.x, h.x));
    bool sand = vExtra.x > 0.5;
    base *= sand ? 0.9 + 0.16 * noise(vWorld.xz * 0.9) : 0.94 + 0.08 * step(0.5, fract(lp.x / 2.0));
    base = mix(base, vec3(0.86, 0.85, 0.8), lines * (sand ? 0.4 : 0.8));
  }
  if (kind == 8) {
    // Open ground drifts between dusty earth, dry grass and laterite.
    float patchy = noise(vWorld.xz * 0.06 + 3.0);
    if (vExtra.x < 0.5) base = mix(base, base * vec3(0.93, 0.98, 0.86), smoothstep(0.55, 0.85, patchy) * 0.8);
    if (vExtra.x < 0.5) base = mix(base, base * vec3(1.02, 0.94, 0.88), smoothstep(0.6, 0.9, noise(vWorld.xz * 0.045 - 7.0)) * 0.7);
    base *= 0.95 + 0.07 * noise(vWorld.xz * 0.05) + 0.04 * noise(vWorld.xz * 1.6);
    if (vExtra.x > 0.5 && top) {
      vec2 g = abs(fract(lp.xz / 1.1) - 0.5);
      base *= 1.0 - 0.07 * max(line(0.5 - g.x, 0.03), line(0.5 - g.y, 0.03));
    }
  }
  if (kind == 9) {
    if (dot(n, view) < 0.0) n = -n;
    base *= 0.82 + 0.3 * noise(vWorld.xz * 1.4 + vWorld.y * 0.7);
  }
  if (kind == 11 && vUnit.y > 0.79) base = mix(vec3(0.1, 0.045, 0.022), vec3(0.19, 0.085, 0.045), hash(vec2(seed, 3.0)));
  if (kind == 12 && side) base = mix(vec3(0.03), vec3(0.8, 0.78, 0.74), step(0.5, fract(atan(vUnit.z, vUnit.x) / 6.2831853 * 180.0)));
  if (kind == 14 && side) {
    // Vehicle body: window band, and the black side stripe of a danfo.
    float f = vUnit.y;
    float band = step(vExtra.x, f) * step(f, 0.9);
    base = mix(base, vec3(0.012), vExtra.y > 0.5 ? line(abs(f - 0.33), 0.06) : 0.0);
    base = mix(base, vec3(0.05, 0.06, 0.07), band);
    glass = band;
  }
  if (kind == 7) emissive += WARM * lights * vExtra.y * 1.6;

  float diffuse = max(dot(n, uSun), 0.0);
  vec3 ambient = mix(uBounce, uSky, n.y * 0.5 + 0.5);
  float ao = side && kind != 3 ? mix(0.8, 1.0, smoothstep(0.0, 1.3, vWorld.y)) : 1.0;
  vec3 color = base * (ambient + uSunColor * diffuse) * ao;
  color += glass * uSky * (0.05 + pow(1.0 - max(dot(n, view), 0.0), 4.0) * 0.25);
  color += emissive;
  color = 1.0 - exp(-color * ${EXPOSURE.toFixed(2)});

  // Focus keeps the chosen district (and its surroundings) in full colour and gently recedes the rest.
  float own = d >= 0 ? uFocus[d] : 0.0;
  float hover = d >= 0 ? uHover[d] : 0.0;
  float dist = distance(vWorld.xz, uFocusPoint.xy);
  float near = 1.0 - smoothstep(11.0, 19.0, dist);
  float recede = uFocusPoint.z * (1.0 - max(own, near));
  color = mix(color, vec3(dot(color, vec3(0.2126, 0.7152, 0.0722))), recede * 0.44) * (1.0 - recede * 0.16);
  color *= 1.0 + 0.05 * uFocusPoint.z * max(own, near) + 0.05 * hover;
  color = mix(color, uPaper, recede * 0.075);
  if (kind == 8 || kind == 3) color = mix(color, color * vec3(1.06, 1.03, 0.97) + vec3(0.02, 0.012, 0.0), (1.0 - smoothstep(4.0, 22.0, dist)) * uFocusPoint.z);

  color = mix(clamp(color, 0.0, 1.0), uPaper, fog);
  outColor = vec4(encode(color), 1.0);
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

/** Window lights for the completion moment: on over ~0.4 s, hold, fade out by 2.5 s. */
function lightLevel(seconds, reduced) {
  if (reduced) return seconds < 1.4 ? 1 : 0;
  const smooth = (t) => { const c = Math.min(1, Math.max(0, t)); return c * c * (3 - 2 * c); };
  return Math.min(smooth(seconds / 0.4), 1 - smooth((seconds - 0.9) / 1.6));
}

const CLEAR = [1, 3, 5].map((i) => parseInt(PAPER.slice(i, i + 2), 16) / 255);

export const QUALITY = {
  high: { name: "high", density: 1, dpr: 2, antialias: true, fps: 60 },
  medium: { name: "medium", density: 0.72, dpr: 1.5, antialias: true, fps: 60 },
  low: { name: "low", density: 0.45, dpr: 1, antialias: false, fps: 30 },
};

/**
 * Create the city renderer.
 * @returns {{project:Function, pick:Function, request:Function, renderNow:Function, stats:Function, destroy:Function}}
 */
export function createCity(canvas, { store, quality = QUALITY.high, reducedMotion = () => false, onFrame = () => {}, onPerformance = () => {}, onLost = () => {} }) {
  const gl = canvas.getContext("webgl2", { antialias: quality.antialias, alpha: false, depth: true, stencil: false, powerPreference: quality.name === "low" ? "low-power" : "high-performance", preserveDrawingBuffer: false });
  if (!gl) throw new Error("WebGL2 unavailable");

  const world = buildWorld(quality);
  const focusLevel = new Float32Array(8);
  const hoverLevel = new Float32Array(8);
  const lights = new Float32Array(8);
  const lightStart = new Float64Array(8).fill(-1);
  const focusPoint = [0, 0, 0];
  let resources;
  let disposed = false;
  let running = false;
  let visible = true;
  let frame = 0;
  let last = performance.now();
  let time = 8;
  let lastPulse = null;
  let dragYaw = 0;
  let dragVelocity = 0;
  let width = 1, height = 1, aspect = 1, dpr = 1;
  let scaleDpr = 1;
  const perf = { frames: 0, total: 0, started: 0, reported: false, slow: 0 };
  let current = viewFor(null, 1.6);
  let matrix = new Float32Array(16);
  let eye = [0, 0, 0];

  function createResources() {
    const mesh = program(gl, MESH_VS, MESH_FS);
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
    return { mesh, meshBuffers, batches };
  }

  function releaseResources() {
    if (!resources || gl.isContextLost()) { resources = undefined; return; }
    for (const batch of resources.batches) { gl.deleteVertexArray(batch.vao); gl.deleteBuffer(batch.instance); }
    for (const mesh of Object.values(resources.meshBuffers)) gl.deleteBuffer(mesh.buffer);
    gl.deleteProgram(resources.mesh.p);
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

  /** Ease focus, hover and the completion lights; returns true while anything is still changing. */
  function updateTargets(dt, now) {
    const state = store.get();
    const reduced = reducedMotion();
    const k = reduced ? 1 : 1 - Math.exp(-dt * 5);
    let changing = false;
    const ease = (value, target) => {
      const next = value + (target - value) * k;
      if (Math.abs(target - next) > 0.004) changing = true;
      return Math.abs(target - next) > 0.004 ? next : target;
    };
    DISTRICTS.forEach((district, index) => {
      focusLevel[index] = ease(focusLevel[index], state.focus === district.id ? 1 : 0);
      hoverLevel[index] = ease(hoverLevel[index], state.hover === district.id && state.focus !== district.id ? 1 : 0);
    });
    if (state.focus && DISTRICTS.some((district) => district.id === state.focus)) {
      const centre = districtCentre(state.focus);
      const snap = focusPoint[2] < 0.05 ? 1 : k;
      focusPoint[0] += (centre.x - focusPoint[0]) * snap;
      focusPoint[1] += (centre.z - focusPoint[1]) * snap;
      focusPoint[2] = ease(focusPoint[2], 1);
    } else {
      focusPoint[2] = ease(focusPoint[2], 0);
    }
    if (state.pulse && state.pulse !== lastPulse) {
      lastPulse = state.pulse;
      const index = DISTRICTS.findIndex((district) => district.id === state.pulse.district);
      if (index >= 0) lightStart[index] = state.pulse.at ?? now;
    }
    for (let i = 0; i < 8; i += 1) {
      if (lightStart[i] < 0) { lights[i] = 0; continue; }
      const seconds = (now - lightStart[i]) / 1000;
      lights[i] = lightLevel(seconds, reduced);
      if (seconds > (reduced ? 1.4 : 2.5)) lightStart[i] = -1;
      else changing = true;
    }
    return changing;
  }

  function updateCamera(dt) {
    const target = targetView();
    const state = store.get();
    const motion = !reducedMotion();
    if (!motion) {
      dragVelocity = 0;
    } else if (!dragging) {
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
    };
    const result = viewProjection({ ...current, yaw: current.yaw + dragYaw }, aspect);
    matrix = result.matrix;
    eye = result.eye;
    return Math.abs(target.distance - current.distance) < 0.05 && Math.abs(lerpAngle(current.yaw, target.yaw, 1) - current.yaw) < 0.001 && Math.abs(dragVelocity) < 0.0001;
  }

  function draw() {
    if (!resources) return;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(CLEAR[0], CLEAR[1], CLEAR[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    const { u, p } = resources.mesh;
    gl.useProgram(p);
    gl.uniformMatrix4fv(u.uViewProj, false, matrix);
    gl.uniform1f(u.uTime, time);
    gl.uniform3fv(u.uCamPos, eye);
    gl.uniform3fv(u.uSun, SUN);
    gl.uniform3fv(u.uSunColor, [0.92, 0.74, 0.52]);
    gl.uniform3fv(u.uSky, [0.55, 0.59, 0.66]);
    gl.uniform3fv(u.uBounce, [0.42, 0.37, 0.31]);
    gl.uniform3fv(u.uPaper, PALETTE.paper);
    gl.uniform1fv(u.uFocus, focusLevel);
    gl.uniform1fv(u.uHover, hoverLevel);
    gl.uniform1fv(u.uLights, lights);
    gl.uniform3fv(u.uFocusPoint, focusPoint);

    // Ground-level surfaces, then shadows multiplied onto them, then everything standing.
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    for (const batch of resources.batches) if (batch.pass === "flat") drawBatch(batch);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.DST_COLOR, gl.ZERO);
    // Only the upper face casts a shadow. Blending the underside doubles the shade.
    gl.enable(gl.CULL_FACE);
    gl.depthMask(false);
    for (const batch of resources.batches) if (batch.pass === "shadow") drawBatch(batch);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    for (const batch of resources.batches) if (batch.pass === "solid") drawBatch(batch);
    gl.bindVertexArray(null);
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
    const changing = updateTargets(raw, now);
    const settled = updateCamera(raw);
    draw();
    onFrame();
    measure(raw);
    if (motion || !settled || changing) frame = requestAnimationFrame(loop);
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
      for (const point of [[centre.x, 0, centre.z], markerPoint(district.id)]) {
        const q = projectPoint(point);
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
    renderNow() { updateTargets(0, performance.now()); updateCamera(1); draw(); onFrame(); },
    stats: () => ({ instances: [...world.batches.values()].reduce((sum, batch) => sum + batch.data.length / FLOATS, 0), draws: world.batches.size, quality: quality.name, dpr }),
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
