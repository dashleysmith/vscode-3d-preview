import * as THREE from 'three';

// Feature extraction for blueprint-style measurements.
//
// Works on a welded, analysis-only copy of the triangle soup (STL carries no
// connectivity), in the file's own coordinate system. Produces:
//   lines   - sharp edges parallel to a coordinate axis; bevel is the width of the
//             narrowest slanted flat face beside it (a chamfer or bevel strip), or Infinity;
//             walls[m]: a face square to axis m meets here (the edge marks a real position
//             along m, not the step of a chamfer); normals: of the faces that meet here
//   planes  - flat faces square to an axis: {axis, at, min, max, pts (outline vertices)}
//   circles - closed loops of sharp edges that fit a circle in an axis plane (holes, bosses)
//   arcs    - open chains of sharp edges that fit a circular arc (rounded corners)
// "Sharp" means the two adjacent faces meet at more than SHARP_ANGLE_DEG, which is above
// the facet angle of any reasonably tessellated cylinder ($fn >= 16), so cylinder walls
// do not turn into edges.

const SHARP_ANGLE_DEG = 30;
const AXIS_DOT = 0.9999; // |cos| for "parallel to an axis"
const MIN_CIRCLE_POINTS = 8;
const MIN_ARC_POINTS = 4; // 3 segments
const MAX_ARC_STEP_DEG = 46; // larger steps are polygon corners, not a tessellated arc
const MIN_ARC_SPAN_DEG = 20;
const COPLANAR_DOT = 0.99999; // neighbouring triangles in one flat face

export const AXES = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)];

export function otherAxes(k) {
  return [(k + 1) % 3, (k + 2) % 3].sort();
}

const FRAME_MIN_AREA = 0.02; // a tilted plane must cover this share of the surface
const FRAME_MAX = 3; // auxiliary frames at most
const FRAME_MERGE_COS = Math.cos((2 * Math.PI) / 180);

// Auxiliary frames for tilted geometry. Groups triangles by plane orientation; each
// tilted (not axis-aligned) orientation with enough area becomes a rotated coordinate
// frame whose z axis is that plane's normal and whose x axis is the coordinate axis most
// perpendicular to it (exactly that axis when the plane is tilted about it). Planes
// whose normal matches an axis of an existing frame (e.g. the seat and back of a part
// leaned as a whole) share that frame.
// Returns rotation matrices (rows = frame axes) mapping model coordinates to frame
// coordinates.
export function findFrames(geometry) {
  const pos = geometry.getAttribute('position');
  const index = geometry.index;
  const triCount = index ? index.count / 3 : pos.count / 3;
  const corner = (t, c) => (index ? index.getX(3 * t + c) : 3 * t + c);
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const groups = new Map();
  let total = 0;
  for (let t = 0; t < triCount; t++) {
    a.fromBufferAttribute(pos, corner(t, 0));
    b.fromBufferAttribute(pos, corner(t, 1));
    c.fromBufferAttribute(pos, corner(t, 2));
    const n = b.sub(a).cross(c.sub(a));
    const area = n.length() / 2;
    if (area === 0) continue;
    total += area;
    n.normalize();
    // one orientation per plane, whichever way the face points
    const big = [n.x, n.y, n.z].reduce((m, v) => (Math.abs(v) > Math.abs(m) ? v : m));
    if (big < 0) n.negate();
    if (Math.abs(big) > 0.9998) continue; // axis-aligned: the primary frame covers it
    const key = `${Math.round(n.x * 200)},${Math.round(n.y * 200)},${Math.round(n.z * 200)}`;
    const g = groups.get(key) || { area: 0, n: new THREE.Vector3() };
    g.area += area;
    g.n.addScaledVector(n, area);
    groups.set(key, g);
  }

  const frames = [];
  const sorted = [...groups.values()].sort((x, y) => y.area - x.area);
  for (const g of sorted) {
    if (g.area < FRAME_MIN_AREA * total || frames.length >= FRAME_MAX) break;
    const n = g.n.clone().normalize();
    if (frames.some((f) => f.axes.some((ax) => Math.abs(ax.dot(n)) > FRAME_MERGE_COS))) {
      continue;
    }
    const axis = AXES.reduce((m, v) => (Math.abs(v.dot(n)) < Math.abs(m.dot(n)) ? v : m));
    const x = axis.clone().addScaledVector(n, -axis.dot(n)).normalize();
    const y = n.clone().cross(x).normalize();
    frames.push({ axes: [x, y, n] });
  }
  return frames.map(({ axes: [x, y, z] }) =>
    new THREE.Matrix3().set(x.x, x.y, x.z, y.x, y.y, y.z, z.x, z.y, z.z)
  );
}

