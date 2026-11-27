import * as THREE from 'three';
import { AXES, extractFeatures, findFrames, findSlopes, otherAxes, transformGeometry } from './features.js';

// Blueprint-style dimensions drawn as an SVG overlay.
//
// Frames: the primary frame is the file's own X/Y/Z. Auxiliary frames are rotated to
// match tilted planes found in the mesh (see findFrames), so slanted features get true
// lengths ("aligned" dimensions, drawn on the top/right side) and an angle mark against
// the nearest X/Y/Z axis. Features are extracted separately in each frame.
//
// Views: each frame axis gives a view (whichever side faces the camera). A view is drawn
// unless the camera sees it nearly edge-on, so around 45 degrees two or three show at
// once. Each direction is dimensioned once, by the most face-on view.
// For each view direction, features hidden behind other geometry are dropped using a
// depth render of the mesh along that axis (computed once per direction, cached).
// Values are in file units.

const FULL_DEG = 50; // a view is fully opaque up to this angle from its axis
const HIDE_DEG = 68; // and gone from this angle (edge-on is 90)
// Ø/R callouts and centre marks only from views this close to face-on: at steeper angles
// the features they point at may be hidden from the actual camera.
const CALLOUT_DEG = 25;
// Auxiliary (tilted) frames only show close to their own axes, so the X/Y/Z views stay clean.
const AUX_FULL_DEG = 10;
const AUX_HIDE_DEG = 20;
// Feature positions closer than this share of the part size merge (chamfer edges,
// slivers); the bounding-box ends win.
const MIN_STEP = 0.012;
const DEPTH_RES = 1024; // depth-render resolution along the longer side
const FEATURE_W = 0.05; // weight each edge adds to its position, besides its length
const GAP = 18; // px from the part outline to the first dimension line
const ROW = 26; // px between dimension rows
const EXT_GAP = 3; // px gap between feature and extension line
const EXT_OVER = 5; // px extension line overshoot past the dimension line
const ARROW = 7;
const FONT = 11;
const CHAR_W = 6.4;
const ANGLE_R = 34; // px radius of angle marks
const ANGLE_MIN_LEN = 0.1; // slanted faces shorter than this share of the part get no angle
const MAX_ANGLES = 4; // angle marks per view at most
// Chain dimensions only this close to face-on (auxiliary: AUX_FULL_DEG); beyond it the
// view keeps just the overall sizes, which stay readable at an angle.
const CHAIN_DEG = 20;
const CLAIM_DEG = 10;
const MASK_SCALE = 4;
const FROM_PART_PX = 12;
const EXT_MAX = 0.25; // slanted rows with longer extension lines (share of the view) are shed
const LEADER_MAX = 0.3; // R callouts with a longer leader (share of the view) are shed // px per cell of the model mask (keeps dimension text off the part)
const SVGNS = 'http://www.w3.org/2000/svg';

// World-space direction to the camera -> view name (world is Y-up after the up-axis rotation).
const VIEW_NAMES = [
  [new THREE.Vector3(0, 0, 1), 'FRONT'],
  [new THREE.Vector3(0, 0, -1), 'BACK'],
  [new THREE.Vector3(1, 0, 0), 'RIGHT'],
  [new THREE.Vector3(-1, 0, 0), 'LEFT'],
  [new THREE.Vector3(0, 1, 0), 'TOP'],
  [new THREE.Vector3(0, -1, 0), 'BOTTOM'],
];

export function fmt(v) {
  return String(Number(Math.abs(v).toFixed(2)));
}

export class Dimensions {
  constructor(viewer) {
    this.viewer = viewer;
    this.params = viewer.params.dimensions;
    this.frames = [];
    this.lastKey = '';
    this.last = null; // what was drawn last frame (for tests / debugging)

    this.svg = document.createElementNS(SVGNS, 'svg');
    this.svg.id = 'dimensionLayer';
    document.body.appendChild(this.svg);
  }

  // Features of the primary (X/Y/Z) frame.
  get features() {
    return this.frames.length ? this.frames[0].features : null;
  }

  // (Re)analyse the current mesh. Call after loading a model.
  rebuild() {
    this.lastKey = '';
    for (const f of this.frames) {
      if (!f.primary) f.geometry.dispose();
    }
    this.frames = [];
    const mesh = this.viewer.mesh;
    if (!mesh) {
      return;
    }
    const g = mesh.geometry;
    this.slopes = findSlopes(g);
    this.frames.push(this.makeFrame(g, new THREE.Matrix3(), true));
    for (const m of findFrames(g)) {
      this.frames.push(this.makeFrame(g, m, false));
    }
  }

  makeFrame(g, m, primary) {
    const geometry = primary ? g : transformGeometry(g, m);
    const inv = m.clone().invert(); // rotation: the transpose
    // Auxiliary frames: the offsets (frame z) of the slanted faces that define the frame.
    const planes = [];
    if (!primary) {
      const z = new THREE.Vector3(0, 0, 1).applyMatrix3(inv);
      const p = new THREE.Vector3();
      for (const g of this.slopes) {
        if (Math.abs(z.dot(new THREE.Vector3(...g.n))) > 0.9995) {
          planes.push(p.set(...g.pts[0]).applyMatrix3(m).z);
        }
      }
    }
    return {
      primary,
      m,
      inv,
      planes,
      geometry,
      features: extractFeatures(geometry),
      views: new Map(),
      axesLocal: [0, 1, 2].map((k) => AXES[k].clone().applyMatrix3(inv)),
    };
  }

  invalidate() {
    this.lastKey = '';
  }

  // --- per-direction analysis -------------------------------------------------------

