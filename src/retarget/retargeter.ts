import { Matrix4, Quaternion, Vector3 } from 'three';
import { JOINT_INDEX, JOINTS, type JointName, type PoseFrame, type Skeleton, type SkeletonPose, type Vec3 } from '../types';

/**
 * Turns detected joint positions into absolute bone rotations for the ET "Bip01" skeleton.
 *
 * Facts about the stock MDX data this relies on (measured over all stock animations):
 *  - every bone's child sits at a constant offset in the bone's local frame; for limbs that offset is along local +X
 *  - pelvis, spine, head: local X = up, Y = forward, Z = character's left
 *  - upper arm/forearm and thigh/calf share local Z, the elbow/knee hinge: Z = -(upper x lower)
 *  - hand: X = towards the fingers, Y = palm normal, Z = index->pinky on the left hand, pinky->index on the right
 *  - foot: X = down, Y = towards the toes
 */

/** First frame of "relaxed_idle_no": standing upright, arms hanging. Supplies rest offsets and relative rotations. */
export const REST_FRAME = 1094;
/** Ground height in model space (bottom of the player's bounding box). */
export const GROUND_Z = -24;

/** How far the soldier may wander from the centre, in units. Depth is the noisiest thing a single camera measures. */
const LEASH = { depth: 14, sideways: 24 };
/** Metres; smaller rises are noise. */
const MIN_JUMP = 0.05;
/** Metres; more is a measuring error. */
const MAX_JUMP = 0.7;
/** Seconds; a very good standing jump lasts about 0.7. */
const MAX_AIR_TIME = 0.75;
const LEG_UNITS = 16.53 + 15.92;
const DEG = Math.PI / 180;

export interface RetargetOptions {
  /** Radians; positive when the camera looks down at the dancer. */
  cameraPitch?: number;
  /** Apply travel and jumps when the backend reports a root position. */
  rootMotion?: boolean;
  /** Share of the wrist's twist taken by the forearm. Stock animations use 0, but detected wrists twist further. */
  forearmTwist?: number;
}

export interface RetargetResult {
  pose: SkeletonPose;
  /** Add to the whole character, in model units. */
  offset: Vec3;
}

type Side = 'left' | 'right';

interface LimbState {
  twist: number;
  visible: number;
}

const smoothstep = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

/** Rotation whose columns (local axes in model space) are x, y, z. */
function fromAxes(x: Vector3, y: Vector3, z: Vector3): Quaternion {
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z));
}

/** Component of v perpendicular to unit n, normalised; null when they are nearly parallel. */
function perpendicular(v: Vector3, n: Vector3): Vector3 | null {
  const r = v.clone().addScaledVector(n, -v.dot(n));
  const len = r.length();
  return len > 1e-4 * Math.max(1, v.length()) ? r.divideScalar(len) : null;
}

function axis(q: Quaternion, i: 0 | 1 | 2): Vector3 {
  return new Vector3(i === 0 ? 1 : 0, i === 1 ? 1 : 0, i === 2 ? 1 : 0).applyQuaternion(q);
}

/** Rotate `rest` by the shortest arc that brings its local X onto dir. */
function swingTo(rest: Quaternion, dir: Vector3): Quaternion {
  return new Quaternion().setFromUnitVectors(axis(rest, 0), dir).multiply(rest);
}

function limitAngle(from: Quaternion, to: Quaternion, max: number): Quaternion {
  const angle = from.angleTo(to);
  return angle <= max ? to : from.clone().slerp(to, max / angle);
}

export class Retargeter {
  cameraPitch: number;
  rootMotion: boolean;
  private readonly forearmTwist: number;

  private readonly parent: number[];
  private readonly index = new Map<string, number>();
  /** Constant offset of each bone in its parent's local frame. */
  private readonly localOffset: Vector3[] = [];
  /** Rest rotation relative to the parent bone. */
  private readonly restLocal: Quaternion[] = [];
  private readonly restPelvis: Vector3;
  private readonly result: RetargetResult;
  private readonly rot: Quaternion[];
  private readonly pos: Vector3[];