const SLOPE_MIN_AREA = 0.0002; // a slanted plane must cover this share of the surface
const SLOPE_SHARP_COS = Math.cos((20 * Math.PI) / 180); // a sharp edge turns more than this
const SLOPE_SHARP_SHARE = 0.5; // of a face's outline, for it to count as a flat face

// Flat slanted faces: triangles grouped by plane (orientation and offset), for faces
// that are not square to X/Y/Z. Returns [{n: [x,y,z], area, pts: [[x,y,z], ...]}],
// largest first. Small faces (chamfers) are kept for when the view zooms in on them;
// facets of curved surfaces are left out: their outline is mostly soft edges, while a
// real flat face is bounded mostly by sharp ones.
export function findSlopes(geometry) {
  const pos = geometry.getAttribute('position');
  const index = geometry.index;
  const triCount = index ? index.count / 3 : pos.count / 3;
  const corner = (t, c) => (index ? index.getX(3 * t + c) : 3 * t + c);
  geometry.computeBoundingBox();
  const size = geometry.boundingBox.getSize(new THREE.Vector3());
  const ext = Math.max(size.x, size.y, size.z) || 1;
  const q = ext * 1e-6;
  const vkey = (v) => `${Math.round(v.x / q)},${Math.round(v.y / q)},${Math.round(v.z / q)}`;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const groups = new Map();
  const triGroup = [];
  const triNormal = [];
  const edges = new Map(); // "va|vb" (sorted) -> [triangle, ...]
  let total = 0;
  for (let t = 0; t < triCount; t++) {
    a.fromBufferAttribute(pos, corner(t, 0));
    b.fromBufferAttribute(pos, corner(t, 1));
    c.fromBufferAttribute(pos, corner(t, 2));
    const n = b.clone().sub(a).cross(c.clone().sub(a));
    const area = n.length() / 2;
    triNormal[t] = null;
    if (area === 0) continue;
    total += area;
    n.normalize();
    triNormal[t] = n;
    const ks = [vkey(a), vkey(b), vkey(c)];
    const vs = [a.toArray(), b.toArray(), c.toArray()];
    for (let e = 0; e < 3; e++) {
      const [k0, k1] = [ks[e], ks[(e + 1) % 3]];
      const ek = k0 < k1 ? `${k0}|${k1}` : `${k1}|${k0}`;
      let list = edges.get(ek);
      if (!list) {
        list = { tris: [], p: vs[e], q: vs[(e + 1) % 3] };
        edges.set(ek, list);
      }
      list.tris.push(t);
    }
    if (Math.max(Math.abs(n.x), Math.abs(n.y), Math.abs(n.z)) > 0.9998) continue;
    const off = n.dot(a);
    const key = `${Math.round(n.x * 300)},${Math.round(n.y * 300)},${Math.round(n.z * 300)},${Math.round(off / (ext * 0.002))}`;
    let g = groups.get(key);
    if (!g) {
      g = { n: n.toArray(), area: 0, pts: [], outline: 0, sharp: 0 };
      groups.set(key, g);
    }
    triGroup[t] = g;
    g.area += area;
    g.pts.push(vs[0], vs[1], vs[2]);
  }
  // outline of each group: edges whose other triangle is in another group
  for (const { tris, p, q: p2 } of edges.values()) {
    if (tris.length !== 2) continue;
    const [t0, t1] = tris;
    const g0 = triGroup[t0];
    const g1 = triGroup[t1];
    if (g0 === g1) continue;
    const len = Math.hypot(p[0] - p2[0], p[1] - p2[1], p[2] - p2[2]);
    const sharp = triNormal[t0] && triNormal[t1] && triNormal[t0].dot(triNormal[t1]) < SLOPE_SHARP_COS;
    for (const g of [g0, g1]) {
      if (!g) continue;
      g.outline += len;
      if (sharp) g.sharp += len;
    }
  }
  return [...groups.values()]
    .filter((g) => g.area >= SLOPE_MIN_AREA * total && g.sharp >= SLOPE_SHARP_SHARE * g.outline)
    .sort((x, y) => y.area - x.area);
}
// Copy of the geometry with positions rotated by m (same triangles / index).
export function transformGeometry(geometry, m) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', geometry.getAttribute('position').clone().applyMatrix3(m));
  if (geometry.index) g.setIndex(geometry.index.clone());
  return g;
}

