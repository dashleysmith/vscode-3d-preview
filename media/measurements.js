import * as THREE from 'three';
import { AXES, extractFeatures, findFrames, findSlopes, otherAxes, transformGeometry } from './features.js';

// Blueprint-style measurements drawn as an SVG overlay.
//
// Frames: the primary frame is the file's own X/Y/Z. Auxiliary frames are rotated to
// match tilted planes found in the mesh (see findFrames), so tilted pieces (a leaning plate,
// a lip) are measured square to their faces: thicknesses and gaps, as a chain across the
// open space between them where there is room. Their corners then drop out of the X/Y/Z
// rows. Angles: arcs drawn in 3D at the foot of major slanted faces, with the face's true
// length (see drawAngles); chamfers and bevels get neither up to detail 5.
// How much is drawn follows the Measurement detail setting and the zoom (see DETAIL, pickStations);
// above detail 5 (settings 4 and 5, zoomed in) chamfers and bevels come in too (BEVEL_PX).
//
// Views: each frame axis gives a view (whichever side faces the camera). A view is drawn
// unless the camera sees it nearly edge-on, so around 45 degrees two or three show at
// once. Each direction is measured once, by the most face-on view.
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
const MERGE_PX = 6; // zoomed in: positions merge only when closer than this on screen
// Edges of chamfers and bevels (beside a slanted flat face narrower than this share of the
// part) count for less, down to BEVEL_MIN of a main edge, so the main sizes come first.
const BEVEL_MAIN = 0.08;
const BEVEL_MIN = 0.1;
const DEPTH_RES = 1024; // depth-render resolution along the longer side
const FEATURE_W = 0.05; // weight each edge adds to its position, besides its length
const GAP = 18; // px from the part outline to the first measurement line
const ROW = 26; // px between measurement rows
const EXT_GAP = 3; // px gap between feature and extension line
const EXT_OVER = 5; // px extension line overshoot past the measurement line
const ARROW = 7;
const FONT = 11;
const CHAR_W = 6.4;
const ANGLE_R = 34; // px radius of angle marks
// Angle arcs show while the camera looks at their plane within this angle (90 = edge-on).
const ANGLE_VIEW_DEG = 80; // (fading in from 10 degrees less)
const CLAIM_DEG = 10; // slanted rows this close in direction to a drawn one are skipped
const MASK_SCALE = 4; // px per cell of the model mask (keeps measurement text off the part)
const FROM_PART_PX = 12;
// Positions whose extents across the axis are further apart than this share of the part are
// in different bands (separate chains).
const BAND_GAP = 0.03;
const ZOOM_FIT = 0.6; // share of the view a fitted part fills (no zoom boost)
const VIEW_INSET = 0.12; // share of the view kept clear at its edges for the rows

// The detail in effect (the "Measurement detail" setting plus the zoom, see effectiveDetail)
// sets these, given as [detail 1, 3, 5, 7] and interpolated in between. Settings up to 3
// stop at 5 however far you zoom; 4 and 5 go on to 6 and 7 when zoomed in, where the rules
// loosen further and chamfers and bevels come in (see BEVEL_PX). Measurements that would
// obscure each other are left out at every detail.
const DETAIL = {
  minWeight: [0.3, 0.12, 0.04, 0.015], // X/Y/Z positions need this weight (edge length share)
  minWeightAux: [0.4, 0.2, 0.08, 0.03], // slanted positions
  chainDeg: [8, 20, 50, 60], // chain measurements this close to face-on; beyond, overall sizes only
  auxChainDeg: [5, 10, 20, 25],
  angleMinPx: [140, 70, 35, 25], // slanted faces shorter than this on screen: no angle (zoom in for small ones)
  maxAngles: [2, 5, 12, 20], // angle marks at most
  holeGroups: [1, 3, 8, 12], // Ø callout groups at most
  arcGroups: [0, 2, 6, 10], // R callout groups at most
  maxBands: [1, 2, 4, 6], // chain rows per axis (feature groups across the part), strongest first
  minSpacingPx: [24, 10, 5, 4], // positions closer than this on screen give way to stronger ones
  minRadius: [0.08, 0.03, 0.01, 0.004], // radii under this share of the part: no callout
  extMax: [0.15, 0.25, 0.6, 0.8], // slanted rows with longer extension lines (share of the view) are shed
  leaderMax: [0.2, 0.3, 0.6, 0.8], // R callouts with a longer leader (share of the view) are shed
};
// Above detail 5, chamfers and bevels at least this wide on screen (px, halved at detail 7)
// are measured as positions of their own, and get angle marks, instead of folding into the
// main edge next to them.
const BEVEL_PX = 40;
const BEVEL_ANGLE_DEG = 30; // their angle marks only this close to face-on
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

export class Measurements {
  constructor(viewer) {
    this.viewer = viewer;
    this.params = viewer.params.measurements;
    this.frames = [];
    this.stale = false; // the model changed and hasn't been analysed yet
    this.lastKey = '';
    this.last = null; // what was drawn last frame (for tests / debugging)
    this.angleCands = [];

    this.svg = document.createElementNS(SVGNS, 'svg');
    this.svg.id = 'measurementLayer';
    document.body.appendChild(this.svg);
  }

  // Features of the primary (X/Y/Z) frame.
  get features() {
    return this.frames.length ? this.frames[0].features : null;
  }

  // Call after loading a model. The analysis itself waits until measurements are shown
  // (analyse(), from update()), so a model viewed without them costs nothing.
  rebuild() {
    this.lastKey = '';
    this.angleCands = [];
    for (const f of this.frames) {
      if (!f.primary) f.geometry.dispose();
    }
    this.frames = [];
    this.stale = true;
  }

  // Analyse the current mesh: its features in the X/Y/Z frame and in each tilted frame.
  analyse() {
    this.stale = false;
    const mesh = this.viewer.mesh;
    if (!mesh) {
      return;
    }
    const g = mesh.geometry;
    this.slopes = findSlopes(g);
    this.angleCands = angleCandidates(this.slopes);
    this.frames.push(this.makeFrame(g, new THREE.Matrix3(), true));
    for (const m of findFrames(g)) {
      this.frames.push(this.makeFrame(g, m, false));
    }
  }

