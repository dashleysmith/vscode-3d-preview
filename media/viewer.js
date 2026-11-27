import * as THREE from 'three';
import { GUI } from './three/libs/lil-gui.module.min.js';
import { OrbitControls } from './three/controls/OrbitControls.js';
import { TrackballControls } from './three/controls/TrackballControls.js';
import { LineMaterial } from './three/lines/LineMaterial.js';
import { Line2 } from './three/lines/Line2.js';
import { WireframeGeometry2 } from './three/lines/WireframeGeometry2.js';
import Stats from './three/libs/stats.module.js';
import * as BufferGeometryUtils from './three/utils/BufferGeometryUtils.js';
import * as utils from './utils.js';
import { Measurements } from './measurements.js';

// Largest on-screen point size (in pixels) when size attenuation is disabled.
// The point size slider is mapped onto [0, MAX_POINT_PIXEL_SIZE] in that mode.
const MAX_POINT_PIXEL_SIZE = 30;

// Rotation that brings the file's up axis to three.js' +Y. Each entry is a pure
// rotation, so handedness is preserved and no mirroring is introduced.
const UP_AXIS_ROTATIONS = {
  '+X': new THREE.Euler(0, 0, Math.PI / 2),
  '-X': new THREE.Euler(0, 0, -Math.PI / 2),
  '+Y': new THREE.Euler(0, 0, 0),
  '-Y': new THREE.Euler(Math.PI, 0, 0),
  '+Z': new THREE.Euler(-Math.PI / 2, 0, 0),
  '-Z': new THREE.Euler(Math.PI / 2, 0, 0),
};

// Standard views in world space (Y up, after the up-axis rotation): direction from the
// target to the camera, and screen-up. With upAxis "+Z" they match OpenSCAD / scadkit's
// render.ps1 views (front looks along file +Y, top looks down file -Z with +Y up).
const ISO_DIR = [
  Math.sin((25 * Math.PI) / 180) * Math.cos((35 * Math.PI) / 180),
  Math.sin((35 * Math.PI) / 180),
  Math.cos((25 * Math.PI) / 180) * Math.cos((35 * Math.PI) / 180),
];
const VIEWS = {
  front: { dir: [0, 0, 1], up: [0, 1, 0] },
  back: { dir: [0, 0, -1], up: [0, 1, 0] },
  right: { dir: [1, 0, 0], up: [0, 1, 0] },
  left: { dir: [-1, 0, 0], up: [0, 1, 0] },
  top: { dir: [0, 1, 0], up: [0, 0, -1] },
  bottom: { dir: [0, -1, 0], up: [0, 0, 1] },
  iso: { dir: ISO_DIR, up: [0, 1, 0] },
};

class Viewer {
  controls;
  points;
  mesh;
  wireframe;
  axis;
  lastTime;

  constructor() {
    this.gui = null;
    this.gridHelper = null;
    this.axesHelper = null;
    this.monochrome = false;

    // Parameters
    this.params = JSON.parse(
      document.getElementById('vscode-3dviewer-data').getAttribute('data-settings')
    );
    this.params.gridHelper = {
      size: 2000,
      unit: 1,
    };
    this.params.measurements = {
      enabled: this.params.showMeasurements === true,
      color: this.params.measurementColor || '#4fc3f7',
      detail: Math.min(5, Math.max(1, Number(this.params.measurementDetail) || 3)),
    };
    this.measurements = null;
    this.params.projection =
      this.params.projection === 'orthographic' ? 'orthographic' : 'perspective';

    // Three JS instances
    this.renderer = new THREE.WebGLRenderer({
      alpha: true,
      antialias: true,
    });
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    document.body.appendChild(this.renderer.domElement);

    // Stats
    this.stats = new Stats();
    this.stats.showPanel(0);
    document.body.appendChild(this.stats.dom);

    // Scene
    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(this.params.backgroundColor, this.params.fogDensity);
    this.scene.background = new THREE.Color(this.params.backgroundColor);

    const light = new THREE.HemisphereLight(0x888888, 0x333333, 1.0);
    this.scene.add(light);

    // All loaded objects (points, mesh, wireframe) live in this group, so that the
    // file's coordinate system can be re-oriented by rotating the group alone.
    // Camera and grid helper stay in world space.
    this.model = new THREE.Group();
    this.model.name = 'model';
    this.scene.add(this.model);

    // Cameras: one of each projection; this.camera is the active one.
    this.perspCamera = new THREE.PerspectiveCamera(
      45.0,
      window.innerWidth / window.innerHeight,
      0.1,
      5000.0
    );
    // Negative near plane: zooming an orthographic camera never moves it, so nothing
    // in front of it should be clipped.
    this.orthoCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, -5000.0, 5000.0);
    this.camera = this.perspCamera;