export function extractFeatures(geometry) {
  const pos = geometry.getAttribute('position');
  const index = geometry.index;
  geometry.computeBoundingBox();
  const bbox = geometry.boundingBox.clone();
  const size = bbox.getSize(new THREE.Vector3());
  const ext = Math.max(size.x, size.y, size.z) || 1;

  // --- weld vertices --------------------------------------------------------
  const q = ext * 1e-6;
  const keyToId = new Map();
  const vx = [];
  const remap = new Int32Array(pos.count);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const key = `${Math.round(x / q)},${Math.round(y / q)},${Math.round(z / q)}`;
    let id = keyToId.get(key);
    if (id === undefined) {
      id = vx.length / 3;
      keyToId.set(key, id);
      vx.push(x, y, z);
    }
    remap[i] = id;
  }
  const nv = vx.length / 3;
  const P = (id) => [vx[3 * id], vx[3 * id + 1], vx[3 * id + 2]];

  // --- triangles, normals, edge adjacency ------------------------------------
  const triCount = index ? index.count / 3 : pos.count / 3;
  const corner = (t, c) => remap[index ? index.getX(3 * t + c) : 3 * t + c];
  const normals = [];
  const triIds = []; // per normal index: its three welded vertex ids
  const edges = new Map(); // a*nv+b (a<b) -> [triangle normal indices]
  const minArea2 = (ext * 1e-9) ** 2;
  for (let t = 0; t < triCount; t++) {
    const a = corner(t, 0);
    const b = corner(t, 1);
    const c = corner(t, 2);
    if (a === b || b === c || a === c) {
      continue;
    }
    const pa = P(a);
    const pb = P(b);
    const pc = P(c);
    const u = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]];
    const v = [pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const len2 = n[0] * n[0] + n[1] * n[1] + n[2] * n[2];
    if (len2 < minArea2) {
      continue;
    }
    const len = Math.sqrt(len2);
    const ni = normals.length;
    normals.push([n[0] / len, n[1] / len, n[2] / len]);
    triIds.push([a, b, c]);
    for (const [e0, e1] of [
      [a, b],
      [b, c],
      [c, a],
    ]) {
      const key = e0 < e1 ? e0 * nv + e1 : e1 * nv + e0;
      const list = edges.get(key);
      if (list) {
        list.push(ni);
      } else {
        edges.set(key, [ni]);
      }
    }
  }

  // --- flat faces: triangles joined across edges where they are coplanar ----------
  const parent = normals.map((_, n) => n);
  const root = (n) => {
    while (parent[n] !== n) n = parent[n] = parent[parent[n]];
    return n;
  };
  const dot3 = (p, q) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
  for (const tris of edges.values()) {
    if (tris.length === 2 && dot3(normals[tris[0]], normals[tris[1]]) > COPLANAR_DOT) {
      parent[root(tris[0])] = root(tris[1]);
    }
  }
  const faceVerts = new Map(); // face root -> vertex ids
  normals.forEach((_, n) => {
    const r = root(n);
    if (!faceVerts.has(r)) faceVerts.set(r, new Set());
    for (const id of triIds[n]) faceVerts.get(r).add(id);
  });
  // Flat faces square to an axis (walls), with their bounds: seen edge-on they mark a
  // position even when their outline is curved (a rib, a rounded plate).
  const triArea = (n) => {
    const [a, b, c] = triIds[n].map(P);
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    return Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2;
  };
  const wallMap = new Map();
  normals.forEach((nn, n) => {
    const m = [0, 1, 2].find((c) => Math.abs(nn[c]) > AXIS_DOT);
    if (m === undefined) return;
    const r = root(n);
    let f = wallMap.get(r);
    if (!f) wallMap.set(r, (f = { axis: m, at: P(triIds[n][0])[m], area: 0, ids: faceVerts.get(r) }));
    f.area += triArea(n);
  });
  const planes = [];
  for (const f of wallMap.values()) {
    if (f.area < ext * ext * 1e-4) continue;
    const pts = [...f.ids].map(P);
    const min = [0, 1, 2].map((c) => Math.min(...pts.map((p) => p[c])));
    const max = [0, 1, 2].map((c) => Math.max(...pts.map((p) => p[c])));
    planes.push({ axis: f.axis, at: f.at, min, max, pts });
  }

  // Width of a slanted face across an edge along axis k (Infinity for faces square to
  // the axes: a thin wall rim is a main feature, a chamfer strip is not).
  const widthCache = new Map();
  const slantWidth = (n, k) => {
    const nn = normals[n];
    if (Math.max(Math.abs(nn[0]), Math.abs(nn[1]), Math.abs(nn[2])) > AXIS_DOT) return Infinity;
    const r = root(n);
    const key = r * 3 + k;
    if (widthCache.has(key)) return widthCache.get(key);
    const e = [0, 0, 0];
    e[k] = 1;
    const d = [nn[1] * e[2] - nn[2] * e[1], nn[2] * e[0] - nn[0] * e[2], nn[0] * e[1] - nn[1] * e[0]];
    let lo = Infinity;
    let hi = -Infinity;
    for (const id of faceVerts.get(r)) {
      const v = dot3(P(id), d);
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
    const wd = (hi - lo) / (Math.hypot(d[0], d[1], d[2]) || 1);
    widthCache.set(key, wd);
    return wd;
  };

  // --- sharp edges -------------------------------------------------------------
  const cosSharp = Math.cos((SHARP_ANGLE_DEG * Math.PI) / 180);
  const lines = [];
  const adj = new Map(); // curve graph: vertex -> neighbour vertices
  const link = (a, b) => {
    if (!adj.has(a)) adj.set(a, []);
    adj.get(a).push(b);
  };
  for (const [key, tris] of edges) {
    let sharp = tris.length !== 2;
    if (!sharp) {
      const n1 = normals[tris[0]];
      const n2 = normals[tris[1]];
      sharp = n1[0] * n2[0] + n1[1] * n2[1] + n1[2] * n2[2] < cosSharp;
    }
    if (!sharp) {
      continue;
    }
    const a = Math.floor(key / nv);
    const b = key - a * nv;
    const pa = P(a);
    const pb = P(b);
    const d = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]];
    const len = Math.hypot(d[0], d[1], d[2]);
    let axis = -1;
    for (let k = 0; k < 3; k++) {
      if (Math.abs(d[k]) / len > AXIS_DOT) axis = k;
    }
    if (axis >= 0) {
      lines.push({
        axis,
        a: pa,
        b: pb,
        bevel: Math.min(...tris.map((n) => slantWidth(n, axis))),
        walls: [0, 1, 2].map((m) => tris.some((n) => Math.abs(normals[n][m]) > AXIS_DOT)),
        normals: tris.map((n) => normals[n]),
      });
    } else {
      link(a, b);
      link(b, a);
    }
  }

  // --- chains in the curve graph -> circles and arcs ------------------------------
  const used = new Set();
  const ek = (a, b) => (a < b ? a * nv + b : b * nv + a);
  const walk = (start, next) => {
    const ids = [start, next];
    used.add(ek(start, next));
    let cur = next;
    while (adj.get(cur).length === 2) {
      const n = adj.get(cur).find((x) => !used.has(ek(cur, x)));
      if (n === undefined) break;
      used.add(ek(cur, n));
      ids.push(n);
      cur = n;
    }
    return ids;
  };
  const chains = [];
  for (const [v, ns] of adj) {
    if (ns.length !== 2) {
      for (const n of ns) {
        if (!used.has(ek(v, n))) chains.push({ ids: walk(v, n), closed: false });
      }
    }
  }
  for (const [v, ns] of adj) {
    for (const n of ns) {
      if (!used.has(ek(v, n))) {
        const ids = walk(v, n);
        const closed = ids.length > 2 && ids[ids.length - 1] === v;
        if (closed) ids.pop();
        chains.push({ ids, closed });
      }
    }
  }

  const circles = [];
  const arcs = [];
  const planeTol = ext * 1e-5;
  for (const chain of chains) {
    const pts = chain.ids.map(P);
    if (pts.length < (chain.closed ? MIN_CIRCLE_POINTS : MIN_ARC_POINTS)) {
      continue;
    }
    const fit = fitCircle(pts, planeTol);
    if (!fit) {
      continue;
    }
    // Angular steps around the centre must be small and monotonic.
    const [i, j] = otherAxes(fit.axis);
    const angles = pts.map((p) => Math.atan2(p[j] - fit.center[j], p[i] - fit.center[i]));
    let span = 0;
    let sign = 0;
    let ok = true;
    const steps = chain.closed ? pts.length : pts.length - 1;
    for (let s = 0; s < steps; s++) {
      let da = angles[(s + 1) % pts.length] - angles[s];
      da = Math.atan2(Math.sin(da), Math.cos(da));
      if (sign === 0) sign = Math.sign(da);
      if (Math.sign(da) !== sign || (Math.abs(da) * 180) / Math.PI > MAX_ARC_STEP_DEG) {
        ok = false;
        break;
      }
      span += Math.abs(da);
    }
    const spanDeg = (span * 180) / Math.PI;
    if (!ok) {
      continue;
    }
    if (chain.closed) {
      if (Math.abs(spanDeg - 360) < 1) circles.push({ ...fit, pts });
    } else if (spanDeg >= MIN_ARC_SPAN_DEG && spanDeg < 359) {
      arcs.push({ ...fit, pts, mid: pts[Math.floor(pts.length / 2)] });
    }
  }

  return { bbox, size, ext, lines, circles, arcs, planes };
}