  makeFrame(g, m, primary) {
    const geometry = primary ? g : transformGeometry(g, m);
    const inv = m.clone().invert(); // rotation: the transpose
    // Auxiliary frames: the slanted faces square to the frame's tilted axes (y, z), as
    // { k: frame axis, at: offset } (the faces of a leaning plate, the top of a lip).
    const planes = [];
    if (!primary) {
      const p = new THREE.Vector3();
      for (const k of [1, 2]) {
        const ax = AXES[k].clone().applyMatrix3(inv);
        for (const g of this.slopes) {
          if (Math.abs(ax.dot(new THREE.Vector3(...g.n))) > 0.9995) {
            planes.push({ k, at: p.set(...g.pts[0]).applyMatrix3(m).getComponent(k) });
          }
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

  // After the detail setting changes: the cached per-view analysis depends on it.
  refresh() {
    for (const f of this.frames) f.views.clear();
    this.lastKey = '';
  }

  detail() {
    return Math.min(5, Math.max(1, Number(this.params.detail) || 3));
  }

  // The detail in effect: the setting plus the zoom (one level per doubling of the part's
  // size on screen against a fitted view, less when zoomed out). The two add up, so any
  // setting reaches the most detail by zooming in, and neither rules a feature out.
  // Settings 4 and 5 reach past 5 (to 6 and 7) when zoomed in.
  effectiveDetail() {
    const d = this.detail();
    return Math.min(Math.max(5, d + 2), Math.max(1, d + (this.zoomBoost || 0)));
  }

  // Chamfers and bevels at least this wide on screen (px) are measured on their own;
  // Infinity up to detail 5.
  bevelPx() {
    const d = this.effectiveDetail();
    return d > 5 ? BEVEL_PX / (d - 5) : Infinity;
  }

  // How many detail levels the zoom adds: log2 of the part's on-screen size against
  // ZOOM_FIT of the view; small deviations from a fitted view count as none.
  updateZoomBoost() {
    const F = this.features;
    const viewer = this.viewer;
    if (!F) return;
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    const v = new THREE.Vector3();
    for (let n = 0; n < 8; n++) {
      v.set(n & 1 ? F.bbox.max.x : F.bbox.min.x, n & 2 ? F.bbox.max.y : F.bbox.min.y, n & 4 ? F.bbox.max.z : F.bbox.min.z);
      viewer.model.localToWorld(v).project(viewer.camera);
      x0 = Math.min(x0, v.x);
      x1 = Math.max(x1, v.x);
      y0 = Math.min(y0, v.y);
      y1 = Math.max(y1, v.y);
    }
    const w = window.innerWidth;
    const h = window.innerHeight;
    const partPx = Math.max(((x1 - x0) / 2) * w, ((y1 - y0) / 2) * h);
    const boost = Math.log2(Math.max(partPx, 1) / (ZOOM_FIT * Math.min(w, h)));
    this.zoomBoost = Math.abs(boost) < 0.35 ? 0 : Math.max(-2, Math.min(4, boost));
  }

  // A DETAIL value at the detail in effect.
  knob(name) {
    const v = DETAIL[name];
    const d = this.effectiveDetail();
    const n = Math.min(v.length - 2, Math.floor((d - 1) / 2));
    return v[n] + ((v[n + 1] - v[n]) * (d - 1 - 2 * n)) / 2;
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
    // face's own edge, which is measured instead.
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

    // Auxiliary frames measurement the slanted faces themselves (their true lengths, holes in
    // them, the thickness between parallel ones): only edges lying in those faces count.
    const tolP = F.ext * 0.003;
    const onPlane = (p) => frame.planes.some((c) => Math.abs(p[c.k] - c.at) < tolP);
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
    // Edges of the primary frame lying only on faces of a tilted frame (the corners of a
    // leaning plate): owner is that frame's index. When that frame draws rows, it measures
    // them square to its faces, and the X/Y/Z rows leave them out (see draw).
    const nv = new THREE.Vector3();
    const owner = (l) =>
      frame.primary
        ? this.frames.findIndex((f) => !f.primary && l.normals.every((n) => f.axesLocal.some((d) => Math.abs(d.dot(nv.set(...n))) > 0.9998)))
        : -1;
    const stations = {};
    for (const [A, B] of [
      [i, j],
      [j, i],
    ]) {
      // The primary frame measurements the whole part (bounding box) plus features.
      // Auxiliary frames only span their features: their bounding box is just the
      // whole part seen at an angle.
      const list = frame.primary
        ? [
            { a: F.bbox.min.getComponent(A), b0: null, b1: null, w: 0, wall: true },
            { a: F.bbox.max.getComponent(A), b0: null, b1: null, w: 0, wall: true },
          ]
        : [];
      // w: how much this position matters: the length of the edges there relative to the
      // part (whether seen as a line or end-on, as profile corners in a side view), and holes.
      // wall: a face square to A meets the edge, so it marks a real position along A. The
      // other edge of a chamfer or bevel (the step, beside a narrow slanted face) counts
      // less and snaps to the real position next to it (see mergeStations).
      for (const l of lines) {
        if (l.axis !== A) {
          const len = Math.hypot(l.b[0] - l.a[0], l.b[1] - l.a[1], l.b[2] - l.a[2]) / F.ext;
          const narrow = l.bevel < BEVEL_MAIN * F.ext;
          const f = l.walls[A] ? 1 : Math.min(1, Math.max(BEVEL_MIN, l.bevel / (BEVEL_MAIN * F.ext)));
          list.push({
            a: l.a[A],
            b0: Math.min(l.a[B], l.b[B]),
            b1: Math.max(l.a[B], l.b[B]),
            w: (len + FEATURE_W) * f,
            owner: owner(l),
            p: l.a,
            kind: 'edge',
            wall: l.walls[A],
            snap: !l.walls[A] && narrow ? l.bevel : 0,
          });
        }
      }
      // Flat faces square to A, seen edge-on, where no straight edge marks them (a face
      // with a curved outline, like the side of a curved rib): visible if some vertex is.
      for (const pl of frame.primary ? F.planes : []) {
        if (pl.axis !== A) continue;
        const [b0, b1] = [pl.min[B], pl.max[B]];
        const step = Math.max(1, Math.floor(pl.pts.length / 60));
        if (!pl.pts.some((p, n) => n % step === 0 && visible(p))) continue;
        // an edge of it already there: it spans the whole face
        const edges = list.filter((s) => s.kind === 'edge' && s.wall && Math.abs(s.a - pl.at) < F.ext * 1e-3);
        edges.forEach((s) => {
          s.b0 = Math.min(s.b0, b0);
          s.b1 = Math.max(s.b1, b1);
        });
        if (!edges.length) list.push({ a: pl.at, b0, b1, w: (b1 - b0) / F.ext + FEATURE_W, kind: 'edge', wall: true, snap: 0, owner: -1 });
      }
      for (const c of circles) {
        if (c.axis === k) {
          list.push({ a: c.center[A], b0: c.center[B] - c.r, b1: c.center[B] + c.r, w: 0.6, kind: 'hole', wall: true });
        } else if (c.axis === B) {
          // Edge-on, seen as a line across A: its two ends.
          list.push({ a: c.center[A] - c.r, b0: c.center[B], b1: c.center[B], w: 0.2, wall: true });
          list.push({ a: c.center[A] + c.r, b0: c.center[B], b1: c.center[B], w: 0.2, wall: true });
        } else if (c.axis === A) {
          // Edge-on, seen as a line along B: its plane (e.g. the top of a peg).
          list.push({ a: c.center[A], b0: c.center[B] - c.r, b1: c.center[B] + c.r, w: 0.3, wall: true });
        }
      }
      // All candidates, unmerged: how close positions may be depends on the zoom (pickStations).
      stations[A] = list.sort((x, y) => x.a - y.a);
    }

    const data = {
      k,
      s,
      i,
      j,
      stations,
      // Callouts: the most repeated / largest few; radii tiny next to the part are noise.
      // Callout groups; how many are labelled depends on the detail in effect (pass 2).
      circles: groupCurves(circles.filter((c) => c.axis === k), i, j),
      arcs: groupCurves(arcs, i, j),
    };
    frame.views.set(key, data);
    return data;
  }

  // Angle marks for the current camera: major slanted faces (largest on screen first) whose
  // arc plane faces the camera well enough and whose foot or middle is not hidden. One per
  // orientation (both sides of a leaning plate give one). Only arcs within maxDeg of
  // face-on are drawn in this call, so they can be interleaved with the X/Y/Z rows, most
  // face-on first; state carries what was drawn between calls. Angles whose label would
  // sit on another label are left out. Returns an SVG group.
  drawAngles(projLocal, placed, record, color, bg, checks, state, maxDeg = 90) {
    const { overModel, crossesModel, boxesMeet, lineHitsLabel, crossesRows, placedLines } = checks;
    const viewer = this.viewer;
    const cam = viewer.camera;
    const model = viewer.model;
    const F = this.frames[0].features;
    const fwd = cam.getWorldDirection(new THREE.Vector3()).applyQuaternion(model.quaternion.clone().invert());
    const minPx = this.knob('angleMinPx');
    const maxCount = Math.round(this.knob('maxAngles'));
    const cosHide = Math.cos((ANGLE_VIEW_DEG * Math.PI) / 180);
    const cosFull = Math.cos(((ANGLE_VIEW_DEG - 10) * Math.PI) / 180);
    const cosBevel = Math.cos((BEVEL_ANGLE_DEG * Math.PI) / 180);
    const ray = new THREE.Raycaster();
    const visible = (pl) => {
      const w = model.localToWorld(pl.clone());
      const ndc = w.clone().project(cam);
      ray.setFromCamera(new THREE.Vector2(ndc.x, ndc.y), cam);
      const hit = ray.intersectObject(viewer.mesh, false)[0];
      return !hit || hit.distance >= ray.ray.origin.distanceTo(w) - F.ext * 0.01;
    };
    const s = (p) => projLocal(p.clone());
    const out = [];
    const { used } = state;
    const cosMax = Math.cos((Math.min(maxDeg + 1, 90) * Math.PI) / 180); // ties: angles first
    const cands = this.angleCands.slice().sort((a, b) => b.len * Math.abs(b.h.dot(fwd)) - a.len * Math.abs(a.h.dot(fwd)));
    for (const c of cands) {
      if (state.count >= maxCount) break;
      if (used.has(c.key) || state.tried.has(c)) continue;
      const facing = Math.abs(c.h.dot(fwd));
      if (facing < cosHide) continue;
      if (facing < cosMax) continue; // a later call, after more face-on rows
      state.tried.add(c);
      // Arc at the end of the face that is lower on screen (normally its foot), at the
      // end of the hinge line nearest the camera.
      const top = c.foot.clone().addScaledVector(c.f, c.len);
      const sTop = s(top);
      const sFoot = s(c.foot);
      const lenPx = Math.hypot(sTop.x - sFoot.x, sTop.y - sFoot.y);
      if (lenPx < minPx) continue; // too small at this zoom
      // chamfers and bevels: the main faces only, unless above detail 5 and wide enough on screen
      // (and seen within BEVEL_ANGLE_DEG of face-on: small marks seen obliquely are noise)
      if (c.len < BEVEL_MAIN * F.ext && (lenPx < this.bevelPx() || facing < cosBevel)) continue;
      const atTop = sTop.y > sFoot.y + 1;
      const sign = atTop ? -1 : 1;
      const [v0, v1] = c.ends[atTop ? 1 : 0];
      if (!isFinite(v0)) continue;
      const inset = (v1 - v0) * 0.03;
      const v = c.h.dot(fwd) > 0 ? v0 + inset : v1 - inset;
      const apex = (atTop ? top : c.foot).clone().addScaledVector(c.h, v);
      const f = c.f.clone().multiplyScalar(sign);
      const r = c.r.clone().multiplyScalar(sign);
      const lift = c.n.clone().multiplyScalar(F.ext * 0.003); // just off the face
      const mid = apex.clone().addScaledVector(f, c.len / 2);
      if (!visible(apex.clone().add(lift)) && !visible(mid.add(lift))) continue;

      const A = s(apex);
      if (A.x < 0 || A.y < 0 || A.x > window.innerWidth || A.y > window.innerHeight) continue;
      const g = f.clone().addScaledVector(r, -f.dot(r)).normalize();
      // radius from the less foreshortened of the arc plane's two directions
      const pxPer = (dir) => {
        const q = s(apex.clone().addScaledVector(dir, F.ext * 0.1));
        return Math.hypot(q.x - A.x, q.y - A.y) / (F.ext * 0.1);
      };
      const pxPerUnit = Math.max(pxPer(r), pxPer(g)) || 1;
      const R = Math.min((ANGLE_R * 1.2) / pxPerUnit, c.len * 0.45);
      const th = (c.deg * Math.PI) / 180;
      const at = (phi, rad) =>
        s(apex.clone().addScaledVector(r, rad * Math.cos(phi)).addScaledVector(g, rad * Math.sin(phi)));
      const pts = [];
      for (let m = 0; m <= 16; m++) pts.push(at((th * m) / 16, R));
      const opacity = facing >= cosFull ? 1 : (facing - cosHide) / (cosFull - cosHide);
      const refEnd = at(0, R * 1.35);
      const text = `${fmt(c.deg)}°`;
      const b = at(th / 2, R);
      const d = { x: b.x - A.x, y: b.y - A.y };
      const dl = Math.hypot(d.x, d.y) || 1;
      // label beyond the arc's middle, further out if that obscures a measurement placed before
      const spot = [14, 30, 46].map((t) => ({ x: b.x + (d.x / dl) * t, y: b.y + (d.y / dl) * t })).find(
        (q) => !boxesMeet({ x: q.x, y: q.y, hx: text.length * 3.5 + 3, hy: 9 })
      );
      if (!spot) continue;
      const tp = spot;
      const textBox = { x: tp.x, y: tp.y, hx: text.length * 3.5 + 3, hy: 9 };
      used.add(c.key);
      state.count++;
      out.push(
        `<g opacity="${opacity.toFixed(3)}">` +
          `<line x1="${A.x.toFixed(1)}" y1="${A.y.toFixed(1)}" x2="${refEnd.x.toFixed(1)}" y2="${refEnd.y.toFixed(1)}" stroke="${color}" stroke-width="0.6" stroke-dasharray="3 2"/>` +
          `<polyline points="${pts.map((q) => `${q.x.toFixed(1)},${q.y.toFixed(1)}`).join(' ')}" fill="none" stroke="${color}" stroke-width="0.9"/>` +
          `<text x="${tp.x.toFixed(1)}" y="${tp.y.toFixed(1)}" fill="${color}" text-anchor="middle" dominant-baseline="central" paint-order="stroke" stroke="${bg}" stroke-width="3">${text}</text>` +
          `</g>`
      );
      record.labels.push(text);
      record.angles.push(fmt(c.deg));

      // True length of the slanted face, as an aligned measurement beside its edge on the
      // outward side (else the other side); left out if it would sit on the part.
      const E = s(apex.clone().addScaledVector(f, c.len));
      const seg = Math.hypot(E.x - A.x, E.y - A.y);
      const lenText = fmt(c.len);
      const tw = lenText.length * CHAR_W + 6;
      const inView = (p) => p.x >= 0 && p.y >= 0 && p.x <= window.innerWidth && p.y <= window.innerHeight;
      // Placed after all the rows (see draw), unless a tilted frame's row along the face
      // gives this length.
      if (seg >= tw + 2 * ARROW + 8 && inView(E)) {
        state.slants.push({
          d: c.f,
          value: lenText,
          place: () => {
            const u = { x: (E.x - A.x) / seg, y: (E.y - A.y) / seg };
            const nq = s(apex.clone().addScaledVector(c.n, F.ext * 0.1));
            let perp = { x: -u.y, y: u.x };
            if (perp.x * (nq.x - A.x) + perp.y * (nq.y - A.y) < 0) perp = { x: -perp.x, y: -perp.y };
            // Clear of its own arc label if possible (further out if need be), else passing it
            // (they belong together).
            const tries = [[1, true, GAP], [-1, true, GAP], [1, true, GAP + ROW], [-1, true, GAP + ROW], [1, false, GAP], [-1, false, GAP]];
            const ownAt = placed.indexOf(textBox);
            for (const [sideSign, avoidOwn, gap] of tries) {
              if (!avoidOwn && placed.includes(textBox)) placed.splice(placed.indexOf(textBox), 1);
              const pd = { x: perp.x * sideSign, y: perp.y * sideSign };
              const off = (p, k) => ({ x: p.x + pd.x * k, y: p.y + pd.y * k });
              const a0 = off(A, gap);
              const b0 = off(E, gap);
              const midL = { x: (a0.x + b0.x) / 2, y: (a0.y + b0.y) / 2 };
              const box = { x: midL.x, y: midL.y, hx: Math.abs(u.x) * tw / 2 + Math.abs(u.y) * 7 + 2, hy: Math.abs(u.y) * tw / 2 + Math.abs(u.x) * 7 + 2 };
              if (overModel(midL, u, tw) || crossesModel(a0, b0)) continue;
              if (boxesMeet(box) || lineHitsLabel(a0, b0) || crossesRows(a0, b0)) continue; // would obscure other measurements
              if (ownAt >= 0 && !placed.includes(textBox)) placed.push(textBox);
              placed.push(box);
              placedLines.push([a0, b0]);
              record.dims.push({ axis: 'slant', from: 0, to: round(c.len), value: lenText });
              return (
                `<g opacity="${opacity.toFixed(3)}">` +
                line(off(A, EXT_GAP), off(A, gap + EXT_OVER), color, 0.6) +
                line(off(E, EXT_GAP), off(E, gap + EXT_OVER), color, 0.6) +
                line(a0, b0, color, 1) +
                arrow(b0, u, color) +
                arrow(a0, { x: -u.x, y: -u.y }, color) +
                label(midL, u, lenText, color, bg) +
                `</g>`
              );
            }
            if (ownAt >= 0 && !placed.includes(textBox)) placed.push(textBox);
            return '';
          },
        });
      }
      placed.push(textBox);
    }
    return out.join('');
  }

  // The region of the drawing plane (frame coordinate k = kc) inside the view, inset so rows
  // fit: {lo, hi} per frame axis, or null when the whole part is in view.
  viewWindow(frame, k, kc) {
    const viewer = this.viewer;
    const cam = viewer.camera;
    const F = frame.features;
    const inv = viewer.model.matrixWorld.clone().invert();
    const ray = new THREE.Raycaster();
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (const [x, y] of [
      [-1, -1],
      [1, -1],
      [-1, 1],
      [1, 1],
    ]) {
      ray.setFromCamera(new THREE.Vector2(x * (1 - VIEW_INSET), y * (1 - VIEW_INSET)), cam);
      const o = ray.ray.origin.clone().applyMatrix4(inv).applyMatrix3(frame.m);
      const d = ray.ray.direction.clone().transformDirection(inv).applyMatrix3(frame.m);
      if (Math.abs(d.getComponent(k)) < 1e-6) return null;
      const t = (kc - o.getComponent(k)) / d.getComponent(k);
      const p = o.addScaledVector(d, t);
      for (let c = 0; c < 3; c++) {
        lo[c] = Math.min(lo[c], p.getComponent(c));
        hi[c] = Math.max(hi[c], p.getComponent(c));
      }
    }
    const tol = F.ext * 1e-3;
    const inside = [0, 1, 2].every(
      (c) => c === k || (F.bbox.min.getComponent(c) >= lo[c] - tol && F.bbox.max.getComponent(c) <= hi[c] + tol)
    );
    return inside ? null : { lo, hi };
  }

  // The positions to measure along axis A for the current zoom. Off-screen features are
  // left out (the outermost features in view become the ends); the weight a position
  // needs scales with how much of the part is in view (zoomed in: finer detail; zoomed
  // out past the part: less). On-screen spacing is applied per band (see fitBand).
  pickStations(rawList, frame, A, B, win, pxPerUnit) {
    const F = frame.features;
    // Positions closer than MERGE_PX on screen (at most MIN_STEP of the part) are one:
    // zoomed in, close features come apart.
    const tol = Math.max(F.ext * 1e-4, Math.min(F.ext * MIN_STEP, MERGE_PX / (pxPerUnit || 1)));
    const mid = F.bbox.min.getComponent(A) + F.bbox.max.getComponent(A);
    // Above detail 5, chamfer steps wide enough on screen stay where they are.
    const bevelPx = this.bevelPx();
    const copy = rawList.map((s) => (s.snap && s.snap * (pxPerUnit || 0) >= bevelPx ? { ...s, snap: 0 } : { ...s }));
    const raw = mergeStations(copy, tol, frame.primary, F.ext * BAND_GAP, mid / 2);
    // Mirror-image positions (about the middle of the part) count alike, so symmetric
    // features are measured on both sides or neither.
    if (frame.primary && raw.length > 2) {
      for (const s of raw) {
        const m = raw.find((t) => t.kind === s.kind && Math.abs(t.a - (mid - s.a)) <= tol);
        if (m && m !== s) s.w = m.w = Math.max(s.w, m.w);
      }
    }
    let list = raw;
    let ends = frame.primary; // bbox ends present and in view
    let span = F.ext;
    if (win) {
      const bLo = (s) => (s.b0 === null ? F.bbox.min.getComponent(B) : s.b0);
      const bHi = (s) => (s.b1 === null ? F.bbox.max.getComponent(B) : s.b1);
      list = raw.filter((s) => s.a >= win.lo[A] && s.a <= win.hi[A] && bHi(s) >= win.lo[B] && bLo(s) <= win.hi[B]);
      ends = frame.primary && list.length >= 2 && list[0] === raw[0] && list[list.length - 1] === raw[raw.length - 1];
      span = Math.min(win.hi[A] - win.lo[A], F.ext);
    }
    // Zoomed in on part of the model: weights count against what is in view.
    const scale = span / F.ext;
    const minW = this.knob(frame.primary ? 'minWeight' : 'minWeightAux') * scale;
    let st = selectStations(list, ends, minW, AUX_END_WEIGHT * scale);
    if (!ends && win && st.length >= 2) {
      // ends that are features, not the outline: give them ranges for extension lines
      st = st.map((s) => (s.b0 === null ? { ...s, b0: F.bbox.min.getComponent(B), b1: F.bbox.max.getComponent(B) } : s));
    }
    st.tol = tol;
    return st;
  }

  // Screen mask of the model from the current camera (quarter resolution), to keep
  // measurement text off the part. Returns (screen point) -> true when over the model.
  modelMask(w, h) {
    const viewer = this.viewer;
    const r = viewer.renderer;
    const W = Math.max(1, Math.round(w / MASK_SCALE));
    const H = Math.max(1, Math.round(h / MASK_SCALE));
    const material = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(viewer.mesh.geometry, material);
    mesh.matrixAutoUpdate = false;
    this.syncMesh();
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

  // The mesh's world matrix, also while it is hidden ("Mesh" off takes it out of the model,
  // so the renderer stops updating it): the masks and ray tests below use it.
  syncMesh() {
    const mesh = this.viewer.mesh;
    if (mesh.parent) {
      mesh.updateWorldMatrix(true, false);
    } else {
      this.viewer.model.updateWorldMatrix(true, false);
      mesh.updateMatrix();
      mesh.matrixWorld.multiplyMatrices(this.viewer.model.matrixWorld, mesh.matrix);
    }
  }

  // Measurements show whether or not the mesh is (points or wireframe only, or nothing).
  update() {
    const viewer = this.viewer;
    if (!this.params.enabled || !viewer.mesh || !viewer.model) {
      this.hide();
      return;
    }
    this.syncMesh();
    if (this.stale) this.analyse();
    if (!this.frames.length) {
      this.hide();
      return;
    }
    const cam = viewer.camera;
    this.updateZoomBoost();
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
    // (tilted frames first on ties: where they draw, the X/Y/Z rows leave their corners out)
    shown.sort((a, b) => Math.round((a.angle - b.angle) * 1000) || b.fi - a.fi);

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

    // Each direction is measured once, by the most face-on view that contains it.
    // Slanted directions within CLAIM_DEG of one already measured are skipped too:
    // two nearly parallel rows only overlap.
    const claimed = [];
    const list = shown.map((v) => {
      const data = this.viewData(v.frame, v.k, v.s);
      // (tilted frames: the axis with more positions first, so a chain of thicknesses and
      // gaps comes before a single length)
      const order = v.frame.primary ? [data.i, data.j] : [data.i, data.j].sort((x, y) => data.stations[y].length - data.stations[x].length);
      const axes = order.filter((A) => {
        if (data.stations[A].length < 2) return false; // nothing to measure: claims nothing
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

    const record = { view: '', views: [], dims: [], labels: [], angles: [], shed: [], detail: +this.effectiveDetail().toFixed(2) };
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

    // Keep measurement text off the part: a label that would sit on the model sheds its row.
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
    const placedLines = []; // X/Y/Z measurement lines: slanted rows may not cross them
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
    // ---- angles: arcs at the foot of the major slanted faces, in 3D. Interleaved with the
    // rows below by how face-on they are, so measurements seen full on win the space.
    const angleState = { used: new Set(), tried: new Set(), count: 0, slants: [] };
    const auxDirs = []; // directions measured by tilted-frame rows so far
    const auxDrawn = []; // positions measured by tilted-frame rows: { fi, A, at: [...] }
    const angleChecks = { overModel, crossesModel, boxesMeet, lineHitsLabel, crossesRows, placedLines };
    const drawAnglesUpTo = (deg) => dimsOut.push(this.drawAngles(projLocal, placed, record, color, bg, angleChecks, angleState, deg));

    // ---- pass 1: measurement rows ----
    for (const view of list) {
      const { frame, data, axes } = view;
      drawAnglesUpTo(view.angle);
      const F = frame.features;
      const { k, i, j } = data;
      const center = F.bbox.getCenter(new THREE.Vector3());
      // frame point -> screen px
      const proj = (p) => projLocal(tmp.set(p[0], p[1], p[2]).applyMatrix3(frame.inv));
      const out = [];
      const fi = view.fi;
      record.views.push(frame.primary ? this.viewName(k, view.s) : `F${fi}${'xyz'[k]}`);

      // Measurements lie in the bounding-box face nearest the camera.
      const kc = view.s > 0 ? F.bbox.max.getComponent(k) : F.bbox.min.getComponent(k);
      // The part of the drawing plane in view (null if the whole part is in view).
      const win = this.viewWindow(frame, k, kc);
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

      for (const A of axes) {
        const B = A === i ? j : i;
        const pxPerA = lenOf[A] / F.ext;
        // corners of tilted plates whose position across both of their frame's tilted axes
        // that frame's rows measured are left out
        const measured = (s) => {
          const f = this.frames[s.owner];
          const v = new THREE.Vector3(...s.p).applyMatrix3(f.m);
          return [1, 2].every((k) =>
            auxDrawn.some((r) => r.fi === s.owner && r.A === k && r.at.some((x) => Math.abs(x - v.getComponent(k)) < f.features.ext * 1e-3))
          );
        };
        const cands = data.stations[A].filter((s) => !(s.owner >= 0 && measured(s)));
        let st = this.pickStations(cands, frame, A, B, win, pxPerA);
        const inView = (p, m = 0) => p.x >= m && p.y >= m && p.x <= w - m && p.y <= h - m;
        if (win) {
          // Zoomed in: only features with some part on screen (the window is the box around
          // the view in this frame, larger than the view when the frame is turned).
          const tol = st.tol;
          st = st.filter((s) => {
            const lo = Math.max(s.b0 === null ? win.lo[B] : s.b0, win.lo[B]);
            const hi = Math.min(s.b1 === null ? win.hi[B] : s.b1, win.hi[B]);
            for (let n = 0; n <= 8; n++) if (inView(proj(pt(A, s.a, B, lo + ((hi - lo) * n) / 8)))) return true;
            return false;
          });
          st.tol = tol;
        }
        // Skip axes that are too foreshortened to read, or have nothing to measurement.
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
        // Zoomed in: rows go along the edge of the view, not the off-screen outline.
        if (win) {
          bMin = Math.max(bMin, win.lo[B]);
          bMax = Math.min(bMax, win.hi[B]);
          // and on screen between the chain's ends, with room for the rows outside them
          let vLo = Infinity;
          let vHi = -Infinity;
          for (let n = 0; n <= 60; n++) {
            const b = win.lo[B] + ((win.hi[B] - win.lo[B]) * n) / 60;
            if (inView(proj(pt(A, st[0].a, B, b)), 10) && inView(proj(pt(A, st[st.length - 1].a, B, b)), 10)) {
              vLo = Math.min(vLo, b);
              vHi = Math.max(vHi, b);
            }
          }
          if (vLo <= vHi) {
            const room = Math.min((GAP + 2 * ROW) / (lenOf[B] / F.ext), (vHi - vLo) / 2);
            bMin = Math.min(Math.max(bMin, vLo + room), vHi - room);
            bMax = Math.max(Math.min(bMax, vHi - room), vLo + room);
          }
        }
        const aMid = (st[0].a + st[st.length - 1].a) / 2;
        const sMin = proj(pt(A, aMid, B, bMin));
        const sMax = proj(pt(A, aMid, B, bMax));
        // Primary: horizontal measurements below the part, vertical ones to its left.
        // Auxiliary (slanted) ones go above / to the right, clear of those.
        let useMax;
        if (frame.primary) {
          useMax = A === H ? sMax.y > sMin.y : sMax.x < sMin.x;
        } else {
          // Slanted measurements go on whichever side keeps the extension lines short;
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
        const chainOK = view.angle <= this.knob(frame.primary ? 'chainDeg' : 'auxChainDeg');
        const step = F.ext * 0.1;
        // Row placement on one side of the part. Offsets are laid out in model units along
        // B (outward), sized from the pixel scale at the edge, so that the drawing stays
        // consistent in perspective.
        // at: a row across the features at B = at instead (a thickness or gap measured where
        // it is open), stacked towards +B.
        const layoutFor = (useMax, far = false, at = null) => {
          const side = at !== null ? at : useMax ? bMax : bMin;
          const outward = useMax ? 1 : -1;
          const q0 = proj(pt(A, aMid, B, side));
          const q1 = proj(pt(A, aMid, B, side + outward * step));
          const pxPerUnit = Math.hypot(q1.x - q0.x, q1.y - q0.y) / step || 1;
          const o0 = unit({ x: q1.x - q0.x, y: q1.y - q0.y });
          const bAt = (b, px) => b + (outward * px) / pxPerUnit;
          // far: start beyond the X/Y/Z rows (slanted rows below or left of the part).
          const gap = at !== null ? 0 : far ? GAP + 2 * ROW + 10 : GAP;
          const rowPoint = (a, row, extra = 0) => proj(pt(A, a, B, bAt(side, gap + row * ROW + extra)));
          return { useMax, side, o0, bAt, gap, rowPoint, across: at !== null };
        };
        // Tilted frames: the Bs across the features where a row crosses the least of the part
        // (on screen between its ends) with short extension lines, best first.
        const openRow = () => {
          let lo = Math.min(...st.map((s) => (s.b0 === null ? Infinity : s.b0)));
          let hi = Math.max(...st.map((s) => (s.b1 === null ? -Infinity : s.b1)));
          if (win) {
            lo = Math.max(lo, win.lo[B]);
            hi = Math.min(hi, win.hi[B]);
          }
          if (!(lo < hi)) return [];
          const found = [];
          for (let n = 1; n < 24; n++) {
            const b = lo + ((hi - lo) * n) / 24;
            const p0 = proj(pt(A, st[0].a, B, b));
            const p1 = proj(pt(A, st[st.length - 1].a, B, b));
            if (!inView(p0, 10) || !inView(p1, 10)) continue;
            let over = 0;
            for (let m = 1; m < 30; m++) if (mask({ x: p0.x + ((p1.x - p0.x) * m) / 30, y: p0.y + ((p1.y - p0.y) * m) / 30 })) over++;
            // and short extension lines: near where the features are
            const extPx = st.reduce((sum, s) => sum + (s.b0 === null ? 0 : Math.max(0, s.b0 - b, b - s.b1)), 0) * (lenOf[B] / F.ext);
            const score = over + extPx / 20;
            if (over <= 12) found.push({ b, score });
          }
          // the best three, apart from each other
          const picks = [];
          for (const f of found.sort((x, y) => x.score - y.score)) {
            if (picks.length < 3 && picks.every((q) => Math.abs(q - f.b) > (2 * (hi - lo)) / 24)) picks.push(f.b);
          }
          return picks;
        };
        const note = (p) => {
          if (!frame.primary) topLimit = Math.min(topLimit, p.y - 8);
        };

        // The rows for this axis; chain = false gives the overall measurement only.
        // hits counts labels that would sit on the part.
        // dropped: stations left out because their labels would obscure other measurements.
        // clash lists the interior stations next to a label that meets another label.
        const build = (chain, L, dropped = new Set()) => {
          const { useMax, side, o0, bAt, rowPoint, across } = L;
          const o = [];
          const dims = [];
          const marks = [];
          const boxes = [];
          const segs = [];
          const clash = [];
          let hits = 0;
          let blocks = 0; // labels that obscure others with no position left to drop
          // Features in different parts of the part (separate bands across B) get
          // separate chains, nearest the part first; the overall size goes outside.
          const same = st.tol;
          // Each band is fitted to the on-screen spacing on its own; then the strongest
          // bands (by the weight left in them) are kept, in their order across the part.
          const all = (chain ? bandsOf(st.slice(1, -1), useMax, F.ext * BAND_GAP) : [])
            .map((band) =>
              band.filter(
                (s, n) =>
                  !dropped.has(s) &&
                  Math.abs(s.a - st[0].a) > same &&
                  Math.abs(s.a - st[st.length - 1].a) > same &&
                  (n === 0 || s.a - band[n - 1].a > same)
              )
            )
            .map((band) => fitBand(band, st[0].a, st[st.length - 1].a, this.knob('minSpacingPx') / pxPerA))
            .filter((band) => band.length);
          const weight = (band) => band.reduce((sum, s) => sum + s.w, 0);
          const keep = new Set(all.slice().sort((x, y) => weight(y) - weight(x)).slice(0, Math.max(1, Math.round(this.knob('maxBands')))));
          const bands = all.filter((band) => keep.has(band));
          const overallRow = bands.length;
          const rowOf = new Map();
          bands.forEach((band, bi) => band.forEach((s) => rowOf.set(s, bi)));
          st.forEach((s, idx) => {
            const isEnd = idx === 0 || idx === st.length - 1;
            if (!isEnd && !rowOf.has(s)) return;
            const row = isEnd ? overallRow : rowOf.get(s);
            let nearB = s.b0 === null ? side : useMax ? s.b1 : s.b0;
            // zoomed in: a feature running out of view on the row side starts its extension line at the view edge
            if (win) nearB = Math.min(Math.max(nearB, win.lo[B]), win.hi[B]);
            const rowB = bAt(side, L.gap + row * ROW);
            if (across && s.b0 !== null && rowB >= s.b0 && rowB <= s.b1) {
              marks.push(rowPoint(s.a, row)); // the feature itself reaches the row
              return;
            }
            if (across && s.b0 !== null) nearB = rowB < s.b0 ? s.b0 : s.b1; // from its nearer end
            const from = proj(pt(A, s.a, B, across ? nearB : bAt(nearB, EXT_GAP)));
            const to = rowPoint(s.a, row, across ? 0 : EXT_OVER);
            o.push(line(from, to, color, 0.6));
            // slanted rows: extension lines that run back across the part make it unreadable
            if (!frame.primary && ((!across && crossesModel(from, to, true)) || Math.hypot(to.x - from.x, to.y - from.y) > this.knob('extMax') * Math.min(w, h))) hits++;
            marks.push(to);
          });
          const segment = (a0, a1, row, stagger, near = []) => {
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
            const clear = (m) => {
              const bx = boxOf(m, along, tw);
              const hit = (b) => Math.abs(bx.x - b.x) < bx.hx + b.hx && Math.abs(bx.y - b.y) < bx.hy + b.hy;
              return !boxes.some(hit) && !boxesMeet(bx);
            };
            if (len < tw + 2 * ARROW) {
              // Too short for its text: beside the line (alternating sides), else beyond
              // either end, wherever it obscures nothing.
              const beyond = tw / 2 + 2 * ARROW + 2;
              const spots = [
                add(mid, o0, stagger ? 10 : -10),
                add(mid, o0, stagger ? -10 : 10),
                add(p1, u, beyond),
                add(p0, u, -beyond),
              ];
              mid = spots.find((m) => clear(m) && !overModel(m, along, tw)) || spots[0];
            } else if (!clear(mid)) {
              // On another label: slide along its own line, between the arrows.
              const room = (len - tw) / 2 - ARROW;
              const slid = [0.25, -0.25, 0.5, -0.5, 0.75, -0.75, 1, -1].map((f) => add(mid, u, f * room)).find(clear);
              if (slid) mid = slid;
            }
            o.push(label(mid, along, text, color, bg));
            // (zoomed in, X/Y/Z rows run along the view edge, over the part, and a tilted row
            // across the features has its labels by the thin parts it measures: allowed; a
            // row across the features runs over those parts in any case)
            if (!(win && (frame.primary || across)) && (overModel(mid, along, tw) || (!across && crossesModel(p0, p1)))) hits++;
            if (mid.x < tw / 2 || mid.y < 8 || mid.x > w - tw / 2 || mid.y > h - 8) blocks++; // label off screen
            const box = boxOf(mid, along, tw);
            // A label on another label (this axis or one drawn before) or a line through a
            // label: drop a neighbouring position, or the row if there is none.
            const meets = (b) => Math.abs(box.x - b.x) < box.hx + b.hx && Math.abs(box.y - b.y) < box.hy + b.hy;
            const mine = boxes.filter(meets);
            const obscures = mine.length > 0 || boxesMeet(box) || lineHitsLabel(p0, p1);
            // either label of a clashing pair may give way
            const giving = [...near, ...mine.flatMap((b) => b.near)];
            if (obscures && giving.length) clash.push(...giving);
            else if (obscures) blocks++;
            if (!frame.primary && crossesRows(p0, p1)) hits++;
            segs.push([p0, p1]);
            boxes.push({ ...box, near });
            marks.push(mid);
            dims.push({
              axis: frame.primary ? 'XYZ'[A] : `F${fi}${'xyz'[A]}`,
              from: round(a0),
              to: round(a1),
              value: text,
            });
          };
          bands.forEach((band, bi) => {
            const seq = [st[0], ...band, st[st.length - 1]];
            for (let n = 0; n + 1 < seq.length; n++) {
              segment(seq[n].a, seq[n + 1].a, bi, n % 2 === 1, [seq[n], seq[n + 1]].filter((s) => band.includes(s)));
            }
          });
          segment(st[0].a, st[st.length - 1].a, overallRow, true);
          return { o, dims, marks, boxes, segs, hits, blocks, clash, bands, overallRow };
        };
        // Build, dropping the weakest position next to a clashing label until none clash.
        // Positions of equal weight in its band go with it, so a regular pattern (or a
        // mirror pair) stays whole or is left out as a whole.
        const buildClear = (chain, L) => {
          const dropped = new Set();
          for (;;) {
            const b = build(chain, L, dropped);
            if (!b.clash.length) return b;
            const weak = b.clash.reduce((x, y) => (y.w < x.w ? y : x));
            const band = b.bands.find((bd) => bd.includes(weak)) || [weak];
            band.filter((s) => Math.abs(s.w - weak.w) <= 1e-6 * Math.max(1, weak.w)).forEach((s) => dropped.add(s));
          }
        };
        // Try the full chain, then the overall size only; slanted rows also try the other
        // side of the part. Nothing fits: shed this axis.
        const open = frame.primary ? [] : openRow();
        const layouts = frame.primary
          ? [layoutFor(useMax)]
          : [
              ...open.map((b) => layoutFor(true, false, b)),
              layoutFor(useMax),
              layoutFor(useMax, true),
              layoutFor(!useMax),
              layoutFor(!useMax, true),
            ];
        let built = null;
        // Most detail keeps rows whose labels sit on the part; measurements that would
        // obscure each other are left out at every detail level.
        const keepAll = this.detail() >= 5;
        // Tilted frames: the chain or nothing (their overall alone, e.g. from the front of a lip to
        // the back of a support, says little); a single length (a slanted face) is fine.
        const chains = st.length <= 2 ? [false] : !frame.primary ? (chainOK ? [true] : []) : chainOK ? [true, false] : [false];
        for (const chain of chains) {
          for (const cand of layouts) {
            const b = buildClear(chain, cand);
            if ((!b.hits || keepAll) && !b.blocks && (frame.primary || !chain || b.bands.length)) {
              built = b;
              break;
            }
          }
          if (built) break;
        }
        if (!built) {
          record.shed.push(frame.primary ? 'XYZ'[A] : `F${fi}${'xyz'[A]}`);
          continue;
        }
        out.push(...built.o);
        record.dims.push(...built.dims);
        built.marks.forEach(note);
        placed.push(...built.boxes);
        if (frame.primary) placedLines.push(...built.segs);
        else {
          auxDrawn.push({ fi, A, at: built.dims.flatMap((x) => [x.from, x.to]) });
          auxDirs.push({ d: frame.axesLocal[A], values: built.dims.map((x) => x.value) });
        }
      }
      dimsOut.push(`<g opacity="${view.opacity.toFixed(3)}">${out.join('')}</g>`);
    }
    drawAnglesUpTo(90);
    for (const sl of angleState.slants) {
      if (auxDirs.some((r) => Math.abs(r.d.dot(sl.d)) > 0.9998 && r.values.includes(sl.value))) continue;
      dimsOut.push(sl.place());
    }

    // ---- pass 2: Ø/R callouts, stacked in rows above the part and any top-side dims.
    // Groups alternate between the top-right and top-left members; each leader runs at
    // 45 degrees from that member up to its row.
    const corners = [unit({ x: 1, y: -1 }), unit({ x: -1, y: -1 })];
    const onScreen = (p) => p.x >= 0 && p.y >= 0 && p.x <= w && p.y <= h;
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
        const tooLong = Math.hypot(p1.x - anchor.x, p1.y - anchor.y) > this.knob('leaderMax') * Math.min(w, h);
        const offScreen = right ? p2.x + text.length * CHAR_W + 6 > w : p2.x - text.length * CHAR_W - 6 < 0;
        const tw = text.length * CHAR_W;
        const tbox = { x: p2.x + (right ? 1 : -1) * (3 + tw / 2), y: p2.y, hx: tw / 2 + 2, hy: 7 }; // rows are 16 px apart
        // Leaders across the part or over other measurements are shed at any detail; most
        // detail only allows longer leaders. Hole callouts always stay.
        const obscures = crossesModel(anchor, p1, true) || mask(p2) || boxesMeet(tbox) || lineHitsLabel(anchor, p1) || crossesRows(anchor, p1);
        if (offScreen || (canShed && (obscures || (this.detail() < 5 && tooLong)))) {
          record.shed.push(text);
          return false;
        }
        rowsUsed[sideNo]++;
        placed.push(tbox);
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
      const F2 = frame.features;
      const holeGroups = rankGroups(data.circles.slice(), Math.round(this.knob('holeGroups')));
      const arcGroups = rankGroups(
        data.arcs.filter((g) => g.r >= this.knob('minRadius') * F2.ext),
        Math.round(this.knob('arcGroups'))
      );
      for (const g of holeGroups) {
        const members = g.members.filter((c) => !drawn.has(localId(c)) && onScreen(proj(c.center)));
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
      for (const g of arcGroups) {
        const members = g.members.filter((c) => !drawn.has(localId(c)) && onScreen(proj(c.mid)));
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
// Close positions merge only when their extents across the axis meet (within bandGap):
// features in different parts of the model stay apart, for separate chains. Positions in
// the same plane always merge when of the same kind (edges with edges, holes with holes).
// Merged stations keep the position of a wall edge (a face square to the axis), else of
// the heaviest edge, else the one further from mid (so mirror images merge alike).
// Chamfer steps (snap > 0: the edge beside a narrow slanted face with no face square to the
// axis) first move to the nearest wall position within that face's width.
function mergeStations(list, tol, bboxEnds, bandGap = Infinity, mid = 0) {
  const same = tol / 6; // the same position (same plane): always one station
  const meets = (p, s) => p.b0 === null || s.b0 === null || (s.b0 <= p.b1 + bandGap && p.b0 <= s.b1 + bandGap);
  for (const s of list) {
    if (!s.snap) continue;
    let to = null;
    for (const t of list) {
      if (t.wall && Math.abs(t.a - s.a) <= s.snap * 1.01 && meets(t, s) && (!to || Math.abs(t.a - s.a) < Math.abs(to.a - s.a))) to = t;
    }
    if (to) s.a = to.a;
  }
  list.sort((x, y) => x.a - y.a);
  const out = [];
  const better = (s, last) =>
    s.wall !== last.top.wall
      ? s.wall
      : Math.abs(s.w - last.top.w) > 1e-6 * Math.max(s.w, last.top.w)
        ? s.w > last.top.w
        : Math.abs(s.a - mid) > Math.abs(last.a - mid);
  for (const s of list) {
    let last = null;
    for (let n = out.length - 1; n >= 0 && s.a - out[n].a <= tol; n--) {
      if ((s.a - out[n].a <= same && s.kind === out[n].kind) || meets(out[n], s)) {
        last = out[n];
        break;
      }
    }
    if (last) {
      if (bboxEnds && s.b0 === null) {
        last.a = s.a; // the bounding-box end is the position to keep
        last.pinned = true;
      } else if (!last.pinned && better(s, last)) {
        last.a = s.a;
        last.top = s;
      }
      last.w += s.w;
      if (s.b0 !== null) {
        last.b0 = last.b0 === null ? s.b0 : Math.min(last.b0, s.b0);
        last.b1 = last.b1 === null ? s.b1 : Math.max(last.b1, s.b1);
      }
    } else {
      out.push({ ...s, top: s, pinned: bboxEnds && s.b0 === null });
    }
  }
  if (bboxEnds && out.length) {
    out[0].b0 = out[0].b1 = null;
    out[out.length - 1].b0 = out[out.length - 1].b1 = null;
  }
  return out;
}

// Keep the positions worth measuring (stations are sorted and merged): every position
// whose weight (visible edge length there, plus FEATURE_W per feature, so edges lining up
// in one plane add up; holes) reaches minW (see DETAIL). There is no cap on how many: a row of
// slots or ribs is measured in full. Primary frames always keep the bounding-box ends.
// Auxiliary frames need two qualifying positions; their ends may reach out to weaker
// features (a short edge at the tip of a slanted support) so the overall length isn't cut.
const AUX_END_WEIGHT = 0.05;

function selectStations(st, primary, minW, endW = AUX_END_WEIGHT) {
  if (st.length < 2) {
    return st;
  }
  let ends = [st[0], st[st.length - 1]];
  if (!primary) {
    // (a bounding-box end in view always counts: the part's outline)
    const outline = (s) => s.b0 === null;
    if (st.filter((s) => s.w >= minW || outline(s)).length < 2) {
      return [];
    }
    const reach = st.filter((s) => s.w >= endW || outline(s));
    ends = [reach[0], reach[reach.length - 1]];
  }
  const picked = st.filter((s) => s === ends[0] || s === ends[1] || (s.a > ends[0].a && s.a < ends[1].a && s.w >= minW));
  picked.sort((x, y) => x.a - y.a);
  return picked;
}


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

// Angle candidates: each flat slanted face, measured against the nearest axis-aligned
// plane (the angle between the face and that plane, e.g. 25 for a back leaning 25 degrees
// off vertical). The arc is drawn at the foot of the face, in the plane square to the
// hinge line (where the face would meet the reference plane), from the reference plane
// (r) up to the face (f). Parallel faces share a key.
function angleCandidates(slopes) {
  const out = [];
  for (const g of slopes) {
    const n = new THREE.Vector3(...g.n);
    let ref = 0;
    for (let a = 1; a < 3; a++) if (Math.abs(n.getComponent(a)) > Math.abs(n.getComponent(ref))) ref = a;
    const e = AXES[ref];
    const h = n.clone().cross(e);
    if (h.length() < 1e-3) continue;
    h.normalize();
    const fDir = h.clone().cross(n).normalize();
    const r = h.clone().cross(e).normalize();
    if (r.dot(fDir) < 0) r.negate();
    const deg = (Math.acos(Math.min(1, Math.abs(n.getComponent(ref)))) * 180) / Math.PI;
    if (deg < 0.5) continue;
    let uMin = Infinity;
    let uMax = -Infinity;
    const p = new THREE.Vector3();
    for (const q of g.pts) {
      const u = p.set(...q).dot(fDir);
      uMin = Math.min(uMin, u);
      uMax = Math.max(uMax, u);
    }
    // orient f up the face from its foot: the foot is the end nearer the reference plane
    const len = uMax - uMin;
    // hinge-line extent at each end of the face (foot: uMin, top: uMax)
    const ends = [
      [Infinity, -Infinity],
      [Infinity, -Infinity],
    ];
    for (const q of g.pts) {
      p.set(...q);
      const u = p.dot(fDir);
      const end = u < uMin + 0.05 * len ? ends[0] : u > uMax - 0.05 * len ? ends[1] : null;
      if (end) {
        const v = p.dot(h);
        end[0] = Math.min(end[0], v);
        end[1] = Math.max(end[1], v);
      }
    }
    const p0 = new THREE.Vector3(...g.pts[0]);
    const foot = p0.clone().addScaledVector(fDir, uMin - p0.dot(fDir)).addScaledVector(h, -p0.dot(h));
    const key = [n.x, n.y, n.z].map((c) => Math.round(Math.abs(c) * 100)).join(',');
    out.push({ deg, n, h, f: fDir, r, foot, ends, len, area: g.area, key });
  }
  return out;
}
// Group stations into bands by their extent across the measurement axis (b0..b1):
// overlapping or close extents share a band. Bands are ordered nearest the measurement
// side first; each is sorted along the axis.
function bandsOf(stations, useMax, gap) {
  const items = stations.filter((s) => s.b0 !== null).sort((x, y) => x.b0 - y.b0);
  const bands = [];
  for (const s of items) {
    const last = bands[bands.length - 1];
    if (last && s.b0 <= last.hi + gap) {
      last.members.push(s);
      last.hi = Math.max(last.hi, s.b1);
    } else {
      bands.push({ lo: s.b0, hi: s.b1, members: [s] });
    }
  }
  if (useMax) bands.reverse();
  return bands.map((b) => b.members.sort((x, y) => x.a - y.a));
}
// A band's chain must keep its positions at least gap apart (on screen) from each other
// and from the chain ends. While two are too close, the weaker of the closest pair goes;
// on a tie, every position of that weight goes (a regular pattern stays whole or goes
// as a whole).
function fitBand(band, a0, a1, gap) {
  let b = band.slice();
  for (;;) {
    const seq = [{ a: a0, end: true }, ...b, { a: a1, end: true }];
    let worst = null;
    for (let n = 1; n < seq.length; n++) {
      const d = seq[n].a - seq[n - 1].a;
      if (d < gap && (!worst || d < worst.d)) worst = { d, p: seq[n - 1], q: seq[n] };
    }
    if (!worst) return b;
    const { p, q } = worst;
    let drop;
    if (p.end) drop = q;
    else if (q.end) drop = p;
    else if (Math.abs(p.w - q.w) > 0.05 * Math.max(p.w, q.w)) drop = p.w < q.w ? p : q;
    else {
      const w = p.w;
      b = b.filter((s) => Math.abs(s.w - w) > 0.05 * w);
      continue;
    }
    if (drop.end) return b; // cannot happen: two ends
    b = b.filter((s) => s !== drop);
  }
}