    // Key light attached to the camera, so that it follows the view direction and
    // vertical surfaces stay shaded no matter how the model is rotated.
    // Position is camera-local: slightly above and to the right of the viewpoint.
    this.cameraLight = new THREE.DirectionalLight(0xffffff, this.params.lightIntensity);
    this.cameraLight.position.set(0.5, 1.0, 1.0);
    this.camera.add(this.cameraLight);
    this.camera.add(this.cameraLight.target); // target at the camera origin
    this.scene.add(this.camera);

    // check extension
    this.setMesh(this.params.fileToLoad);

    // Messages from the extension (hot reload when the file changes on disk)
    window.addEventListener('message', (e) => {
      if (e.data && e.data.type === 'modelRefresh') {
        this.reloadMesh();
      }
    });
  }

  mainloop() {
    this.stats.begin();
    requestAnimationFrame(this.mainloop.bind(this));
    if (!this.snapDragging) {
      this.controls.update();
    }
    this.fadeGrid();
    this.renderer.render(this.scene, this.camera);
    if (this.measurements) {
      this.measurements.update();
    }
    this.stats.end();
  }

  // Orthographic views: the grid fades out as the camera turns edge-on to it (in a front
  // or side view it would collapse into a band of lines across the model). Gone within
  // 5 degrees of edge-on, full from 30 degrees. Perspective views keep it as is.
  fadeGrid() {
    const g = this.gridHelper;
    if (!g) return;
    let opacity = 1;
    if (this.camera.isOrthographicCamera) {
      const dir = this.camera.getWorldDirection(new THREE.Vector3());
      const elev = (Math.asin(Math.min(1, Math.abs(dir.y))) * 180) / Math.PI;
      opacity = Math.min(1, Math.max(0, (elev - 5) / 25));
    }
    const mats = Array.isArray(g.material) ? g.material : [g.material];
    for (const m of mats) {
      m.transparent = opacity < 1;
      m.opacity = opacity;
    }
    g.visible = opacity > 0.01;
  }

  // Bounding box of the loaded data in the file's own coordinate system.
  localBBox() {
    this.points.geometry.computeBoundingBox();
    return this.points.geometry.boundingBox;
  }

  // Bounding box of the loaded data in world space, i.e. after the up-axis rotation.
  worldBBox() {
    this.model.updateMatrixWorld(true);
    return new THREE.Box3().setFromObject(this.points);
  }

  // Rotate the model group so that the file's up axis points to +Y. The rotation is
  // taken about the model's bounding-box centre, so the model stays where it is and
  // only its orientation changes. The camera is intentionally left untouched.
  applyUpAxis() {
    const rotation = UP_AXIS_ROTATIONS[this.params.upAxis] || UP_AXIS_ROTATIONS['+Y'];
    const center = utils.getBBoxCenter(this.localBBox());
    this.model.rotation.copy(rotation);
    this.model.position.copy(center).sub(center.clone().applyEuler(rotation));
    this.model.updateMatrixWorld(true);
  }

  updateHelpers() {
    // Remove current helpers
    if (this.gridHelper !== null) {
      this.scene.remove(this.gridHelper);
    }

    if (this.axesHelper !== null) {
      this.model.remove(this.axesHelper);
    }

    // Grid helper: lives in world space so that it always reads as the floor,
    // whatever up axis the file uses.
    if (this.params.showGridHelper) {
      const worldBox = this.worldBBox();
      const center = utils.getBBoxCenter(worldBox);
      const extent = utils.getBBoxMaxExtent(worldBox);

      const size = this.params.gridHelper.size;
      const unit = this.params.gridHelper.unit;
      const divisions = size / unit;
      if (
        this.gridHelper === null ||
        this.gridHelper.size !== size ||
        this.gridHelper.divisions !== divisions
      ) {
        const colorCenterLine = new THREE.Color('#888888');
        const colorGrid = new THREE.Color('#888888');
        this.gridHelper = new THREE.GridHelper(size, divisions, colorCenterLine, colorGrid);
        this.gridHelper.material.linewidth = 10;
        this.gridHelper.name = 'gridHelper';
      }
      this.gridHelper.position.set(
        center.x - extent * 0.5,
        center.y - extent * 0.5,
        center.z - extent * 0.5
      );

      this.scene.add(this.gridHelper);
    }

    // Axes helper: child of the model group, so it shows the axes of the file's
    // own coordinate system and follows the up-axis rotation.
    if (this.params.showAxesHelper) {
      const localBox = this.localBBox();
      const center = utils.getBBoxCenter(localBox);
      const extent = utils.getBBoxMaxExtent(localBox);

      if (this.axesHelper === null) {
        this.axesHelper = new THREE.AxesHelper(extent);
        this.axesHelper.material.linewidth = 10;
        this.axesHelper.name = 'axesHelper';
      }
      this.axesHelper.position.set(
        center.x - extent * 0.5,
        center.y - extent * 0.5,
        center.z - extent * 0.5
      );

      this.model.add(this.axesHelper);
    }
  }

  updateRender() {
    // Fog
    this.scene.fog = new THREE.FogExp2(this.params.backgroundColor, this.params.fogDensity);
    this.scene.background = new THREE.Color(this.params.backgroundColor);

    // Light
    this.cameraLight.intensity = this.params.lightIntensity;

    // Points
    if (this.points.material.sizeAttenuation !== this.params.pointSizeAttenuation) {
      // sizeAttenuation is a shader define, so the material must be recompiled.
      this.points.material.sizeAttenuation = this.params.pointSizeAttenuation;
      this.points.material.needsUpdate = true;
    }

    if (!this.params.showPoints) {
      this.points.material.size = 0;
    } else if (this.params.pointSizeAttenuation) {
      // World-space size: points shrink with distance.
      this.points.material.size = this.params.pointSize;
    } else {
      // Screen-space size: points stay visible at any distance.
      this.points.material.size =
        (this.params.pointSize / this.params.pointMaxSize) * MAX_POINT_PIXEL_SIZE;
    }

    if (this.monochrome) {
      this.points.material.color = new THREE.Color(this.params.pointColor);
    }

    // Mesh
    if (this.mesh) {
      if (this.mesh.material.flatShading !== this.params.flatShading) {
        // flatShading is a shader define, so the material must be recompiled.
        this.mesh.material.flatShading = this.params.flatShading;
        this.mesh.material.needsUpdate = true;
      }

      this.model.remove(this.mesh);
      if (this.params.showMesh) {
        this.model.add(this.mesh);
      }
    }

    // Wireframe
    if (this.wireframe) {
      this.wireframe.material.color = new THREE.Color(this.params.wireframeColor);
      this.wireframe.material.linewidth = this.params.wireframeWidth;

      this.model.remove(this.wireframe);
      if (this.params.showWireframe) {
        this.model.add(this.wireframe);
      }
    }
  }

  // Orthographic frustum showing halfHeight world units above and below the centre.
  setOrthoFrustum(halfHeight) {
    const aspect = window.innerWidth / window.innerHeight;
    const cam = this.orthoCamera;
    cam.top = halfHeight;
    cam.bottom = -halfHeight;
    cam.left = -halfHeight * aspect;
    cam.right = halfHeight * aspect;
    cam.updateProjectionMatrix();
  }

  // Highlight the button of the projection in use.
  markProjection() {
    for (const [mode, b] of Object.entries(this.projectionButtons || {})) {
      const on = mode === this.params.projection;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    }
  }

  // Switch between perspective and orthographic, keeping the view: same position,
  // orientation and target, with the visible height at the target preserved.
  setProjection(mode) {
    const from = this.camera;
    const to = mode === 'orthographic' ? this.orthoCamera : this.perspCamera;
    this.params.projection = to === this.orthoCamera ? 'orthographic' : 'perspective';
    this.markProjection();
    if (from === to) {
      return;
    }
    const target = this.controls
      ? this.controls.target.clone()
      : utils.getBBoxCenter(this.worldBBox());
    const tanHalfFov = Math.tan(THREE.MathUtils.degToRad(this.perspCamera.fov / 2));
    const offset = from.position.clone().sub(target);
    const dist = offset.length() || 1;

    if (to.isOrthographicCamera) {
      to.zoom = 1;
      this.setOrthoFrustum(dist * tanHalfFov);
      to.position.copy(from.position);
    } else {
      const halfHeight = from.top / from.zoom;
      to.position.copy(target).addScaledVector(offset.normalize(), halfHeight / tanHalfFov);
    }
    to.up.copy(from.up);
    to.quaternion.copy(from.quaternion);

    to.add(this.cameraLight);
    to.add(this.cameraLight.target);
    this.scene.remove(from);
    this.scene.add(to);
    this.camera = to;
    this.setupControls();
  }

  // Jump to a standard view (front/back/left/right/top/bottom/iso), framing the model.
  setView(name) {
    const view = VIEWS[name];
    if (!view || !this.controls) {
      return;
    }
    const box = this.worldBBox();
    const center = utils.getBBoxCenter(box);
    const radius = box.getSize(new THREE.Vector3()).length() / 2 || 1;
    const dir = new THREE.Vector3(...view.dir).normalize();
    const up = new THREE.Vector3(...view.up);
    const cam = this.camera;

    let dist;
    if (cam.isOrthographicCamera) {
      dist = radius * 4;
      cam.zoom = 1;
      // Leave room around the part for measurement lines.
      this.setOrthoFrustum(radius * 1.3);
    } else {
      dist = (radius * 1.3) / Math.sin(THREE.MathUtils.degToRad(cam.fov / 2));
    }
    this.controls.target.copy(center);
    this.orientCamera(dir, up, dist);
  }

  // Turn to a standard view about the current target, keeping the distance and zoom.
  turnToView(name) {
    const view = VIEWS[name];
    if (!view || !this.controls) {
      return;
    }
    const dist = this.camera.position.distanceTo(this.controls.target) || 1;
    this.orientCamera(new THREE.Vector3(...view.dir).normalize(), new THREE.Vector3(...view.up), dist);
  }

  // Frame the whole part again (as the view buttons used to), keeping the direction.
  resetZoom() {
    if (!this.controls) {
      return;
    }
    const cam = this.camera;
    const box = this.worldBBox();
    const center = utils.getBBoxCenter(box);
    const radius = box.getSize(new THREE.Vector3()).length() / 2 || 1;
    const dir = cam.position.clone().sub(this.controls.target).normalize();
    let dist;
    if (cam.isOrthographicCamera) {
      dist = radius * 4;
      cam.zoom = 1;
      this.setOrthoFrustum(radius * 1.3);
    } else {
      dist = (radius * 1.3) / Math.sin(THREE.MathUtils.degToRad(cam.fov / 2));
    }
    this.controls.target.copy(center);
    cam.position.copy(center).addScaledVector(dir, dist);
    cam.lookAt(center);
    this.controls.update();
  }

  // Put the camera at `dist` from the controls' target along world direction `dir`
  // (target -> camera), with `up` pointing up on screen.
  orientCamera(dir, up, dist) {
    const cam = this.camera;
    const target = this.controls.target;
    cam.position.copy(target).addScaledVector(dir, dist);
    if (this.params.cameraControls === 'orbit') {
      // OrbitControls always keeps world +Y up. For top/bottom views, nudge the camera
      // off the pole so that the requested screen-up results.
      cam.up.set(0, 1, 0);
      if (Math.abs(dir.y) > 0.999) {
        cam.position.addScaledVector(up, -Math.sign(dir.y) * dist * 1e-4);
      }
    } else {
      cam.up.copy(up);
    }
    cam.lookAt(target);
    this.controls.update();
  }

  // Alt + left drag: rotate like the normal controls, but the view snaps to the nearest
  // axis view (front/back/left/right/top/bottom). Zoom and target are kept. Alt can be
  // held from the start or pressed in the middle of a normal rotate-drag; snapping then
  // lasts until the button is released.
  setupSnapDrag() {
    const el = this.renderer.domElement;
    const AXIS_DIRS = [
      [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
    ].map((d) => new THREE.Vector3(...d));
    const SPEED = 0.008; // radians per pixel
    let press = null; // left button held: { id, x, y } (latest position)
    let drag = null; // snapping in progress

    const nearest = (v, candidates) =>
      candidates.reduce((a, b) => (b.dot(v) > a.dot(v) ? b : a));

    // Trackball keeps rotating from its last mouse delta (inertia); stop it.
    const stopInertia = () => {
      const c = this.controls;
      if (c && c._movePrev && c._moveCurr) {
        c._movePrev.copy(c._moveCurr);
      }
    };

    const snap = (dir) => {
      const axis = nearest(dir, AXIS_DIRS);
      // Side views keep world up; top/bottom keep whichever horizontal axis is
      // closest to the screen-up the snapping started with.
      const up =
        Math.abs(axis.y) > 0.5
          ? nearest(drag.up, AXIS_DIRS.filter((d) => Math.abs(d.y) < 0.5))
          : new THREE.Vector3(0, 1, 0);
      const id = `${axis.toArray()}|${up.toArray()}`;
      if (id !== drag.snapped) {
        drag.snapped = id;
        this.orientCamera(axis, up, drag.dist);
      }
    };

    const begin = (x, y, controlsSawDown) => {
      const cam = this.camera;
      const target = this.controls.target;
      drag = {
        x,
        y,
        controlsSawDown,
        dir: cam.position.clone().sub(target).normalize(),
        dist: cam.position.distanceTo(target),
        up: new THREE.Vector3(0, 1, 0).applyQuaternion(cam.quaternion),
        right: new THREE.Vector3(1, 0, 0).applyQuaternion(cam.quaternion),
        snapped: null,
      };
      this.controls.enabled = false;
      this.snapDragging = true;
      stopInertia();
      snap(drag.dir);
    };

    const moveTo = (x, y) => {
      const dir = drag.dir
        .clone()
        .applyAxisAngle(drag.up, -(x - drag.x) * SPEED)
        .applyAxisAngle(drag.right, -(y - drag.y) * SPEED);
      snap(dir);
    };

    el.addEventListener(
      'pointerdown',
      (e) => {
        if (e.button !== 0 || !this.controls) {
          return;
        }
        press = { id: e.pointerId, x: e.clientX, y: e.clientY };
        if (!e.altKey) {
          return; // normal drag; may turn into snapping if Alt is pressed later
        }
        // Keep the controls from starting their own drag.
        e.preventDefault();
        e.stopImmediatePropagation();
        try {
          el.setPointerCapture(e.pointerId);
        } catch {
          // not an active pointer (synthetic event); dragging still works inside the canvas
        }
        begin(e.clientX, e.clientY, false);
      },
      { capture: true }
    );
    el.addEventListener(
      'pointermove',
      (e) => {
        if (!press || e.pointerId !== press.id) {
          return;
        }
        press.x = e.clientX;
        press.y = e.clientY;
        if (!drag && e.altKey) {
          begin(e.clientX, e.clientY, true);
        }
        if (drag) {
          e.stopImmediatePropagation();
          moveTo(e.clientX, e.clientY);
        }
      },
      { capture: true }
    );
    // Alt pressed mid-drag without moving the mouse: snap right away.
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Alt' && press && !drag && this.controls) {
        begin(press.x, press.y, true);
      }
    });
    const end = (e) => {
      if (!press || e.pointerId !== press.id) {
        return;
      }
      press = null;
      if (!drag) {
        return;
      }
      const sawDown = drag.controlsSawDown;
      drag = null;
      this.snapDragging = false;
      stopInertia();
      // Re-enable before the controls see this pointerup, so that a drag they started
      // is finished cleanly (pointer capture released, state reset).
      this.controls.enabled = true;
      if (!sawDown) {
        e.stopImmediatePropagation();
        try {
          el.releasePointerCapture(e.pointerId);
        } catch {
          // was never captured
        }
      }
    };
    el.addEventListener('pointerup', end, { capture: true });
    el.addEventListener('pointercancel', end, { capture: true });
  }

  onWindowResize() {
    this.perspCamera.aspect = window.innerWidth / window.innerHeight;
    this.perspCamera.updateProjectionMatrix();
    this.setOrthoFrustum(this.orthoCamera.top);
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    if (this.controls && typeof this.controls.handleResize === 'function') {
      this.controls.handleResize();
    }
  }

  setupControls() {
    const target =
      this.controls !== undefined
        ? this.controls.target.clone()
        : utils.getBBoxCenter(this.worldBBox());

    if (this.controls !== undefined) {
      this.controls.dispose();
    }

    if (this.params.cameraControls === 'orbit') {
      // OrbitControls keeps the camera upright and clamps the polar angle,
      // so the model cannot be rotated over the poles.
      this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    } else {
      // TrackballControls allows free rotation in any direction.
      this.controls = new TrackballControls(this.camera, this.renderer.domElement);
      this.controls.rotateSpeed = 2.0;
      this.controls.zoomSpeed = 1.2;
      this.controls.panSpeed = 0.8;
    }
    this.controls.target.copy(target);
    this.controls.update();
  }

  // Turn whatever a loader returns into one BufferGeometry (indexed for meshes).
  toGeometry(object, fileToLoad) {
    let geometry = null;
    let computeIndices = false;
    if (object.isGeometry || object.isBufferGeometry) {
      // Geometry or BufferGeometry
      geometry = object;
      if (utils.extname(fileToLoad) === '.stl') {
        computeIndices = true;
      }
    } else if (object.isGroup) {
      // merge geometries
      geometry = BufferGeometryUtils.mergeGeometries(
        object.children.map((child) => {
          const g = child.geometry.clone().applyMatrix4(child.matrix);
          g.deleteAttribute('normal');
          g.deleteAttribute('uv');
          return g;
        })
      );

      if (!object.children[0].isPoints) {
        const tolerance = utils.getBBoxMaxExtent(geometry) * 1e-6;
        geometry = BufferGeometryUtils.mergeVertices(geometry, tolerance);
      }
    } else {
      // expect object is THREE.Mesh or THREE.Points
      geometry = object.geometry;
    }

    // add indices to mesh object if not exist
    if (computeIndices) {
      const nVerts = geometry.getAttribute('position').count;
      const indices = Array.from({ length: nVerts }, (_, k) => k);
      geometry.setIndex(indices);
    }
    return geometry;
  }

  // Hot reload: the file changed on disk. Swap the geometry in place and keep the camera,
  // GUI state and view. The query string defeats the webview's resource cache.
  reloadMesh() {
    const fileToLoad = this.params.fileToLoad;
    if (!this.points || this.reloading) {
      this.reloadPending = !!this.points;
      return;
    }
    this.reloading = true;
    const sep = fileToLoad.includes('?') ? '&' : '?';
    const url = `${fileToLoad}${sep}reload=${Date.now()}`;
    const done = () => {
      this.reloading = false;
      if (this.reloadPending) {
        this.reloadPending = false;
        this.reloadMesh();
      }
    };
    utils.createModelLoader(fileToLoad).load(
      url,
      (object) => {
        try {
          const geometry = this.toGeometry(object, fileToLoad);
          const old = this.points.geometry;
          this.points.geometry = geometry;
          if (this.mesh) {
            geometry.computeVertexNormals();
            this.mesh.geometry = geometry;
          }
          if (this.wireframe) {
            this.wireframe.geometry.dispose();
            this.wireframe.geometry = new WireframeGeometry2(geometry);
          }
          old.dispose();
          this.applyUpAxis();
          if (this.axesHelper) {
            this.model.remove(this.axesHelper);
            this.axesHelper = null; // rebuilt at the new size
          }
          this.updateHelpers();
          if (this.measurements) {
            this.measurements.rebuild();
          }
        } catch (e) {
          console.error(e);
        }
        done();
      },
      undefined,
      (err) => {
        console.warn('Reload failed, will retry on the next change', err);
        done();
      }
    );
  }

  setMesh(fileToLoad) {
    const self = this;
    const base = utils.basename(fileToLoad);
    const loader = utils.createModelLoader(fileToLoad);

    loader.load(fileToLoad, function (object) {
      const geometry = self.toGeometry(object, fileToLoad);

      // mesh support
      const meshSupport = geometry.index !== null;
      self.params.showMesh = meshSupport;
      self.params.showPoints = !meshSupport;

      // add points
      const sprite = new THREE.TextureLoader().load('three/textures/sprites/disc.png', () => {
        const pointsMaterial = new THREE.PointsMaterial({
          size: 35,
          sizeAttenuation: true,
          map: sprite,
          alphaTest: 0.5,
          transparent: true,
        });
        self.points = new THREE.Points(geometry, pointsMaterial);
        self.points.name = base + '_points';

        try {
          if (geometry.getAttribute('color').count > 0) {
            pointsMaterial.vertexColors = true;
          }
        } catch (e) {
          console.warn(e);
          self.monochrome = true;
        }
        self.model.add(self.points);

        self.onMeshLoaded();
        self.updateHelpers();
        self.updateRender();
        self.mainloop();
      });

      // add mesh
      try {
        geometry.computeVertexNormals();

        // Mesh
        var material = new THREE.MeshStandardMaterial({
          color: 0xefefef,
          roughness: 0.25,
          flatShading: self.params.flatShading,
          side: THREE.DoubleSide,
        });
        self.mesh = new THREE.Mesh(geometry, material);
        self.mesh.castShadow = true;
        self.mesh.receiveShadow = true;
        self.mesh.name = base + '_mesh';
        self.model.add(self.mesh);

        // Wireframe
        const wireMaterial = new LineMaterial({
          color: self.params.wireframeColor,
          linewidth: 1.0,
        });

        const edges = new WireframeGeometry2(geometry);
        self.wireframe = new Line2(edges, wireMaterial);
        self.wireframe.name = base + '_wireframe';
        self.model.add(self.wireframe);
      } catch (e) {
        console.error(e);
      }
    });
  }

  onMeshLoaded() {
    // Orient the model according to the configured up axis before placing the camera
    this.applyUpAxis();
    const worldBox = this.worldBBox();

    // Camera setup
    const camTarget = utils.getBBoxCenter(worldBox);
    const camPos = utils.autoCameraPos(worldBox);

    this.camera.position.copy(camPos);
    this.camera.lookAt(camTarget);
    this.setupControls();
    if (this.params.projection === 'orthographic') {
      this.params.projection = 'perspective'; // current state; switch below
      this.setProjection('orthographic');
    }
    if (VIEWS[this.params.initialView]) {
      this.setView(this.params.initialView);
    }
    window.addEventListener('resize', () => this.onWindowResize());
    this.setupSnapDrag();
    // Alt is used for snap-dragging; keep it from activating the browser/VS Code menu.
    for (const type of ['keydown', 'keyup']) {
      window.addEventListener(type, (e) => {
        if (e.key === 'Alt') e.preventDefault();
      });
    }

    // Blueprint-style measurements
    this.measurements = new Measurements(this);
    this.measurements.rebuild();

    // GUI setup
    const extent = utils.getBBoxMaxExtent(worldBox);
    this.params.pointSize = extent / 100.0;
    this.params.pointMaxSize = extent / 10.0;

    this.params.gridHelper.unit = Math.pow(10, Math.floor(Math.log10(extent)));
    this.params.gridHelper.size = this.params.gridHelper.unit * 1000;

    this.gui = new GUI();
    this.gui
      .add(this.params, 'showPoints')
      .name('Points')
      .onChange(() => this.updateRender());
    this.gui
      .add(this.params, 'pointSize')
      .min(0)
      .max(this.params.pointMaxSize)
      .name('Point size')
      .onChange(() => this.updateRender());
    this.gui
      .addColor(this.params, 'pointColor')
      .name('Point color')
      .onChange(() => this.updateRender());
    this.gui
      .add(this.params, 'pointSizeAttenuation')
      .name('Point size attenuation')
      .onChange(() => this.updateRender());
    this.gui
      .add(this.params, 'showWireframe')
      .name('Wireframe')
      .onChange(() => this.updateRender());
    this.gui
      .add(this.params, 'wireframeWidth')
      .min(0)
      .max(1.0)
      .name('Wireframe width')
      .onChange(() => this.updateRender());
    this.gui
      .addColor(this.params, 'wireframeColor')
      .name('Wireframe color')
      .onChange(() => this.updateRender());
    this.gui
      .add(this.params, 'showMesh')
      .name('Mesh')
      .onChange(() => this.updateRender());
    this.gui
      .add(this.params, 'flatShading')
      .name('Flat shading')
      .onChange(() => this.updateRender());
    this.gui
      .addColor(this.params, 'backgroundColor')
      .name('Background color')
      .onChange(() => this.updateRender());
    this.gui
      .add(this.params, 'fogDensity')
      .min(0)
      .max(1)
      .name('Fog')
      .onChange(() => this.updateRender());
    this.gui
      .add(this.params, 'lightIntensity')
      .min(0)
      .max(5)
      .name('Light intensity')
      .onChange(() => this.updateRender());
    this.gui
      .add(this.params, 'upAxis', Object.keys(UP_AXIS_ROTATIONS))
      .name('Up axis')
      .onChange(() => {
        this.applyUpAxis();
        this.updateHelpers();
      });

    // Camera: controls, projection, and view buttons laid out like an unfolded cube around
    // the front face. A view button only turns the camera (zoom and pan are kept); Reset
    // zoom frames the whole part again without turning.
    const viewFolder = this.gui.addFolder('Camera');
    viewFolder.open();
    viewFolder
      .add(this.params, 'cameraControls', { Trackball: 'trackball', Orbit: 'orbit' })
      .name('Camera controls')
      .onChange(() => this.setupControls());
    // Projection: one button each, the active one highlighted (setProjection keeps it current).
    const proj = document.createElement('div');
    proj.className = 'viewGrid projGrid';
    this.projectionButtons = {};
    for (const [mode, label] of [
      ['perspective', 'Perspective'],
      ['orthographic', 'Orthographic'],
    ]) {
      const b = document.createElement('button');
      b.textContent = label;
      b.title = `${label} projection`;
      b.addEventListener('click', () => this.setProjection(mode));
      proj.appendChild(b);
      this.projectionButtons[mode] = b;
    }
    viewFolder.$children.appendChild(proj);
    this.markProjection();
    const grid = document.createElement('div');
    grid.className = 'viewGrid';
    const cells = [
      ['', 'top', '', 'iso'],
      ['left', 'front', 'right', 'back'],
      ['', 'bottom', '', 'reset'],
    ];
    for (const row of cells) {
      for (const name of row) {
        if (!name) {
          grid.appendChild(document.createElement('span'));
          continue;
        }
        const b = document.createElement('button');
        if (name === 'reset') {
          b.textContent = 'Reset Zoom';
          b.title = 'Fit the whole part in view, keeping the direction';
          b.addEventListener('click', () => this.resetZoom());
        } else {
          b.textContent = name[0].toUpperCase() + name.slice(1);
          b.title = name === 'iso' ? 'Isometric view' : `View from the ${name}`;
          b.addEventListener('click', () => this.turnToView(name));
        }
        grid.appendChild(b);
      }
    }
    viewFolder.$children.appendChild(grid);
    const hint = document.createElement('div');
    hint.className = 'viewHint';
    hint.textContent = 'Alt + drag snaps to the nearest view';
    viewFolder.$children.appendChild(hint);

    const measureFolder = this.gui.addFolder('Measurements');
    measureFolder.open();
    measureFolder.add(this.params.measurements, 'enabled').name('Show measurements');
    measureFolder
      .add(this.params.measurements, 'detail', 1, 5, 1)
      .name('Measurement detail')
      .onChange(() => this.measurements.refresh());
    measureFolder
      .addColor(this.params.measurements, 'color')
      .name('Measurement color')
      .onChange(() => this.measurements.invalidate());

    let folder = this.gui.addFolder('Grid Helper');
    folder.open();
    folder
      .add(this.params, 'showAxesHelper')
      .name('show axes helper')
      .onChange(() => this.updateHelpers());
    folder
      .add(this.params, 'showGridHelper')
      .name('show grid helper')
      .onChange(() => this.updateHelpers());
    folder
      .add(this.params.gridHelper, 'size')
      .name('size')
      .onChange(() => this.updateHelpers());
    folder
      .add(this.params.gridHelper, 'unit')
      .name('unit')
      .onChange(() => this.updateHelpers());

    if (this.params.hideControlsOnStart) {
      this.gui.close();
    }
  }
}

const viewer = new Viewer();
window.__viewer = viewer; // for debugging from the webview devtools
