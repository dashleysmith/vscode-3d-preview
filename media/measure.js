import * as THREE from 'three';

// Point-to-point measuring for the 3D viewer.
//
// Picked points are stored in the model group's local frame, i.e. the file's own
// coordinate system, so the reported dX/dY/dZ match the source tool (OpenSCAD etc.)
// regardless of the "Up axis" rotation applied for display.

const DRAG_THRESHOLD_PX = 5; // pointer travel that turns a click into a camera drag
const SNAP_RADIUS_PX = 12; // max screen distance for snapping to a triangle vertex
const COLOR_FREE = 0xffa000;
const COLOR_SNAPPED = 0x00e5ff;
const COLOR_LINE = 0xffe066;

function overlayMaterial(color) {
  return {
    color,
    depthTest: false,
    depthWrite: false,
    fog: false,
    transparent: true,
  };
}

export class Measure {
  constructor(viewer) {
    this.viewer = viewer;
    this.params = viewer.params.measure;
    this.items = []; // { a, b, objects: [], label }
    this.pending = null; // { point, marker }
    this.raycaster = new THREE.Raycaster();
    this.downPos = null;

    this.group = new THREE.Group();
    this.group.name = 'measurements';
    this.group.renderOrder = 999;
    viewer.model.add(this.group);

    // DOM overlay: per-measurement labels + a readout panel.
    this.layer = document.createElement('div');
    this.layer.id = 'measureLayer';
    document.body.appendChild(this.layer);

    this.readout = document.createElement('div');
    this.readout.id = 'measureReadout';
    document.body.appendChild(this.readout);

    const canvas = viewer.renderer.domElement;
    canvas.addEventListener('pointerdown', (e) => {
      this.downPos = e.button === 0 ? { x: e.clientX, y: e.clientY } : null;
    });
    canvas.addEventListener('pointerup', (e) => {
      if (!this.params.enabled || e.button !== 0 || this.downPos === null) {
        return;
      }
      const moved = Math.hypot(e.clientX - this.downPos.x, e.clientY - this.downPos.y);
      this.downPos = null;
      if (moved <= DRAG_THRESHOLD_PX) {
        this.pick(e.clientX, e.clientY);
      }
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        this.cancelPending();
      } else if (e.key === 'Backspace' || e.key === 'Delete') {
        this.undo();
      }
    });