  // Depth render of the mesh (in frame coordinates) looking along -s*axis k.
  makeVisibility(frame, k, s) {
    const F = frame.features;
    const [i, j] = otherAxes(k);
    const center = F.bbox.getCenter(new THREE.Vector3());
    const pad = F.ext * 0.02;
    const halfW = F.size.getComponent(i) / 2 + pad;
    const halfH = F.size.getComponent(j) / 2 + pad;
    const dist = F.size.getComponent(k) / 2 + F.ext;
    const far = dist * 2 + F.ext;

    const cam = new THREE.OrthographicCamera(-halfW, halfW, halfH, -halfH, F.ext * 0.01, far);
    cam.up.copy(AXES[j]);
    cam.position.copy(center).addScaledVector(AXES[k], s * dist);
    cam.lookAt(center);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();

    const px = (2 * Math.max(halfW, halfH)) / DEPTH_RES;
    const W = Math.max(1, Math.ceil((2 * halfW) / px));
    const H = Math.max(1, Math.ceil((2 * halfH) / px));

    const material = new THREE.ShaderMaterial({
      side: THREE.DoubleSide,
      uniforms: { uFar: { value: far } },
      vertexShader:
        'varying float vD; void main() { vec4 mv = modelViewMatrix * vec4(position, 1.0); vD = -mv.z; gl_Position = projectionMatrix * mv; }',
      fragmentShader:
        'uniform float uFar; varying float vD; void main() { gl_FragColor = vec4(vD / uFar, 0.0, 0.0, 1.0); }',
    });
    const scene = new THREE.Scene();
    scene.add(new THREE.Mesh(frame.geometry, material));
    const rt = new THREE.WebGLRenderTarget(W, H, { type: THREE.FloatType });
    const buf = new Float32Array(W * H * 4);

    const r = this.viewer.renderer;
    const prevTarget = r.getRenderTarget();
    const prevColor = r.getClearColor(new THREE.Color());
    const prevAlpha = r.getClearAlpha();
    r.setRenderTarget(rt);
    r.setClearColor(0xffffff, 1);
    r.clear();
    r.render(scene, cam);
    r.readRenderTargetPixels(rt, 0, 0, W, H, buf);
    r.setRenderTarget(prevTarget);
    r.setClearColor(prevColor, prevAlpha);
    rt.dispose();
    material.dispose();

    const tol = Math.max(2 * px, F.ext * 0.002);
    const v = new THREE.Vector3();
    // Visible if no pixel in the 3x3 neighbourhood has a surface in front of the point.
    // Strict on purpose: an edge that only peeks out along the outline of a nearer face
    // (e.g. an inner wall seen through the top of the front wall) coincides with that
    // face's own edge, which is dimensioned instead.
    // slack: extra depth allowance (for faces seen edge-on, whose neighbours are nearer).
    return (p, slack = 0) => {
      v.set(p[0], p[1], p[2]).project(cam);
      const x = Math.floor(((v.x + 1) / 2) * W);
      const y = Math.floor(((v.y + 1) / 2) * H);
      const depth = dist - s * (p[k] - center.getComponent(k));
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx >= 0 && yy >= 0 && xx < W && yy < H && buf[(yy * W + xx) * 4] * far < depth - tol - slack) {
            return false;
          }
        }
      }
      return true;
    };
  }

  viewData(frame, k, s) {
    const key = `${k}${s}`;
    if (frame.views.has(key)) {
      return frame.views.get(key);
    }
    const F = frame.features;
    const visible = this.makeVisibility(frame, k, s);
    const near = (a, b) => (s * a[k] >= s * b[k] ? a : b);
    const lerp = (a, b, t) => [0, 1, 2].map((c) => a[c] + (b[c] - a[c]) * t);
    const fraction = (pts) => pts.filter(visible).length / pts.length;

    // Auxiliary frames dimension the slanted faces themselves (their true lengths, holes in
    // them, the thickness between parallel ones): only edges lying in those faces count.
    const tolP = F.ext * 0.003;
    const onPlane = (p) => frame.planes.some((c) => Math.abs(p[2] - c) < tolP);
    const lines = (frame.primary ? F.lines : F.lines.filter((l) => onPlane(l.a) && onPlane(l.b))).filter((l) =>
      l.axis === k
        ? visible(near(l.a, l.b))
        : [0.2, 0.5, 0.8].filter((t) => visible(lerp(l.a, l.b, t))).length >= 2
    );
    // Face-on circles: enough of the rim visible. Edge-on circles: their silhouette
    // extremes graze the cylinder wall, so test the rim point nearest the camera instead.
    const circles = F.circles.filter((c) => {
      if (c.axis === k) return fraction(c.pts) >= 0.4;
      const front = c.center.slice();
      front[k] += s * c.r;
      return visible(front);
    });
    const arcs = F.arcs.filter((c) => c.axis === k && fraction(c.pts) >= 0.5);

    const [i, j] = otherAxes(k);
    const tol = Math.max(0.005, F.ext * MIN_STEP);
    const stations = {};
    for (const [A, B] of [
      [i, j],
      [j, i],
    ]) {
      // The primary frame dimensions the whole part (bounding box) plus features.
      // Auxiliary frames only span their features: their bounding box is just the
      // whole part seen at an angle.
      const list = frame.primary
        ? [
            { a: F.bbox.min.getComponent(A), b0: null, b1: null, w: 0 },
            { a: F.bbox.max.getComponent(A), b0: null, b1: null, w: 0 },
          ]
        : [];
      // w: how much this position matters: the length of the edges there relative to the
      // part (whether seen as a line or end-on, as profile corners in a side view), and holes.
      for (const l of lines) {
        if (l.axis !== A) {
          const len = Math.hypot(l.b[0] - l.a[0], l.b[1] - l.a[1], l.b[2] - l.a[2]) / F.ext;
          list.push({
            a: l.a[A],
            b0: Math.min(l.a[B], l.b[B]),
            b1: Math.max(l.a[B], l.b[B]),
            w: len + FEATURE_W,
          });
        }
      }
      for (const c of circles) {
        if (c.axis === k) {
          list.push({ a: c.center[A], b0: c.center[B] - c.r, b1: c.center[B] + c.r, w: 0.6 });
        } else if (c.axis === B) {
          // Edge-on, seen as a line across A: its two ends.
          list.push({ a: c.center[A] - c.r, b0: c.center[B], b1: c.center[B], w: 0.2 });
          list.push({ a: c.center[A] + c.r, b0: c.center[B], b1: c.center[B], w: 0.2 });
        } else if (c.axis === A) {
          // Edge-on, seen as a line along B: its plane (e.g. the top of a peg).
          list.push({ a: c.center[A], b0: c.center[B] - c.r, b1: c.center[B] + c.r, w: 0.3 });
        }
      }
      const merged = mergeStations(list, tol, frame.primary);
      stations[A] = selectStations(merged, frame.primary);
    }

    const data = {
      k,
      s,
      i,
      j,
      stations,
      angles: frame.primary ? this.findAngles(F, k, s, visible) : [],
      // Callouts: the most repeated / largest few; radii tiny next to the part are noise.
      circles: rankGroups(groupCurves(circles.filter((c) => c.axis === k), i, j), MAX_HOLE_GROUPS),
      arcs: rankGroups(
        groupCurves(arcs.filter((c) => c.r >= MIN_RADIUS * F.ext), i, j),
        MAX_ARC_GROUPS
      ),
    };
    frame.views.set(key, data);
    return data;
  }

  // Major angles in the view along k: large flat slanted faces seen edge-on (as a line),
  // measured against the nearest of the two view axes. Parallel faces (both sides of a
  // leaning plate) give one angle; the longest few are kept.
  findAngles(F, k, s, visible) {
    const [i, j] = otherAxes(k);
    const found = new Map();
    for (const g of this.slopes || []) {
      const n = g.n;
      if (Math.abs(n[k]) > 0.02) continue;
      const d = [0, 0, 0];
      const nl = Math.hypot(n[i], n[j]);
      d[i] = -n[j] / nl;
      d[j] = n[i] / nl;
      let uMin = Infinity;
      let uMax = -Infinity;
      let base = null;
      let front = -Infinity;
      for (const p of g.pts) {
        const u = p[i] * d[i] + p[j] * d[j];
        if (u < uMin) {
          uMin = u;
          base = p;
        }
        uMax = Math.max(uMax, u);
        front = Math.max(front, s * p[k]);
      }
      const len = uMax - uMin;
      if (len < ANGLE_MIN_LEN * F.ext) continue;
      const at = (u) => {
        const q = [0, 0, 0];
        q[k] = s * front;
        q[i] = base[i] + d[i] * (u - uMin);
        q[j] = base[j] + d[j] * (u - uMin);
        return q;
      };
      const seen = [0.2, 0.5, 0.8].filter((t) => visible(at(uMin + t * len), F.ext * 0.03)).length;
      if (seen < 2) continue;
      const fromI = (Math.atan2(Math.abs(d[j]), Math.abs(d[i])) * 180) / Math.PI;
      const ref = fromI <= 45 ? i : j;
      const deg = fromI <= 45 ? fromI : 90 - fromI;
      if (deg < 0.5) continue;
      // orientation key: parallel faces share it
      const key = Math.round(((((Math.atan2(d[j], d[i]) * 180) / Math.PI) % 180) + 180) % 180 * 2);
      const prev = found.get(key);
      if (!prev || prev.len < len) {
        found.set(key, { deg, ref, a: at(uMin), b: at(uMax), len });
      }
    }
    return [...found.values()].sort((x, y) => y.len - x.len).slice(0, MAX_ANGLES);
  }

  // Screen mask of the model from the current camera (quarter resolution), to keep
  // dimension text off the part. Returns (screen point) -> true when over the model.
  modelMask(w, h) {
    const viewer = this.viewer;
    const r = viewer.renderer;
    const W = Math.max(1, Math.round(w / MASK_SCALE));
    const H = Math.max(1, Math.round(h / MASK_SCALE));
    const material = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(viewer.mesh.geometry, material);
    mesh.matrixAutoUpdate = false;
    viewer.mesh.updateWorldMatrix(true, false);
    mesh.matrix.copy(viewer.mesh.matrixWorld);
    mesh.matrixWorld.copy(viewer.mesh.matrixWorld);
    const scene = new THREE.Scene();
    scene.add(mesh);
    const rt = new THREE.WebGLRenderTarget(W, H);
    const buf = new Uint8Array(W * H * 4);
    const prevTarget = r.getRenderTarget();
    const prevColor = r.getClearColor(new THREE.Color());
    const prevAlpha = r.getClearAlpha();
    r.setRenderTarget(rt);
    r.setClearColor(0x000000, 1);
    r.clear();
    r.render(scene, viewer.camera);
    r.readRenderTargetPixels(rt, 0, 0, W, H, buf);
    r.setRenderTarget(prevTarget);
    r.setClearColor(prevColor, prevAlpha);
    rt.dispose();
    material.dispose();
    return (p) => {
      const x = Math.floor(p.x / MASK_SCALE);
      const y = H - 1 - Math.floor(p.y / MASK_SCALE);
      return x >= 0 && y >= 0 && x < W && y < H && buf[(y * W + x) * 4] > 127;
    };
  }

  // --- per-frame drawing -------------------------------------------------------------

  update() {
    const viewer = this.viewer;
    if (!this.params.enabled || !this.frames.length || !viewer.mesh || !viewer.mesh.parent) {
      this.hide();
      return;
    }
    const cam = viewer.camera;
    const toLocal = viewer.model.quaternion.clone().invert();
    const fwdLocal = cam.getWorldDirection(new THREE.Vector3()).applyQuaternion(toLocal);

    // Every frame-axis view that is not close to edge-on, most face-on first
    // (the primary frame first on ties).
    const shown = [];
    this.frames.forEach((frame, fi) => {
      const fwd = fwdLocal.clone().applyMatrix3(frame.m);
      for (let k = 0; k < 3; k++) {
        const f = fwd.getComponent(k);
        const angle = (Math.acos(Math.min(1, Math.abs(f))) * 180) / Math.PI;
        const full = frame.primary ? FULL_DEG : AUX_FULL_DEG;
        const hide = frame.primary ? HIDE_DEG : AUX_HIDE_DEG;
        if (angle < hide) {
          const opacity = angle <= full ? 1 : 1 - (angle - full) / (hide - full);
          shown.push({ frame, fi, k, s: f < 0 ? 1 : -1, angle, opacity });
        }
      }
    });
    if (shown.length === 0) {
      this.hide();
      return;
    }
    shown.sort((a, b) => Math.round((a.angle - b.angle) * 1000) || a.fi - b.fi);

    const w = window.innerWidth;
    const h = window.innerHeight;
    const key = [
      ...cam.matrixWorld.elements,
      ...cam.projectionMatrix.elements,
      ...viewer.model.matrixWorld.elements,
      w,
      h,
      this.params.color,
      viewer.params.backgroundColor,
    ]
      .map((x) => (typeof x === 'number' ? x.toFixed(5) : x))
      .join(',');
    if (key === this.lastKey) {
      return;
    }
    this.lastKey = key;

    // Each direction is dimensioned once, by the most face-on view that contains it.
    // Slanted directions within CLAIM_DEG of one already dimensioned are skipped too:
    // two nearly parallel rows only overlap.
    const claimed = [];
    const list = shown.map((v) => {
      const data = this.viewData(v.frame, v.k, v.s);
      const axes = [data.i, data.j].filter((A) => {
        if (data.stations[A].length < 2) return false; // nothing to draw: claims nothing
        const d = v.frame.axesLocal[A];
        const limit = v.frame.primary ? 0.9998 : Math.cos((CLAIM_DEG * Math.PI) / 180);
        if (claimed.some((c) => Math.abs(c.dot(d)) > limit)) return false;
        claimed.push(d);
        return true;
      });
      return { ...v, data, axes };
    });
    this.draw(list, w, h);
  }

  hide() {
    if (this.svg.style.display !== 'none') {
      this.svg.style.display = 'none';
      this.lastKey = '';
      this.last = null;
    }
  }

  draw(list, w, h) {
    const viewer = this.viewer;
    const cam = viewer.camera;
    const model = viewer.model;
    const tmp = new THREE.Vector3();
    const color = this.params.color;
    const bg = viewer.params.backgroundColor;
    const add = (p, d, t) => ({ x: p.x + d.x * t, y: p.y + d.y * t });
    const unit = (d) => {
      const l = Math.hypot(d.x, d.y) || 1;
      return { x: d.x / l, y: d.y / l };
    };
    // model-local point -> screen px
    const projLocal = (v) => {
      model.localToWorld(v).project(cam);
      return { x: ((v.x + 1) / 2) * w, y: ((1 - v.y) / 2) * h };
    };

    const record = { view: '', views: [], dims: [], labels: [], angles: [], shed: [] };
    if (list[0].frame.primary && list[0].angle <= 10) {
      record.view = this.viewName(list[0].k, list[0].s);
    }
    const dimsOut = [];
    const calloutsOut = [];
    let topLimit = Infinity; // callouts go above this (part outline and top-side dims)
    {
      const B = this.frames[0].features.bbox;
      for (let n = 0; n < 8; n++) {
        const v = new THREE.Vector3(n & 1 ? B.max.x : B.min.x, n & 2 ? B.max.y : B.min.y, n & 4 ? B.max.z : B.min.z);
        topLimit = Math.min(topLimit, projLocal(v).y);
      }
    }

    // Keep dimension text off the part: a label that would sit on the model sheds its row.
    const mask = this.modelMask(w, h);
    const overModel = (mid, along, tw) =>
      [-0.5, 0, 0.5].some((t) => mask(add(mid, along, t * tw))) || mask(add(mid, { x: -along.y, y: along.x }, 4));
    // A line running across the part (its last 2 px aside). fromPart: the line starts at
    // a feature on the part (extension line, leader), so it may overlap the part for its
    // first FROM_PART_PX, but not run along or across it beyond that.
    const crossesModel = (p0, p1, fromPart = false) => {
      const len = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      const n = Math.max(2, Math.ceil(len / (2 * MASK_SCALE)));
      let onLen = 0;
      for (let m = 1; m < n; m++) {
        const t = m / n;
        if ((1 - t) * len < 2) continue;
        if (!mask({ x: p0.x + (p1.x - p0.x) * t, y: p0.y + (p1.y - p0.y) * t })) continue;
        if (!fromPart) return true;
        if (t * len > FROM_PART_PX) onLen += len / n;
        if (onLen > FROM_PART_PX) return true;
      }
      return false;
    };
    // Label boxes placed so far (screen, axis-aligned around the rotated text); slanted
    // rows that would write over them or run through them are shed.
    const placed = [];
    const placedLines = []; // X/Y/Z dimension lines: slanted rows may not cross them
    const segsCross = (a, b, c, d) => {
      const cr = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
      return cr(a, b, c) * cr(a, b, d) < 0 && cr(c, d, a) * cr(c, d, b) < 0;
    };
    const crossesRows = (p0, p1) => placedLines.some(([c, d]) => segsCross(p0, p1, c, d));
    const boxOf = (mid, along, tw) => {
      const ax = Math.abs(along.x);
      const ay = Math.abs(along.y);
      return { x: mid.x, y: mid.y, hx: (ax * tw) / 2 + ay * 7 + 2, hy: (ay * tw) / 2 + ax * 7 + 2 };
    };
    const inBox = (p) => placed.some((b) => Math.abs(p.x - b.x) < b.hx && Math.abs(p.y - b.y) < b.hy);
    const boxesMeet = (a) => placed.some((b) => Math.abs(a.x - b.x) < a.hx + b.hx && Math.abs(a.y - b.y) < a.hy + b.hy);
    const lineHitsLabel = (p0, p1) => {
      const len = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      const n = Math.max(2, Math.ceil(len / 4));
      for (let m = 0; m <= n; m++) {
        if (inBox({ x: p0.x + ((p1.x - p0.x) * m) / n, y: p0.y + ((p1.y - p0.y) * m) / n })) return true;
      }
      return false;
    };
    // Angle arc from dirP (reference axis, dashed) to dirA (the slanted line) at apex.
    const angleMark = (out, apex, dirP, dirA, R, text) => {
      const s0 = add(apex, dirP, R);
      const s1 = add(apex, dirA, R);
      const sweep = dirP.x * dirA.y - dirP.y * dirA.x > 0 ? 1 : 0;
      const pe = add(apex, dirP, R + 10);
      out.push(
        `<line x1="${apex.x.toFixed(1)}" y1="${apex.y.toFixed(1)}" x2="${pe.x.toFixed(1)}" y2="${pe.y.toFixed(1)}" stroke="${color}" stroke-width="0.6" stroke-dasharray="3 2"/>`
      );
      out.push(
        `<path d="M ${s0.x.toFixed(1)} ${s0.y.toFixed(1)} A ${R.toFixed(1)} ${R.toFixed(1)} 0 0 ${sweep} ${s1.x.toFixed(1)} ${s1.y.toFixed(1)}" fill="none" stroke="${color}" stroke-width="0.8"/>`
      );
      const bis = unit({ x: dirP.x + dirA.x, y: dirP.y + dirA.y });
      const tp = add(apex, bis, R + 12);
      out.push(
        `<text x="${tp.x.toFixed(1)}" y="${tp.y.toFixed(1)}" fill="${color}" text-anchor="middle" dominant-baseline="central" paint-order="stroke" stroke="${bg}" stroke-width="3">${text}</text>`
      );
      record.labels.push(text);
      placed.push({ x: tp.x, y: tp.y, hx: text.length * 3.5 + 3, hy: 9 });
      return tp;
    };
    // Angles the X/Y/Z views mark on the geometry; slanted rows don't repeat them.
    const angleTexts = new Set();
    for (const v of list) {
      if (v.frame.primary && v.angle <= CALLOUT_DEG) v.data.angles.forEach((g) => angleTexts.add(`${fmt(g.deg)}°`));
    }

    // ---- pass 1: dimension rows ----
    for (const view of list) {
      const { frame, data, axes } = view;
      const F = frame.features;
      const { k, i, j } = data;
      const center = F.bbox.getCenter(new THREE.Vector3());
      // frame point -> screen px
      const proj = (p) => projLocal(tmp.set(p[0], p[1], p[2]).applyMatrix3(frame.inv));
      const out = [];
      const fi = view.fi;
      record.views.push(frame.primary ? this.viewName(k, view.s) : `F${fi}${'xyz'[k]}`);

      // Dimensions lie in the bounding-box face nearest the camera.
      const kc = view.s > 0 ? F.bbox.max.getComponent(k) : F.bbox.min.getComponent(k);
      const pt = (A, a, B, b) => {
        const p = [0, 0, 0];
        p[k] = kc;
        p[A] = a;
        p[B] = b;
        return p;
      };
      const c0 = proj(center.toArray());
      const rawDir = (A) => {
        const p = center.toArray();
        p[A] += F.ext;
        const q = proj(p);
        return { x: q.x - c0.x, y: q.y - c0.y };
      };
      const lenOf = [0, 1, 2].map((A) => Math.hypot(rawDir(A).x, rawDir(A).y));
      const maxLen = Math.max(...lenOf) || 1;
      const H = Math.abs(unit(rawDir(i)).x) >= Math.abs(unit(rawDir(j)).x) ? i : j;

      let angleDone = false; // one angle mark per view
      for (const A of axes) {
        const B = A === i ? j : i;
        const st = data.stations[A];
        // Skip axes that are too foreshortened to read, or have nothing to dimension.
        if (st.length < 2 || lenOf[A] < 0.3 * maxLen || lenOf[B] < 0.15 * maxLen) {
          continue;
        }
        const along = unit(rawDir(A));
        // Primary: the part's outline. Auxiliary: the extent of the features measured.
        let bMin = F.bbox.min.getComponent(B);
        let bMax = F.bbox.max.getComponent(B);
        if (!frame.primary) {
          bMin = Math.min(...st.map((s) => s.b0));
          bMax = Math.max(...st.map((s) => s.b1));
        }
        const aMid = (st[0].a + st[st.length - 1].a) / 2;
        const sMin = proj(pt(A, aMid, B, bMin));
        const sMax = proj(pt(A, aMid, B, bMax));
        // Primary: horizontal dimensions below the part, vertical ones to its left.
        // Auxiliary (slanted) ones go above / to the right, clear of those.
        let useMax;
        if (frame.primary) {
          useMax = A === H ? sMax.y > sMin.y : sMax.x < sMin.x;
        } else {
          // Slanted dimensions go on whichever side keeps the extension lines short;
          // on a tie, above / to the right (clear of the X/Y/Z rows).
          const cost = (b) => st.reduce((sum, s) => sum + Math.min(Math.abs(b - s.b0), Math.abs(b - s.b1)), 0);
          const cMin = cost(bMin);
          const cMax = cost(bMax);
          useMax =
            Math.abs(cMin - cMax) > 0.05 * F.ext * st.length
              ? cMax < cMin
              : A === H
                ? sMax.y < sMin.y
                : sMax.x > sMin.x;
        }
        const chainOK = view.angle <= (frame.primary ? CHAIN_DEG : AUX_FULL_DEG);
        const step = F.ext * 0.1;
        // Row placement on one side of the part. Offsets are laid out in model units along
        // B (outward), sized from the pixel scale at the edge, so that the drawing stays
        // consistent in perspective.
        const layoutFor = (useMax, far = false) => {
          const side = useMax ? bMax : bMin;
          const outward = useMax ? 1 : -1;
          const q0 = proj(pt(A, aMid, B, side));
          const q1 = proj(pt(A, aMid, B, side + outward * step));
          const pxPerUnit = Math.hypot(q1.x - q0.x, q1.y - q0.y) / step || 1;
          const o0 = unit({ x: q1.x - q0.x, y: q1.y - q0.y });
          const bAt = (b, px) => b + (outward * px) / pxPerUnit;
          // far: start beyond the X/Y/Z rows (slanted rows below or left of the part).
          const gap = far ? GAP + 2 * ROW + 10 : GAP;
          const rowPoint = (a, row, extra = 0) => proj(pt(A, a, B, bAt(side, gap + row * ROW + extra)));
          return { useMax, side, o0, bAt, gap, rowPoint };
        };
        const note = (p) => {
          if (!frame.primary) topLimit = Math.min(topLimit, p.y - 8);
        };

        // The rows for this axis; chain = false gives the overall dimension only.
        // hits counts labels that would sit on the part.
        const build = (chain, L) => {
          const { useMax, side, o0, bAt, rowPoint } = L;
          const o = [];
          const dims = [];
          const marks = [];
          const boxes = [];
          const segs = [];
          let hits = 0;
          const overallRow = chain ? 1 : 0;
          st.forEach((s, idx) => {
            const isEnd = idx === 0 || idx === st.length - 1;
            if (!chain && !isEnd) return;
            const row = isEnd ? overallRow : 0;
            const nearB = s.b0 === null ? side : useMax ? s.b1 : s.b0;
            const from = proj(pt(A, s.a, B, bAt(nearB, EXT_GAP)));
            const to = rowPoint(s.a, row, EXT_OVER);
            o.push(line(from, to, color, 0.6));
            // slanted rows: extension lines that run back across the part make it unreadable
            if (!frame.primary && (crossesModel(from, to, true) || Math.hypot(to.x - from.x, to.y - from.y) > EXT_MAX * Math.min(w, h))) hits++;
            marks.push(to);
          });
          const segment = (a0, a1, row, stagger) => {
            const p0 = rowPoint(a0, row);
            const p1 = rowPoint(a1, row);
            const len = Math.hypot(p1.x - p0.x, p1.y - p0.y);
            const text = fmt(a1 - a0);
            const tw = text.length * CHAR_W + 6;
            o.push(line(p0, p1, color, 1));
            const u = unit({ x: p1.x - p0.x, y: p1.y - p0.y });
            const inside = len >= 2 * ARROW + 4;
            o.push(arrow(p1, inside ? u : { x: -u.x, y: -u.y }, color));
            o.push(arrow(p0, inside ? { x: -u.x, y: -u.y } : u, color));
            if (!inside) {
              o.push(line(add(p0, u, -2 * ARROW), add(p1, u, 2 * ARROW), color, 1));
            }
            let mid = { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 };
            if (len < tw + 2 * ARROW) {
              mid = add(mid, o0, stagger ? 10 : -10);
            }
            o.push(label(mid, along, text, color, bg));
            if (overModel(mid, along, tw) || crossesModel(p0, p1)) hits++;
            const box = boxOf(mid, along, tw);
            if (!frame.primary && (boxesMeet(box) || lineHitsLabel(p0, p1) || crossesRows(p0, p1))) hits++;
            segs.push([p0, p1]);
            boxes.push(box);
            marks.push(mid);
            dims.push({
              axis: frame.primary ? 'XYZ'[A] : `F${fi}${'xyz'[A]}`,
              from: round(a0),
              to: round(a1),
              value: text,
            });
          };
          if (chain) {
            for (let n = 0; n + 1 < st.length; n++) {
              segment(st[n].a, st[n + 1].a, 0, n % 2 === 1);
            }
          }
          segment(st[0].a, st[st.length - 1].a, overallRow, true);
          return { o, dims, marks, boxes, segs, hits, overallRow };
        };
        // Try the full chain, then the overall size only; slanted rows also try the other
        // side of the part. Nothing fits: shed this axis.
        const layouts = frame.primary
          ? [layoutFor(useMax)]
          : [layoutFor(useMax), layoutFor(useMax, true), layoutFor(!useMax), layoutFor(!useMax, true)];
        let built = null;
        let L = null;
        for (const chain of chainOK && st.length > 2 ? [true, false] : [false]) {
          for (const cand of layouts) {
            const b = build(chain, cand);
            if (!b.hits) {
              built = b;
              L = cand;
              break;
            }
          }
          if (built) break;
        }
        if (!built) {
          record.shed.push(frame.primary ? 'XYZ'[A] : `F${fi}${'xyz'[A]}`);
          continue;
        }
        const { side, bAt, gap, rowPoint } = L;
        out.push(...built.o);
        record.dims.push(...built.dims);
        built.marks.forEach(note);
        placed.push(...built.boxes);
        if (frame.primary) placedLines.push(...built.segs);
        const overallRow = built.overallRow;
        // Angle mark: how far this slanted axis is from the nearest X/Y/Z axis lying
        // in the same view plane. Drawn at the start of the outer dimension line.
        if (!frame.primary && !angleDone) {
          const aLoc = frame.axesLocal[A];
          const vLoc = frame.axesLocal[k];
          let ref = null;
          let refDot = 0;
          for (const P of AXES) {
            const d = Math.abs(P.dot(aLoc));
            if (Math.abs(P.dot(vLoc)) < 0.02 && d > refDot && d < 0.9998) {
              ref = P;
              refDot = d;
            }
          }
          if (ref) {
            const deg = (Math.acos(refDot) * 180) / Math.PI;
            const end = st[0].a < st[st.length - 1].a ? 0 : st.length - 1;
            const apex3 = pt(A, st[end].a, B, bAt(side, gap + overallRow * ROW));
            const apex = proj(apex3);
            const dirA = unit({
              x: rowPoint(st[st.length - 1 - end].a, overallRow).x - apex.x,
              y: rowPoint(st[st.length - 1 - end].a, overallRow).y - apex.y,
            });
            const refF = ref.clone().applyMatrix3(frame.m);
            const rq = proj(apex3.map((c, n) => c + refF.getComponent(n) * step));
            let dirP = unit({ x: rq.x - apex.x, y: rq.y - apex.y });
            if (dirP.x * dirA.x + dirP.y * dirA.y < 0) dirP = { x: -dirP.x, y: -dirP.y };
            const text = `${fmt(deg)}°`;
            if (!angleTexts.has(text)) {
              note(angleMark(out, apex, dirP, dirA, ANGLE_R, text));
            }
            angleDone = true;
          }
        }
      }
      // Major angles: arcs at the end of slanted faces seen edge-on (X/Y/Z views close to
      // face-on only; further round, the projected angle no longer matches the value).
      if (frame.primary && view.angle <= CALLOUT_DEG) {
        for (const ang of data.angles) {
          const pa = proj(ang.a);
          const pb = proj(ang.b);
          // apex at the lower end on screen (the foot of a leaning face), else the left end
          const first = Math.abs(pa.y - pb.y) > 1 ? pa.y > pb.y : pa.x < pb.x;
          const [P0, P1, a3] = first ? [pa, pb, ang.a] : [pb, pa, ang.b];
          const segLen = Math.hypot(P1.x - P0.x, P1.y - P0.y);
          if (segLen < 2 * ANGLE_R) continue;
          const dirA = unit({ x: P1.x - P0.x, y: P1.y - P0.y });
          const rq = proj(offset(a3, ang.ref, F.ext * 0.1));
          let dirP = unit({ x: rq.x - P0.x, y: rq.y - P0.y });
          if (dirP.x * dirA.x + dirP.y * dirA.y < 0) dirP = { x: -dirP.x, y: -dirP.y };
          angleMark(out, P0, dirP, dirA, Math.min(ANGLE_R * 1.4, segLen * 0.4), `${fmt(ang.deg)}°`);
          record.angles.push(fmt(ang.deg));
        }
      }
      dimsOut.push(`<g opacity="${view.opacity.toFixed(3)}">${out.join('')}</g>`);
    }

    // ---- pass 2: Ø/R callouts, stacked in rows above the part and any top-side dims.
    // Groups alternate between the top-right and top-left members; each leader runs at
    // 45 degrees from that member up to its row.
    const corners = [unit({ x: 1, y: -1 }), unit({ x: -1, y: -1 })];
    const rowsUsed = [0, 0];
    let groupNo = 0;
    const drawn = new Set(); // the same hole seen in two frames is labelled once
    for (const view of list) {
      if (view.angle > CALLOUT_DEG) continue;
      const { frame, data } = view;
      const { i, j } = data;
      const proj = (p) => projLocal(tmp.set(p[0], p[1], p[2]).applyMatrix3(frame.inv));
      const H = i; // centre-mark size only
      const out = [];
      // Returns false (and draws nothing) when the leader would run across the part.
      const leader = (anchor, sideNo, text, canShed = true) => {
        const dir = corners[sideNo];
        const right = sideNo === 0;
        const yRow = topLimit - 16 - 16 * rowsUsed[sideNo];
        const p1 = add(anchor, dir, Math.max(12, (anchor.y - yRow) / -dir.y));
        const p2 = { x: p1.x + (right ? 10 : -10), y: p1.y };
        const tooLong = Math.hypot(p1.x - anchor.x, p1.y - anchor.y) > LEADER_MAX * Math.min(w, h);
        const offScreen = right ? p2.x + text.length * CHAR_W + 6 > w : p2.x - text.length * CHAR_W - 6 < 0;
        if (canShed && (tooLong || offScreen || crossesModel(anchor, p1, true) || mask(p2))) {
          record.shed.push(text);
          return false;
        }
        rowsUsed[sideNo]++;
        out.push(line(p1, anchor, color, 0.8));
        out.push(line(p1, p2, color, 0.8));
        out.push(arrow(anchor, { x: -dir.x, y: -dir.y }, color));
        out.push(
          `<text x="${p2.x + (right ? 3 : -3)}" y="${p2.y}" fill="${color}" text-anchor="${
            right ? 'start' : 'end'
          }" dominant-baseline="central" paint-order="stroke" stroke="${bg}" stroke-width="3">${text}</text>`
        );
        record.labels.push(text);
        return true;
      };
      const localId = (c) => {
        const v = new THREE.Vector3(...c.center).applyMatrix3(frame.inv);
        return [v.x, v.y, v.z, c.r].map((x) => Math.round(x * 20)).join(',');
      };
      const best = (members, score) => members.reduce((m, c) => (score(c) > score(m) ? c : m));
      for (const g of data.circles) {
        const members = g.members.filter((c) => !drawn.has(localId(c)));
        if (!members.length) continue;
        members.forEach((c) => drawn.add(localId(c)));
        for (const c of members) {
          const sc = proj(c.center);
          const rs = Math.hypot(...['x', 'y'].map((a) => proj(offset(c.center, H, c.r))[a] - sc[a]));
          const m = Math.min(rs * 0.5, 5);
          out.push(line({ x: sc.x - m, y: sc.y }, { x: sc.x + m, y: sc.y }, color, 0.6));
          out.push(line({ x: sc.x, y: sc.y - m }, { x: sc.x, y: sc.y + m }, color, 0.6));
          c._s = sc;
          c._rs = rs;
        }
        const sideNo = groupNo++ % 2;
        const dir = corners[sideNo];
        const rep = best(members, (c) => c._s.x * dir.x + c._s.y * dir.y);
        const n = members.length;
        leader(add(rep._s, dir, rep._rs), sideNo, `${n > 1 ? n + '× ' : ''}Ø${fmt(2 * g.r)}`, false); // holes: always labelled
      }
      for (const g of data.arcs) {
        const members = g.members.filter((c) => !drawn.has(localId(c)));
        if (!members.length) continue;
        members.forEach((c) => drawn.add(localId(c)));
        const sideNo = groupNo++ % 2;
        const dir = corners[sideNo];
        const rep = best(members, (c) => {
          const p = proj(c.mid);
          return p.x * dir.x + p.y * dir.y;
        });
        const n = members.length;
        leader(proj(rep.mid), sideNo, `${n > 1 ? n + '× ' : ''}R${fmt(g.r)}`);
      }
      calloutsOut.push(`<g opacity="${view.opacity.toFixed(3)}">${out.join('')}</g>`);
    }

    const all = [...dimsOut, ...calloutsOut];
    if (record.view) {
      all.push(
        `<text x="12" y="${h - 12}" fill="${color}" font-size="12" letter-spacing="2">${record.view} VIEW</text>`
      );
    }

    this.svg.setAttribute('width', w);
    this.svg.setAttribute('height', h);
    this.svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    this.svg.style.opacity = 1;
    this.svg.style.display = 'block';
    this.svg.innerHTML = all.join('');
    this.last = record;
  }

  viewName(k, s) {
    const dir = AXES[k].clone().multiplyScalar(s).applyQuaternion(this.viewer.model.quaternion);
    let name = '';
    let bestDot = -2;
    for (const [v, n] of VIEW_NAMES) {
      const d = v.dot(dir);
      if (d > bestDot) {
        bestDot = d;
        name = n;
      }
    }
    return name;
  }
}