// Least-squares circle (Kasa fit) through points that share one axis coordinate.
function fitCircle(pts, planeTol) {
  let axis = -1;
  for (let k = 0; k < 3; k++) {
    const c0 = pts[0][k];
    if (pts.every((p) => Math.abs(p[k] - c0) <= planeTol)) {
      axis = k;
      break;
    }
  }
  if (axis < 0) {
    return null;
  }
  const [i, j] = otherAxes(axis);
  const n = pts.length;
  let mx = 0;
  let my = 0;
  for (const p of pts) {
    mx += p[i];
    my += p[j];
  }
  mx /= n;
  my /= n;
  let sxx = 0, sxy = 0, syy = 0, sxz = 0, syz = 0, sz = 0, sx = 0, sy = 0;
  for (const p of pts) {
    const x = p[i] - mx;
    const y = p[j] - my;
    const z = x * x + y * y;
    sxx += x * x;
    sxy += x * y;
    syy += y * y;
    sx += x;
    sy += y;
    sxz += x * z;
    syz += y * z;
    sz += z;
  }
  // Solve [sxx sxy sx; sxy syy sy; sx sy n] [D E F]' = -[sxz syz sz]'
  const sol = solve3(
    [
      [sxx, sxy, sx],
      [sxy, syy, sy],
      [sx, sy, n],
    ],
    [-sxz, -syz, -sz]
  );
  if (!sol) {
    return null;
  }
  const cx = -sol[0] / 2;
  const cy = -sol[1] / 2;
  const r2 = cx * cx + cy * cy - sol[2];
  if (!(r2 > 0)) {
    return null;
  }
  const r = Math.sqrt(r2);
  const tol = Math.max(r * 0.005, planeTol * 10);
  for (const p of pts) {
    if (Math.abs(Math.hypot(p[i] - mx - cx, p[j] - my - cy) - r) > tol) {
      return null;
    }
  }
  const center = [0, 0, 0];
  center[axis] = pts[0][axis];
  center[i] = cx + mx;
  center[j] = cy + my;
  return { axis, center, r };
}

function solve3(m, b) {
  const a = m.map((row, r) => [...row, b[r]]);
  for (let c = 0; c < 3; c++) {
    let p = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    if (Math.abs(a[p][c]) < 1e-12) return null;
    [a[c], a[p]] = [a[p], a[c]];
    for (let r = 0; r < 3; r++) {
      if (r === c) continue;
      const f = a[r][c] / a[c][c];
      for (let k = c; k < 4; k++) a[r][k] -= f * a[c][k];
    }
  }
  return [a[0][3] / a[0][0], a[1][3] / a[1][1], a[2][3] / a[2][2]];
}