  private limbs!: Record<'leftArm' | 'rightArm' | 'leftLeg' | 'rightLeg', LimbState>;
  private lastTime: number | null = null;
  private rootOrigin: Vector3 | null = null;
  private metresToUnits: number | null = null;
  private floor: number | null = null;
  private airTime = 0;
  private lastPelvis: Quaternion | null = null;
  private lastChest: Quaternion | null = null;
  private lastHead: Quaternion | null = null;

  constructor(skeleton: Skeleton, options: RetargetOptions = {}) {
    this.cameraPitch = options.cameraPitch ?? 0;
    this.rootMotion = options.rootMotion ?? true;
    this.forearmTwist = options.forearmTwist ?? 0.4;
    this.parent = skeleton.bones.map((b) => b.parent);
    skeleton.bones.forEach((b, i) => this.index.set(b.name.replace(/^Bip01 /, ''), i));

    const rest = skeleton.sampleFrame(REST_FRAME);
    const n = skeleton.bones.length;
    const m = new Matrix4();
    const rot = Array.from({ length: n }, (_, i) => {
      const r = rest.rot.subarray(i * 9, i * 9 + 9) as unknown as number[];
      m.set(r[0]!, r[1]!, r[2]!, 0, r[3]!, r[4]!, r[5]!, 0, r[6]!, r[7]!, r[8]!, 0, 0, 0, 0, 1);
      return new Quaternion().setFromRotationMatrix(m);
    });
    const pos = Array.from({ length: n }, (_, i) => new Vector3().fromArray(rest.pos, i * 3));
    for (let i = 0; i < n; i++) {
      const p = this.parent[i]!;
      const inv = p < 0 ? new Quaternion() : rot[p]!.clone().invert();
      this.restLocal.push(inv.clone().multiply(rot[i]!));
      this.localOffset.push(p < 0 ? new Vector3() : pos[i]!.clone().sub(pos[p]!).applyQuaternion(inv));
    }
    this.restPelvis = pos[0]!.clone().setX(0).setY(0);
    this.rot = rot.map((q) => q.clone());
    this.pos = pos.map((p) => p.clone());
    this.result = { pose: { rot: new Float32Array(9 * n), pos: new Float32Array(3 * n) }, offset: [0, 0, 0] };
    this.reset();
  }

  /** Model units per metre for the current dancer: makes both the same size. */
  get scale(): number {
    return this.metresToUnits ?? 40;
  }

  reset(): void {
    const s = (): LimbState => ({ twist: 0, visible: 1 });
    this.limbs = { leftArm: s(), rightArm: s(), leftLeg: s(), rightLeg: s() };
    this.lastTime = null;
    this.rootOrigin = null;
    this.metresToUnits = null;
    this.floor = null;
    this.airTime = 0;
    this.lastPelvis = this.lastChest = this.lastHead = null;
  }

  /** The returned object is reused by the next call. */
  apply(frame: PoseFrame): RetargetResult {
    const dt = this.lastTime === null ? Infinity : clamp((frame.timeMs - this.lastTime) / 1000, 0, 1);
    this.lastTime = frame.timeMs;

    const c = Math.cos(this.cameraPitch);
    const s = Math.sin(this.cameraPitch);
    const level = (v: Vector3): Vector3 => v.set(v.x * c - v.z * s, v.y, v.z * c + v.x * s);
    const J = JOINTS.map((_, i) => level(new Vector3().fromArray(frame.joints, i * 3)));
    const joint = (name: JointName): Vector3 => J[JOINT_INDEX[name]]!;
    const conf = (...names: JointName[]): number => Math.min(...names.map((n) => frame.confidence[JOINT_INDEX[n]]!));
    const mid = (a: JointName, b: JointName): Vector3 => joint(a).clone().add(joint(b)).multiplyScalar(0.5);

    this.torso(joint, mid);
    this.head(joint, mid, conf);
    for (const side of ['left', 'right'] as const) {
      this.arm(side, joint, conf, dt);
      this.leg(side, joint, conf, dt);
    }
    this.solvePositions();
    this.placeOnGround(frame, joint, mid, level, conf, dt);
    this.write();
    return this.result;
  }

