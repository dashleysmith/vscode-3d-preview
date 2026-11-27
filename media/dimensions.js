import * as THREE from 'three';
import { AXES, extractFeatures, otherAxes } from './features.js';

// Blueprint-style dimensions drawn as an SVG overlay.
//
// Each of the three axis views (front/back, left/right, top/bottom; whichever side faces
// the camera) is drawn unless the camera sees it nearly edge-on, so around 45 degrees two
// or three views show at once. Each axis is dimensioned once, by the most face-on view.
// For each view direction, features hidden behind other geometry are dropped using a
// depth render of the mesh along that axis (computed once per direction, cached).
// Values are in file units, measured in the model's own (local) coordinate system.

const FULL_DEG = 50; // a view is fully opaque up to this angle from its axis
const HIDE_DEG = 68; // and gone from this angle (edge-on is 90)
// Ø/R callouts and centre marks only from views this close to face-on: at steeper angles
// the features they point at may be hidden from the actual camera.
const CALLOUT_DEG = 25;
const DEPTH_RES = 1024; // depth-render resolution along the longer side
const MAX_CHAIN = 14; // more stations than this: show the overall dimension only
const GAP = 18; // px from the part outline to the first dimension line
const ROW = 26; // px between dimension rows
const EXT_GAP = 3; // px gap between feature and extension line
const EXT_OVER = 5; // px extension line overshoot past the dimension line
const ARROW = 7;
const FONT = 11;
const CHAR_W = 6.4;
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
    this.features = null;
    this.views = new Map();
    this.lastKey = '';
    this.last = null; // what was drawn last frame (for tests / debugging)

    this.svg = document.createElementNS(SVGNS, 'svg');
    this.svg.id = 'dimensionLayer';
    document.body.appendChild(this.svg);
  }

  // (Re)analyse the current mesh. Call after loading a model.
  rebuild() {
    const mesh = this.viewer.mesh;
    this.views.clear();
    this.lastKey = '';
    this.features = mesh ? extractFeatures(mesh.geometry) : null;
  }

  invalidate() {
    this.lastKey = '';
  }

  // --- per-direction analysis -------------------------------------------------------

  // Depth render of the mesh looking along -s*axis k (camera on the s side).
  makeVisibility(k, s) {
    const F = this.features;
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
    scene.add(new THREE.Mesh(this.viewer.mesh.geometry, material));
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
    return (p) => {
      v.set(p[0], p[1], p[2]).project(cam);
      const x = Math.floor(((v.x + 1) / 2) * W);
      const y = Math.floor(((v.y + 1) / 2) * H);
      const depth = dist - s * (p[k] - center.getComponent(k));
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx >= 0 && yy >= 0 && xx < W && yy < H && buf[(yy * W + xx) * 4] * far < depth - tol) {
            return false;
          }
        }
      }
      return true;
    };
  }

  viewData(k, s) {
    const key = `${k}${s}`;
    if (this.views.has(key)) {
      return this.views.get(key);
    }
    const F = this.features;
    const visible = this.makeVisibility(k, s);
    const near = (a, b) => (s * a[k] >= s * b[k] ? a : b);
    const lerp = (a, b, t) => [0, 1, 2].map((c) => a[c] + (b[c] - a[c]) * t);
    const fraction = (pts) => pts.filter(visible).length / pts.length;

    const lines = F.lines.filter((l) =>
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
    const tol = Math.max(0.005, F.ext * 1e-5);
    const stations = {};
    for (const [A, B] of [
      [i, j],
      [j, i],
    ]) {
      const list = [
        { a: F.bbox.min.getComponent(A), b0: null, b1: null },
        { a: F.bbox.max.getComponent(A), b0: null, b1: null },
      ];
      for (const l of lines) {
        if (l.axis !== A) {
          list.push({ a: l.a[A], b0: Math.min(l.a[B], l.b[B]), b1: Math.max(l.a[B], l.b[B]) });
        }
      }
      for (const c of circles) {
        if (c.axis === k) {
          list.push({ a: c.center[A], b0: c.center[B] - c.r, b1: c.center[B] + c.r });
        } else if (c.axis === B) {
          // Edge-on, seen as a line across A: its two ends.
          list.push({ a: c.center[A] - c.r, b0: c.center[B], b1: c.center[B] });
          list.push({ a: c.center[A] + c.r, b0: c.center[B], b1: c.center[B] });
        } else if (c.axis === A) {
          // Edge-on, seen as a line along B: its plane (e.g. the top of a peg).
          list.push({ a: c.center[A], b0: c.center[B] - c.r, b1: c.center[B] + c.r });
        }
      }
      stations[A] = mergeStations(list, tol);
    }

    const data = {
      k,
      s,
      i,
      j,
      stations,
      circles: groupCurves(
        circles.filter((c) => c.axis === k),
        i,
        j
      ),
      arcs: groupCurves(arcs, i, j),
    };
    this.views.set(key, data);
    return data;
  }

  // --- per-frame drawing -------------------------------------------------------------

  update() {
    const viewer = this.viewer;
    if (!this.params.enabled || !this.features || !viewer.mesh || !viewer.mesh.parent) {
      this.hide();
      return;
    }
    const cam = viewer.camera;
    const toLocal = viewer.model.quaternion.clone().invert();
    const fwd = cam.getWorldDirection(new THREE.Vector3()).applyQuaternion(toLocal);

    // Every axis view that is not close to edge-on, most face-on first.
    const shown = [];
    for (let k = 0; k < 3; k++) {
      const f = fwd.getComponent(k);
      const angle = (Math.acos(Math.min(1, Math.abs(f))) * 180) / Math.PI;
      if (angle < HIDE_DEG) {
        const opacity = angle <= FULL_DEG ? 1 : 1 - (angle - FULL_DEG) / (HIDE_DEG - FULL_DEG);
        shown.push({ k, s: f < 0 ? 1 : -1, angle, opacity });
      }
    }
    if (shown.length === 0) {
      this.hide();
      return;
    }
    shown.sort((a, b) => a.angle - b.angle);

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

    // Each axis is dimensioned once, by the most face-on view that contains it.
    const claimed = new Set();
    const list = shown.map((v) => {
      const data = this.viewData(v.k, v.s);
      const axes = [data.i, data.j].filter((A) => !claimed.has(A));
      axes.forEach((A) => claimed.add(A));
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
    const F = this.features;
    const cam = viewer.camera;
    const model = viewer.model;
    const center = F.bbox.getCenter(new THREE.Vector3());
    const tmp = new THREE.Vector3();
    const color = this.params.color;
    const bg = viewer.params.backgroundColor;

    // local point -> screen px
    const proj = (p) => {
      tmp.set(p[0], p[1], p[2]);
      model.localToWorld(tmp).project(cam);
      return { x: ((tmp.x + 1) / 2) * w, y: ((1 - tmp.y) / 2) * h };
    };
    const add = (p, d, t) => ({ x: p.x + d.x * t, y: p.y + d.y * t });
    const unit = (d) => {
      const l = Math.hypot(d.x, d.y) || 1;
      return { x: d.x / l, y: d.y / l };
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

    // Callout rows above the whole part, shared by all views drawn this frame.
    let bbTop = Infinity;
    for (let n = 0; n < 8; n++) {
      const p = [n & 1 ? F.bbox.max.x : F.bbox.min.x, n & 2 ? F.bbox.max.y : F.bbox.min.y, n & 4 ? F.bbox.max.z : F.bbox.min.z];
      bbTop = Math.min(bbTop, proj(p).y);
    }
    const corners = [unit({ x: 1, y: -1 }), unit({ x: -1, y: -1 })];
    const rowsUsed = [0, 0];
    let groupNo = 0;

    const record = { view: '', views: [], dims: [], labels: [] };
    if (list[0].angle <= 10) {
      record.view = this.viewName(list[0].k, list[0].s);
    }
    const all = [];

    for (const view of list) {
      const { data, axes } = view;
      const { k, i, j } = data;
      // Dimensions lie in the bounding-box face nearest the camera.
      const kc = view.s > 0 ? F.bbox.max.getComponent(k) : F.bbox.min.getComponent(k);
      const out = [];
      record.views.push(this.viewName(k, view.s));

      const pt = (A, a, B, b) => {
        const p = [0, 0, 0];
        p[k] = kc;
        p[A] = a;
        p[B] = b;
        return p;
      };
      const H = Math.abs(unit(rawDir(i)).x) >= Math.abs(unit(rawDir(j)).x) ? i : j;

      for (const A of axes) {
        const B = A === i ? j : i;
        // Skip axes that are too foreshortened to read.
        if (lenOf[A] < 0.3 * maxLen || lenOf[B] < 0.15 * maxLen) {
          continue;
        }
        const along = unit(rawDir(A));
        const bMin = F.bbox.min.getComponent(B);
        const bMax = F.bbox.max.getComponent(B);
        const aMid = center.getComponent(A);
        const sMin = proj(pt(A, aMid, B, bMin));
        const sMax = proj(pt(A, aMid, B, bMax));
        // Horizontal dimensions go below the part, vertical ones to its left.
        const useMax = A === H ? sMax.y > sMin.y : sMax.x < sMin.x;
        const side = useMax ? bMax : bMin;
        const o = unit(
          useMax ? { x: sMax.x - sMin.x, y: sMax.y - sMin.y } : { x: sMin.x - sMax.x, y: sMin.y - sMax.y }
        );

        const st = data.stations[A];
        const chain = st.length > 2 && st.length <= MAX_CHAIN;
        const overallRow = chain ? 1 : 0;
        // Offsets are laid out in model units along B (outward), sized from the pixel
        // scale at the part's edge, so that the drawing stays consistent in perspective.
        const outward = useMax ? 1 : -1;
        const pxPerUnit =
          Math.hypot(
            ...(() => {
              const q = proj(pt(A, aMid, B, side + outward * F.ext * 0.1));
              const p = proj(pt(A, aMid, B, side));
              return [q.x - p.x, q.y - p.y];
            })()
          ) /
            (F.ext * 0.1) || 1;
        const bAt = (b, px) => b + (outward * px) / pxPerUnit;
        const rowPoint = (a, row, extra = 0) => proj(pt(A, a, B, bAt(side, GAP + row * ROW + extra)));

        // extension lines
        st.forEach((s, idx) => {
          const isEnd = idx === 0 || idx === st.length - 1;
          const row = isEnd ? overallRow : 0;
          const nearB = s.b0 === null ? side : useMax ? s.b1 : s.b0;
          const from = proj(pt(A, s.a, B, bAt(nearB, EXT_GAP)));
          const to = rowPoint(s.a, row, EXT_OVER);
          out.push(line(from, to, color, 0.6));
        });

        const segment = (a0, a1, row, stagger) => {
          const p0 = rowPoint(a0, row);
          const p1 = rowPoint(a1, row);
          const len = Math.hypot(p1.x - p0.x, p1.y - p0.y);
          const text = fmt(a1 - a0);
          const tw = text.length * CHAR_W + 6;
          out.push(line(p0, p1, color, 1));
          const u = unit({ x: p1.x - p0.x, y: p1.y - p0.y });
          const inside = len >= 2 * ARROW + 4;
          out.push(arrow(p1, inside ? u : { x: -u.x, y: -u.y }, color));
          out.push(arrow(p0, inside ? { x: -u.x, y: -u.y } : u, color));
          if (!inside) {
            out.push(line(add(p0, u, -2 * ARROW), add(p1, u, 2 * ARROW), color, 1));
          }
          let mid = { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 };
          if (len < tw + 2 * ARROW) {
            mid = add(mid, o, stagger ? 10 : -10);
          }
          out.push(label(mid, along, text, color, bg));
          record.dims.push({ axis: 'XYZ'[A], from: round(a0), to: round(a1), value: text });
        };

        if (chain) {
          for (let n = 0; n + 1 < st.length; n++) {
            segment(st[n].a, st[n + 1].a, 0, n % 2 === 1);
          }
        }
        segment(st[0].a, st[st.length - 1].a, overallRow, true);
      }

      // Diameters and radii: callouts stacked in rows above the part (dimension rows
      // sit below and to the left). Groups alternate between the top-right and top-left
      // members; each leader runs at 45 degrees from that member up to its row.
      const leader = (anchor, sideNo, text) => {
        const dir = corners[sideNo];
        const right = sideNo === 0;
        const yRow = bbTop - 16 - 16 * rowsUsed[sideNo]++;
        const p1 = add(anchor, dir, Math.max(12, (anchor.y - yRow) / -dir.y));
        const p2 = { x: p1.x + (right ? 10 : -10), y: p1.y };
        out.push(line(p1, anchor, color, 0.8));
        out.push(line(p1, p2, color, 0.8));
        out.push(arrow(anchor, { x: -dir.x, y: -dir.y }, color));
        out.push(
          `<text x="${p2.x + (right ? 3 : -3)}" y="${p2.y}" fill="${color}" text-anchor="${
            right ? 'start' : 'end'
          }" dominant-baseline="central" paint-order="stroke" stroke="${bg}" stroke-width="3">${text}</text>`
        );
        record.labels.push(text);
      };
      const best = (members, score) => members.reduce((m, c) => (score(c) > score(m) ? c : m));
      const callouts = view.angle <= CALLOUT_DEG;
      for (const g of callouts ? data.circles : []) {
        for (const c of g.members) {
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
        const rep = best(g.members, (c) => c._s.x * dir.x + c._s.y * dir.y);
        leader(add(rep._s, dir, rep._rs), sideNo, `${g.count > 1 ? g.count + '× ' : ''}Ø${fmt(2 * g.r)}`);
      }
      for (const g of callouts ? data.arcs : []) {
        const sideNo = groupNo++ % 2;
        const dir = corners[sideNo];
        const rep = best(g.members, (c) => {
          const p = proj(c.mid);
          return p.x * dir.x + p.y * dir.y;
        });
        leader(proj(rep.mid), sideNo, `${g.count > 1 ? g.count + '× ' : ''}R${fmt(g.r)}`);
      }

      all.push(`<g opacity="${view.opacity.toFixed(3)}">${out.join('')}</g>`);
    }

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

function mergeStations(list, tol) {
  list.sort((x, y) => x.a - y.a);
  const out = [];
  for (const s of list) {
    const last = out[out.length - 1];
    if (last && s.a - last.a <= tol) {
      if (s.b0 !== null) {
        last.b0 = last.b0 === null ? s.b0 : Math.min(last.b0, s.b0);
        last.b1 = last.b1 === null ? s.b1 : Math.max(last.b1, s.b1);
      }
      if (last.b0 === null && s.b0 === null) {
        continue;
      }
    } else {
      out.push({ ...s });
    }
  }
  // Bounding-box ends keep "null" ranges, meaning: start at the outline.
  out[0].b0 = out[0].b1 = null;
  out[out.length - 1].b0 = out[out.length - 1].b1 = null;
  return out;
}

// Group curves by radius, after dropping ones that coincide in this projection
// (e.g. the top and bottom rim of the same hole).
function groupCurves(curves, i, j) {
  const seen = new Set();
  const groups = new Map();
  for (const c of curves) {
    const id = [c.center[i], c.center[j], c.r].map((v) => Math.round(v * 100)).join(',');
    if (seen.has(id)) continue;
    seen.add(id);
    const rk = Math.round(c.r * 100);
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