    this.rebuildScale();
    this.setEnabled(this.params.enabled);
  }

  // Marker size follows the model size so markers are visible but not huge.
  rebuildScale() {
    const size = this.viewer.localBBox().getSize(new THREE.Vector3());
    this.markerRadius = Math.max(size.x, size.y, size.z) * 0.006;
  }

  setEnabled(enabled) {
    this.params.enabled = enabled;
    this.viewer.renderer.domElement.style.cursor = enabled ? 'crosshair' : '';
    if (!enabled) {
      this.cancelPending();
    }
    this.updateReadout();
  }

  // --- picking ------------------------------------------------------------

  pick(clientX, clientY) {
    const viewer = this.viewer;
    const mesh = viewer.mesh;
    if (!mesh || !mesh.parent) {
      return; // only measure against visible triangles
    }

    const rect = viewer.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1
    );
    this.raycaster.setFromCamera(ndc, viewer.camera);
    const hits = this.raycaster.intersectObject(mesh, false);
    if (hits.length === 0) {
      return;
    }
    const hit = hits[0];

    let worldPoint = hit.point.clone();
    let snapped = false;
    if (this.params.snap && hit.face) {
      const v = this.nearestVertex(mesh, hit.face, clientX - rect.left, clientY - rect.top, rect);
      if (v) {
        worldPoint = v;
        snapped = true;
      }
    }

    this.addPoint(viewer.model.worldToLocal(worldPoint), snapped);
  }

  // Closest corner of the hit triangle on screen, if within SNAP_RADIUS_PX.
  nearestVertex(mesh, face, px, py, rect) {
    const pos = mesh.geometry.getAttribute('position');
    let best = null;
    let bestDist = SNAP_RADIUS_PX;
    for (const idx of [face.a, face.b, face.c]) {
      const world = mesh.localToWorld(new THREE.Vector3().fromBufferAttribute(pos, idx));
      const s = world.clone().project(this.viewer.camera);
      const sx = ((s.x + 1) / 2) * rect.width;
      const sy = ((1 - s.y) / 2) * rect.height;
      const d = Math.hypot(sx - px, sy - py);
      if (d <= bestDist) {
        bestDist = d;
        best = world;
      }
    }
    return best;
  }

  // --- measurements ---------------------------------------------------------

  makeMarker(point, snapped) {
    const marker = new THREE.Mesh(
      new THREE.SphereGeometry(this.markerRadius, 16, 12),
      new THREE.MeshBasicMaterial(overlayMaterial(snapped ? COLOR_SNAPPED : COLOR_FREE))
    );
    marker.position.copy(point);
    marker.renderOrder = 999;
    this.group.add(marker);
    return marker;
  }

  addPoint(point, snapped) {
    const marker = this.makeMarker(point, snapped);
    if (this.pending === null) {
      this.pending = { point, marker };
      this.updateReadout();
      return;
    }

    const a = this.pending.point;
    const b = point;
    const line = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([a, b]),
      new THREE.LineBasicMaterial(overlayMaterial(COLOR_LINE))
    );
    line.renderOrder = 999;
    this.group.add(line);

    const label = document.createElement('div');
    label.className = 'measureLabel';
    this.layer.appendChild(label);

    const item = { a, b, objects: [this.pending.marker, marker, line], label };
    this.items.push(item);
    this.pending = null;

    const n = this.items.length;
    label.innerHTML = `<b>#${n}</b> ${this.fmt(a.distanceTo(b))}`;
    this.updateReadout();
  }

  disposeObject(obj) {
    this.group.remove(obj);
    obj.geometry.dispose();
    obj.material.dispose();
  }

  cancelPending() {
    if (this.pending) {
      this.disposeObject(this.pending.marker);
      this.pending = null;
      this.updateReadout();
    }
  }

  undo() {
    if (this.pending) {
      this.cancelPending();
      return;
    }
    const item = this.items.pop();
    if (item) {
      item.objects.forEach((o) => this.disposeObject(o));
      item.label.remove();
      this.updateReadout();
    }
  }

  clear() {
    this.cancelPending();
    while (this.items.length) {
      this.undo();
    }
  }

  // --- display --------------------------------------------------------------

  fmt(value) {
    const unit = this.params.unit ? ' ' + this.params.unit : '';
    return value.toFixed(2) + unit;
  }

  updateReadout() {
    const lines = [];
    if (this.params.showSize) {
      const s = this.viewer.localBBox().getSize(new THREE.Vector3());
      lines.push(
        `<div class="row"><b>Size</b> X ${s.x.toFixed(2)} × Y ${s.y.toFixed(2)} × Z ${s.z.toFixed(2)}${
          this.params.unit ? ' ' + this.params.unit : ''
        }</div>`
      );
    }
    this.items.forEach((item, i) => {
      const d = item.b.clone().sub(item.a);
      lines.push(
        `<div class="row"><b>#${i + 1}</b> ${this.fmt(item.a.distanceTo(item.b))}` +
          `<span class="dim">  dX ${Math.abs(d.x).toFixed(2)}  dY ${Math.abs(d.y).toFixed(2)}  dZ ${Math.abs(d.z).toFixed(2)}</span></div>`
      );
    });
    if (this.params.enabled) {
      lines.push(
        `<div class="hint">${
          this.pending ? 'Click the second point' : 'Click two points on the mesh'
        } · Esc cancel · Backspace undo</div>`
      );
    }
    this.readout.innerHTML = lines.join('');
    this.readout.style.display = lines.length ? 'block' : 'none';
  }

  // Called every frame: keep labels attached to their segment midpoints.
  updateLabels() {
    if (this.items.length === 0) {
      return;
    }
    const viewer = this.viewer;
    const rect = viewer.renderer.domElement.getBoundingClientRect();
    for (const item of this.items) {
      const mid = item.a.clone().add(item.b).multiplyScalar(0.5);
      const s = viewer.model.localToWorld(mid).project(viewer.camera);
      if (s.z > 1 || s.z < -1) {
        item.label.style.display = 'none';
        continue;
      }
      item.label.style.display = 'block';
      item.label.style.left = `${rect.left + ((s.x + 1) / 2) * rect.width}px`;
      item.label.style.top = `${rect.top + ((1 - s.y) / 2) * rect.height}px`;
    }
  }
}