  private id(name: string): number {
    const i = this.index.get(name);
    if (i === undefined) throw new Error(`Skeleton has no bone "Bip01 ${name}"`);
    return i;
  }

  private set(name: string, q: Quaternion): void {
    this.rot[this.id(name)]!.copy(q);
  }

  private get(name: string): Quaternion {
    return this.rot[this.id(name)]!;
  }

  private restOn(name: string, parentRot: Quaternion): Quaternion {
    return parentRot.clone().multiply(this.restLocal[this.id(name)]!);
  }

  private torso(joint: (n: JointName) => Vector3, mid: (a: JointName, b: JointName) => Vector3): void {
    const up = mid('leftShoulder', 'rightShoulder').sub(mid('leftHip', 'rightHip')).normalize();
    const body = (left: Vector3, last: Quaternion | null): Quaternion => {
      // Split the disagreement between "up" and "left": both measurements are noisy.
      const z0 = left.clone().normalize();
      const x0 = perpendicular(up, z0);
      if (!x0) return last?.clone() ?? this.restLocal[0]!.clone();
      const x = x0.add(up).normalize();
      const z = perpendicular(z0, x)!;
      return fromAxes(x, new Vector3().crossVectors(z, x), z);
    };
    const pelvis = body(joint('leftHip').clone().sub(joint('rightHip')), this.lastPelvis);
    const chest = body(joint('leftShoulder').clone().sub(joint('rightShoulder')), this.lastChest);
    this.lastPelvis = pelvis.clone();
    this.lastChest = chest.clone();
    this.set('Pelvis', pelvis);
    this.set('Spine', pelvis);
    this.set('Spine1', pelvis.clone().slerp(chest, 0.33));
    this.set('Spine2', pelvis.clone().slerp(chest, 0.67));
    this.set('Spine3', chest);
    this.set('Neck', chest); // the shoulders hang off this bone, and stock animations never bend it
  }

  private head(joint: (n: JointName) => Vector3, mid: (a: JointName, b: JointName) => Vector3, conf: (...n: JointName[]) => number): void {
    const chest = this.get('Spine3');
    const rest = this.restOn('Head', chest);
    let target = this.lastHead ?? rest;
    const left = joint('leftEar').clone().sub(joint('rightEar')).normalize();
    // The nose is a little below ear level and the eyes a little above: together they point straight ahead.
    const ahead = mid('leftEye', 'rightEye').add(joint('nose')).multiplyScalar(0.5).sub(mid('leftEar', 'rightEar'));
    const forward = perpendicular(ahead, left);
    if (forward && conf('nose', 'leftEar', 'rightEar') > 0.2) {
      const up = new Vector3().crossVectors(forward, left);
      // tag_head (what the head model hangs on) is pitched 12 degrees up from the bone's own forward axis.
      const y = forward.clone().multiplyScalar(0.978).addScaledVector(up, -0.208);
      const x = up.multiplyScalar(0.978).addScaledVector(forward, 0.208);
      target = limitAngle(rest, fromAxes(x, y, left), 75 * DEG);
    }
    this.lastHead = target.clone();
    this.set('Head', target);
  }