// --- helpers ---------------------------------------------------------------------------

function round(v) {
  return Number(v.toFixed(3));
}

function offset(p, axis, d) {
  const q = p.slice();
  q[axis] += d;
  return q;
}

// Sort and merge stations closer than tol. With bboxEnds, the first and last station
// are the bounding box and keep "null" ranges, meaning: start at the outline.
function mergeStations(list, tol, bboxEnds) {
  list.sort((x, y) => x.a - y.a);
  const out = [];
  for (const s of list) {
    const last = out[out.length - 1];
    if (last && s.a - last.a <= tol) {
      if (bboxEnds && s.b0 === null) {
        last.a = s.a; // the bounding-box end is the position to keep
      }
      last.w += s.w;
      if (s.b0 !== null) {
        last.b0 = last.b0 === null ? s.b0 : Math.min(last.b0, s.b0);
        last.b1 = last.b1 === null ? s.b1 : Math.max(last.b1, s.b1);
      }
    } else {
      out.push({ ...s });
    }
  }
  if (bboxEnds && out.length) {
    out[0].b0 = out[0].b1 = null;
    out[out.length - 1].b0 = out[out.length - 1].b1 = null;
  }
  return out;
}

// Keep the positions worth dimensioning (stations are sorted and merged): every position
// whose weight (visible edge length there, plus FEATURE_W per feature, so edges lining up
// in one plane add up; holes) reaches MIN_WEIGHT. There is no cap on how many: a row of
// slots or ribs is dimensioned in full. Primary frames always keep the bounding-box ends.
// Auxiliary frames need two qualifying positions; their ends may reach out to weaker
// features (a short edge at the tip of a slanted support) so the overall length isn't cut.
const MIN_WEIGHT = { primary: 0.12, aux: 0.2 };
const AUX_END_WEIGHT = 0.05;

