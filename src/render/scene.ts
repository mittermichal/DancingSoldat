/**
 * Shows one soldier. Everything below `root` is in ET space (X forward, Y left, Z up); `root` turns it into three.js
 * space (Y up, the character facing +Z), and nothing else converts between the two.
 */
import {
  CanvasTexture, CircleGeometry, Color, DirectionalLight, Group, HemisphereLight, Matrix4, Mesh, MeshStandardMaterial,
  PCFShadowMap, PerspectiveCamera, Scene, ShadowMaterial, Vector3, WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { GameFiles, ProgressFn, Skeleton, SkeletonPose, Vec3 } from '../types';
import { DEFAULT_LOOK, type Look } from './look';
import { loadCharacter, type Character, type SoldierClass, type Team } from './character';

export type { SoldierClass, Team } from './character';

const FLOOR_Z = -24;
/** What the default camera must show, in ET units: from below the feet to raised hands. */
const VIEW_HEIGHT = 92;
const VIEW_WIDTH = 74;
const VIEW_CENTRE_Z = 9;
const GROUND_RADIUS = 160;
const SHADOW_RANGE = 70;

const STAGE_FOV = 30;

/** Where the video picture is on the canvas, CSS pixels, and its vertical angle of view, degrees. */
export interface VideoView {
  left: number;
  top: number;
  width: number;
  height: number;
  fov: number;
}

export class SoldierScene {
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(STAGE_FOV, 1, 5, 2000);
  private readonly controls: OrbitControls;
  private readonly root = new Group();
  /** Moves the character over the ground; in ET space. */
  private readonly mover = new Group();
  private readonly sun = new DirectionalLight(0xfff4e2, 3.4);
  private readonly observer: ResizeObserver;
  private character: Character | null = null;
  private look: Look = DEFAULT_LOOK;
  private lastLoad = 0;
  private cameraTouched = false;
  private inset = { right: 0, bottom: 0, left: 0 };
  private videoView: VideoView | null = null;
  private readonly groundMesh = createGround();
  private readonly groundMaterial = this.groundMesh.material;
  /** For transparent videos: only the shadow, no floor. */
  private readonly shadowOnly = new ShadowMaterial({ opacity: 0.4 });
  private capturing = false;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true });
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = PCFShadowMap;

    // (x, y, z) -> (y, z, x): a pure rotation, so left and right are not swapped.
    this.root.matrix.copy(new Matrix4().set(0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 1));
    this.root.matrixAutoUpdate = false;
    this.root.add(this.mover);
    this.scene.add(this.root);

    this.addLights();
    this.root.add(this.groundMesh);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.minDistance = 40;
    this.controls.maxDistance = 600;
    this.controls.maxPolarAngle = Math.PI * 0.52;
    this.controls.addEventListener('start', () => (this.cameraTouched = true));

    // A canvas that CSS does not size takes its size from the drawing buffer, and would grow with every resize.
    const before = canvas.clientWidth;
    canvas.width += 16;
    if (canvas.clientWidth !== before) canvas.style.width = canvas.style.height = '100%';

    this.resize();
    this.observer = new ResizeObserver(() => {
      this.resize();
      this.render(); // resizing cleared the canvas
    });
    this.observer.observe(canvas);
  }

  /** Loads body, head, hat and accessories, then replaces the current character. Pose it with setPose before rendering. */
  async loadCharacter(files: GameFiles, team: Team, cls: SoldierClass, onProgress?: ProgressFn): Promise<Skeleton> {
    const load = ++this.lastLoad;
    const next = await loadCharacter(files, team, cls, onProgress);
    if (load !== this.lastLoad) {
      next.dispose(); // a later call, or dispose(), won
      return next.skeleton;
    }
    this.character?.dispose();
    this.character = next;
    next.setLook(this.look);
    this.mover.add(next.group);
    // Something sensible until the first setPose: relaxed_idle_no.
    next.setPose(next.skeleton.sampleFrame(Math.min(1094, next.skeleton.numFrames - 1)));
    return next.skeleton;
  }

  /** What the soldier wears and his expression, also for soldiers loaded later. */
  setLook(look: Look): void {
    this.look = look;
    this.character?.setLook(look);
  }

  /** `offset` moves the whole character, in ET model units. */
  setPose(pose: SkeletonPose, offset: Vec3 = [0, 0, 0]): void {
    this.character?.setPose(pose);
    this.mover.position.set(...offset);
    this.mover.updateMatrixWorld(true);
    // Keep the shadow map around the character.
    this.sun.target.position.set(offset[1], VIEW_CENTRE_Z, offset[0]);
    this.sun.position.copy(this.sun.target.position).add(SUN_OFFSET);
  }

  /** Back to the default view of the character's front. */
  resetCamera(): void {
    this.cameraTouched = false;
    const half = Math.tan((this.camera.fov * Math.PI) / 360);
    const distance = Math.max(VIEW_HEIGHT / 2 / half, VIEW_WIDTH / 2 / (half * this.camera.aspect));
    this.controls.target.set(0, VIEW_CENTRE_Z, 0);
    this.camera.position.set(0, VIEW_CENTRE_Z + distance * 0.09, distance);
    this.controls.update();
  }

  /**
   * Draws the soldier the way the camera that filmed a video saw the dancer; null goes back to the normal stage.
   * Pass the filmed position to setPose as the offset (camera at the origin, ET axes).
   */
  setVideoView(view: VideoView | null): void {
    if (JSON.stringify(view) === JSON.stringify(this.videoView)) return;
    const leaving = !view && !!this.videoView;
    this.videoView = view;
    const ground = this.scene.getObjectByName('ground');
    if (ground) ground.visible = !view;
    this.controls.enabled = !view;
    if (leaving) {
      this.camera.fov = STAGE_FOV;
      this.cameraTouched = false;
    }
    this.resize();
  }

  /** CSS pixels at the edges that are covered by something else. */
  setInset(right: number, bottom: number, left = 0): void {
    if (right === this.inset.right && bottom === this.inset.bottom && left === this.inset.left) return;
    this.inset = { right, bottom, left };
    this.resize();
  }

  resize(): void {
    const { clientWidth: w, clientHeight: h } = this.canvas;
    if (!w || !h || this.capturing) return;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h, false);
    if (this.videoView) {
      const v = this.videoView;
      this.camera.fov = v.fov;
      this.camera.aspect = v.width / v.height;
      this.camera.position.set(0, 0, 0);
      this.camera.quaternion.identity();
      this.camera.setViewOffset(v.width, v.height, -v.left, -v.top, w, h);
      return;
    }
    // Frame the part of the canvas that no panel covers, and let the picture continue underneath the panel.
    const freeW = Math.max(w * 0.3, w - this.inset.right - this.inset.left);
    const freeH = Math.max(h * 0.3, h - this.inset.bottom);
    this.camera.aspect = freeW / freeH;
    this.camera.setViewOffset(freeW, freeH, -this.inset.left, 0, w, h);
    if (!this.cameraTouched) this.resetCamera();
  }

  /** Fixed-size rendering for export, from the current viewing angle. */
  beginCapture(width: number, height: number, transparent = false): void {
    this.capturing = true;
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(width, height, false);
    this.scene.background = transparent ? null : new Color(0x17191a); // on the page this comes from CSS
    this.groundMesh.material = transparent ? this.shadowOnly : this.groundMaterial;
    this.camera.clearViewOffset();
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    if (!this.cameraTouched) this.resetCamera();
  }

  endCapture(): void {
    this.capturing = false;
    this.groundMesh.material = this.groundMaterial;
    this.scene.background = null;
    this.resize();
  }

  render(timeSeconds = performance.now() / 1000): void {
    if (!this.videoView) this.controls.update();
    this.character?.animateHead(timeSeconds);
    this.renderer.render(this.scene, this.camera);
  }

  dispose(): void {
    this.lastLoad++;
    this.observer.disconnect();
    this.controls.dispose();
    this.character?.dispose();
    this.character = null;
    this.sun.dispose();
    this.scene.traverse((o) => {
      if (!(o instanceof Mesh)) return;
      o.geometry.dispose();
      const material = o.material as MeshStandardMaterial;
      material.alphaMap?.dispose();
      material.dispose();
    });
    this.renderer.dispose();
  }

  private addLights(): void {
    this.scene.add(new HemisphereLight(0xdfe8f5, 0x6a6258, 3.4));

    const { sun } = this;
    sun.position.copy(SUN_OFFSET);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.radius = 5;
    sun.shadow.bias = -0.0005;
    sun.shadow.normalBias = 0.4;
    Object.assign(sun.shadow.camera, { left: -SHADOW_RANGE, right: SHADOW_RANGE, top: SHADOW_RANGE, bottom: -SHADOW_RANGE, near: 20, far: 320 });
    this.scene.add(sun, sun.target);

    const rim = new DirectionalLight(0xbcd2ff, 0.8);
    rim.position.set(-80, 70, -120);
    this.scene.add(rim);
  }
}

/** Front, above and to the side, in three.js space. */
const SUN_OFFSET = new Vector3(65, 125, 95);

/** A disc that fades out, so it sits on any page background. ET space: a circle geometry already faces +Z. */
function createGround(): Mesh {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d')!;
  const fade = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  fade.addColorStop(0, '#fff');
  fade.addColorStop(0.35, '#bbb');
  fade.addColorStop(1, '#000');
  g.fillStyle = fade;
  g.fillRect(0, 0, size, size);
  const ground = new Mesh(
    new CircleGeometry(GROUND_RADIUS, 64),
    new MeshStandardMaterial({ color: new Color(0x4a4d52), roughness: 1, transparent: true, alphaMap: new CanvasTexture(canvas) }),
  );
  ground.name = 'ground';
  ground.position.z = FLOOR_Z - 0.6; // soles reach about -24.6
  ground.receiveShadow = true;
  return ground;
}