  /**
   * Two-bone limb: directions come straight from the joints; twist comes from the hinge axis, which is only
   * measurable while the limb is bent, so it fades to a neutral twist as the limb straightens.
   */
  private limb(rest: Quaternion, upper: Vector3, lower: Vector3, state: LimbState, maxTwist: number): [Quaternion, Quaternion] {
    const neutral = swingTo(rest, upper);
    const cross = new Vector3().crossVectors(lower, upper); // = -(upper x lower)
    const weight = smoothstep(0.12, 0.45, cross.length());
    let twist = 0;
    if (weight > 0) {
      const hinge = cross.normalize();
      const z = axis(neutral, 2);
      twist = Math.atan2(new Vector3().crossVectors(z, hinge).dot(upper), z.dot(hinge));
      // Stay on the same side of the +-180 degree seam as the previous frame.
      if (twist - state.twist > Math.PI) twist -= 2 * Math.PI;
      else if (twist - state.twist < -Math.PI) twist += 2 * Math.PI;
      twist = clamp(twist, -maxTwist, maxTwist) * weight;
    }
    state.twist = twist;
    const a = new Quaternion().setFromAxisAngle(upper, twist).multiply(neutral);
    return [a, swingTo(a, lower)];
  }

  /** Smoothed 0..1 weight, so limbs leaving the picture ease into the rest stance instead of flailing. */
  private visibility(state: LimbState, confidence: number, dt: number): number {
    const target = smoothstep(0.1, 0.35, confidence);
    state.visible += (target - state.visible) * (1 - Math.exp(-dt / 0.25));
    return state.visible;
  }

  private arm(side: Side, joint: (n: JointName) => Vector3, conf: (...n: JointName[]) => number, dt: number): void {
    const S = side === 'left' ? 'L' : 'R';
    const sign = side === 'left' ? 1 : -1;
    const state = this.limbs[`${side}Arm`];
    const chest = this.get('Neck');
    const shoulder = joint(`${side}Shoulder`);
    const elbow = joint(`${side}Elbow`);
    const wrist = joint(`${side}Wrist`);
    const upper = elbow.clone().sub(shoulder).normalize();
    const lower = wrist.clone().sub(elbow).normalize();
    const visible = this.visibility(state, conf(`${side}Elbow`, `${side}Wrist`), dt);

    // The collar bone lifts once the arm goes above shoulder height.
    const restClavicle = this.restOn(`${S} Clavicle`, chest);
    const lift = clamp(upper.dot(axis(chest, 0)) + 0.1, 0, 1) * 28 * DEG * visible;
    const clavicle = new Quaternion().setFromAxisAngle(axis(chest, 1), sign * lift).multiply(restClavicle);
    this.set(`${S} Clavicle`, clavicle);

    // Neutral twist is measured from arms-out-sideways, which keeps the singular direction inside the body.
    const hanging = this.restOn(`${S} UpperArm`, restClavicle);
    const sideways = swingTo(hanging, axis(chest, 2).multiplyScalar(sign));
    const [a, b] = this.limb(sideways, upper, lower, state, 200 * DEG);
    const restLower = this.restOn(`${S} Forearm`, hanging);
    const upperRot = hanging.clone().slerp(a, visible);
    const lowerRot = restLower.clone().slerp(b, visible);

    const restHand = this.restOn(`${S} Hand`, lowerRot);
    let hand = restHand;
    const index = joint(`${side}Index`);
    const pinky = joint(`${side}Pinky`);
    const fingers = index.clone().add(pinky).multiplyScalar(0.5).sub(wrist);
    if (fingers.length() > 0.02) {
      const x = fingers.normalize();
      const z = perpendicular(index.clone().sub(pinky).multiplyScalar(-sign), x);
      if (z) {
        const measured = limitAngle(restHand, fromAxes(x, new Vector3().crossVectors(z, x), z), 110 * DEG);
        const w = smoothstep(0.2, 0.6, conf(`${side}Wrist`, `${side}Index`, `${side}Pinky`)) * visible;
        hand = restHand.clone().slerp(measured, w);
      }
    }
    // Let the forearm share the wrist's twist, otherwise the mesh pinches at the wrist.
    const along = axis(lowerRot, 0);
    const delta = hand.clone().multiply(restHand.clone().invert());
    const wristTwist = 2 * Math.atan2(delta.x * along.x + delta.y * along.y + delta.z * along.z, delta.w);
    const wrapped = Math.atan2(Math.sin(wristTwist), Math.cos(wristTwist));
    lowerRot.premultiply(new Quaternion().setFromAxisAngle(along, wrapped * this.forearmTwist));

    this.set(`${S} UpperArm`, upperRot);
    this.set(`${S} Forearm`, lowerRot);
    this.set(`${S} Hand`, hand);
    for (const [name, i] of this.index) {
      if (name.startsWith(`${S} Finger`)) this.rot[i]!.copy(this.rot[this.parent[i]!]!).multiply(this.restLocal[i]!);
    }
  }