function selectStations(st, primary) {
  if (st.length < 2) {
    return st;
  }
  const minW = primary ? MIN_WEIGHT.primary : MIN_WEIGHT.aux;
  let ends = [st[0], st[st.length - 1]];
  if (!primary) {
    if (st.filter((s) => s.w >= minW).length < 2) {
      return [];
    }
    const reach = st.filter((s) => s.w >= AUX_END_WEIGHT);
    ends = [reach[0], reach[reach.length - 1]];
  }
  const picked = st.filter((s) => s === ends[0] || s === ends[1] || (s.a > ends[0].a && s.a < ends[1].a && s.w >= minW));
  picked.sort((x, y) => x.a - y.a);
  return picked;
}

const MAX_HOLE_GROUPS = 3;
const MAX_ARC_GROUPS = 2;
const MIN_RADIUS = 0.03; // of the part size

function rankGroups(groups, max) {
  return groups.sort((x, y) => y.count - x.count || y.r - x.r).slice(0, max);
}

// Group curves by radius (to 0.1), after dropping ones that coincide in this projection
// (e.g. the top and bottom rim of the same hole).
function groupCurves(curves, i, j) {
  const seen = new Set();
  const groups = new Map();
  for (const c of curves) {
    const id = [c.center[i], c.center[j], c.r].map((v) => Math.round(v * 10)).join(',');
    if (seen.has(id)) continue;
    seen.add(id);
    const rk = Math.round(c.r * 10);
    if (!groups.has(rk)) groups.set(rk, { r: c.r, count: 0, members: [] });
    const g = groups.get(rk);
    g.count++;
    g.members.push(c);
  }
  return [...groups.values()];
}