  private leg(side: Side, joint: (n: JointName) => Vector3, conf: (...n: JointName[]) => number, dt: number): void {
    const S = side === 'left' ? 'L' : 'R';
    const state = this.limbs[`${side}Leg`];
    const pelvis = this.get('Spine');
    const knee = joint(`${side}Knee`);
    const ankle = joint(`${side}Ankle`);
    const upper = knee.clone().sub(joint(`${side}Hip`)).normalize();
    const lower = ankle.clone().sub(knee).normalize();
    const visible = this.visibility(state, conf(`${side}Knee`, `${side}Ankle`), dt);

    const rest = this.restOn(`${S} Thigh`, pelvis);
    const [a, b] = this.limb(rest, upper, lower, state, 70 * DEG);
    const thigh = rest.clone().slerp(a, visible);
    const calf = this.restOn(`${S} Calf`, rest).slerp(b, visible);

    const restFoot = this.restOn(`${S} Foot`, calf);
    let foot = restFoot;
    const toes = joint(`${side}FootIndex`).clone().sub(joint(`${side}Heel`));
    if (toes.length() > 0.05) {
      const y = toes.normalize();
      const x = perpendicular(lower, y);
      if (x) {
        const measured = limitAngle(restFoot, fromAxes(x, y, new Vector3().crossVectors(x, y)), 65 * DEG);
        const w = smoothstep(0.2, 0.6, conf(`${side}Heel`, `${side}FootIndex`)) * visible;
        foot = restFoot.clone().slerp(measured, w);
      }
    }
    this.set(`${S} Thigh`, thigh);
    this.set(`${S} Calf`, calf);
    this.set(`${S} Foot`, foot);
    this.set(`${S} Toe0`, this.restOn(`${S} Toe0`, foot));
  }

  private solvePositions(): void {
    this.pos[0]!.copy(this.restPelvis);
    for (let i = 1; i < this.pos.length; i++) {
      const p = this.parent[i]!;
      this.pos[i]!.copy(this.localOffset[i]!).applyQuaternion(this.rot[p]!).add(this.pos[p]!);
    }
  }

  /** Height of the lowest sole point, in model units. */
  private lowestPoint(): number {
    let low = Infinity;
    for (const S of ['L', 'R']) {
      const foot = this.id(`${S} Foot`);
      const heel = new Vector3(5.35, -2, 0).applyQuaternion(this.rot[foot]!).add(this.pos[foot]!);
      low = Math.min(low, heel.z, this.pos[this.id(`${S} Toe0`)]!.z);
    }
    for (const name of ['Pelvis', 'Head', 'L Hand', 'R Hand', 'L Calf', 'R Calf']) {
      low = Math.min(low, this.pos[this.id(name)]!.z - 2.5); // floor moves: something other than a foot may touch
    }
    return low;
  }

  private placeOnGround(
    frame: PoseFrame,
    joint: (n: JointName) => Vector3,
    mid: (a: JointName, b: JointName) => Vector3,
    level: (v: Vector3) => Vector3,
    conf: (...n: JointName[]) => number,
    dt: number,
  ): void {
    const low = this.lowestPoint();
    const out = this.result.offset;
    out[2] = GROUND_Z - low;
    const legsSeen = conf('leftAnkle', 'rightAnkle') > 0.3;
    if (legsSeen) {
      const length = (s: Side): number =>
        joint(`${s}Hip`).distanceTo(joint(`${s}Knee`)) + joint(`${s}Knee`).distanceTo(joint(`${s}Ankle`));
      const scale = clamp(LEG_UNITS / Math.max(0.3, (length('left') + length('right')) / 2), 25, 70);
      this.metresToUnits = this.metresToUnits === null ? scale : this.metresToUnits + (scale - this.metresToUnits) * (1 - Math.exp(-dt / 2));
    }
    if (!frame.root || !this.rootMotion) {
      out[0] = out[1] = 0;
      return;
    }
    const units = this.scale;
    const root = level(new Vector3(...frame.root));
    this.rootOrigin ??= root.clone();
    // Beyond the leash the origin is dragged along, so the soldier never leaves the stage.
    out[0] = clamp((root.x - this.rootOrigin.x) * units, -LEASH.depth, LEASH.depth);
    out[1] = clamp((root.y - this.rootOrigin.y) * units, -LEASH.sideways, LEASH.sideways);
    this.rootOrigin.x = root.x - out[0] / units;
    this.rootOrigin.y = root.y - out[1] / units;

    if (!legsSeen) return;
    // Jump height = how far the lowest part of the body is above a slowly adapting floor estimate.
    const pelvisMid = mid('leftHip', 'rightHip').z;
    let lowest = Infinity;
    for (let i = 0; i < JOINTS.length; i++) {
      if (frame.confidence[i]! > 0.2) lowest = Math.min(lowest, joint(JOINTS[i]!).z - pelvisMid);
    }
    if (!Number.isFinite(lowest)) return;
    const sole = root.z + lowest;
    if (this.floor === null) this.floor = sole;
    // Nobody stays up for long: after that it was the camera that moved, so the floor catches up quickly.
    this.airTime = sole - this.floor > MIN_JUMP ? this.airTime + Math.min(dt, 0.1) : 0;
    const settle = sole < this.floor ? 0.08 : this.airTime > MAX_AIR_TIME ? 0.1 : 3;
    this.floor += (sole - this.floor) * (1 - Math.exp(-dt / settle));
    out[2] += clamp(sole - this.floor - MIN_JUMP, 0, MAX_JUMP) * units;
  }

  private write(): void {
    const { rot, pos } = this.result.pose;
    const m = new Matrix4();
    for (let i = 0; i < this.rot.length; i++) {
      const e = m.makeRotationFromQuaternion(this.rot[i]!.normalize()).elements; // column-major
      for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) rot[i * 9 + r * 3 + c] = e[c * 4 + r]!;
      this.pos[i]!.toArray(pos, i * 3);
    }
  }
}

const MIRROR = JOINTS.map((n) => {
  const other = n.startsWith('left') ? n.replace('left', 'right') : n.replace('right', 'left');
  return JOINT_INDEX[other as JointName];
});

/** The dancer's left becomes the soldier's right, like looking into a mirror. */
export function mirrorFrame(f: PoseFrame): PoseFrame {
  const joints = new Float32Array(f.joints.length);
  const confidence = new Float32Array(f.confidence.length);
  const image = new Float32Array(f.image.length);
  MIRROR.forEach((src, i) => {
    joints[i * 3] = f.joints[src * 3]!;
    joints[i * 3 + 1] = -f.joints[src * 3 + 1]!;
    joints[i * 3 + 2] = f.joints[src * 3 + 2]!;
    confidence[i] = f.confidence[src]!;
    image[i * 2] = 1 - f.image[src * 2]!;
    image[i * 2 + 1] = f.image[src * 2 + 1]!;
  });
  return { timeMs: f.timeMs, joints, confidence, image, root: f.root ? [f.root[0], -f.root[1], f.root[2]] : null };
}