function line(p, q, color, width) {
  return `<line x1="${p.x.toFixed(1)}" y1="${p.y.toFixed(1)}" x2="${q.x.toFixed(1)}" y2="${q.y.toFixed(
    1
  )}" stroke="${color}" stroke-width="${width}"/>`;
}

// Filled arrowhead with its tip at p, pointing along u.
function arrow(p, u, color) {
  const n = { x: -u.y, y: u.x };
  const b = { x: p.x - u.x * ARROW, y: p.y - u.y * ARROW };
  const pts = [p, { x: b.x + n.x * 2.5, y: b.y + n.y * 2.5 }, { x: b.x - n.x * 2.5, y: b.y - n.y * 2.5 }];
  return `<polygon points="${pts.map((q) => `${q.x.toFixed(1)},${q.y.toFixed(1)}`).join(' ')}" fill="${color}"/>`;
}

// Text centred at p, rotated to run along `along`, on a background-coloured box.
function label(p, along, text, color, bg) {
  let ang = (Math.atan2(along.y, along.x) * 180) / Math.PI;
  if (ang > 90) ang -= 180;
  if (ang <= -90) ang += 180;
  const tw = text.length * CHAR_W + 6;
  const x = p.x.toFixed(1);
  const y = p.y.toFixed(1);
  return (
    `<g transform="rotate(${ang.toFixed(1)} ${x} ${y})">` +
    `<rect x="${(p.x - tw / 2).toFixed(1)}" y="${(p.y - FONT / 2 - 2).toFixed(1)}" width="${tw.toFixed(
      1
    )}" height="${FONT + 4}" fill="${bg}"/>` +
    `<text x="${x}" y="${y}" fill="${color}" text-anchor="middle" dominant-baseline="central">${text}</text></g>`
  );
}
