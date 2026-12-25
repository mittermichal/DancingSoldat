import { existsSync, openAsBlob } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { openPk3File } from '../src/assets/pk3';
import {
  createPose, loadAnimGroup, parseAnimGroup, parseChar, parseMd3, parseMdm, parseMdx, parseShaders, parseSkin, parseTga,
  skinSurface, stripExtension, tagTransform, type MdmModel, type MdxSkeleton,
} from '../src/format';
import type { GameFiles } from '../src/types';

const PAK = 'local/pak0.pk3';
const text = (b: Uint8Array): string => new TextDecoder().decode(b);
const CHARACTERS = ['axis', 'allied'].flatMap((t) => ['soldier', 'medic', 'engineer', 'fieldops', 'cvops'].map((c) => `${t}/${c}`));

describe('text formats', () => {
  it('parses skins', () => {
    const skin = parseSkin('//md3_back, "a/b.md3"\nmd3_hat,\t"models/Hat.md3"\r\nU_Body, models\\x\\body.tga\nhead, "h"');
    expect([...skin.models]).toEqual([['md3_hat', 'models/hat.md3']]);
    expect([...skin.surfaces]).toEqual([['u_body', 'models/x/body.tga'], ['head', 'h']]);
  });

  it('expands includes and tags clips with their file', () => {
    const group = 'animgroup\n{\n animfile "A.mdx"\n {\n  #include "a.aninc"\n }\n}';
    const clips = parseAnimGroup(group, () => '// c\nidle 10 3 13 15 0 0 1 // x');
    expect(clips).toEqual([{ name: 'idle', firstFrame: 10, length: 3, loopFrames: 3, fps: 15, file: 'a.mdx', reversed: true }]);
    expect(() => parseAnimGroup(group)).toThrow(/missing include/);
  });

  it('parses shaders', () => {
    const s = parseShaders('a/Strap\n{\n cull disable\n implicitMap a/in.tga\n}\nb // c\n{\n cull none\n implicitMap -\n}\nr\n{\n polygonoffset\n {\n  map r.tga\n  alphaFunc GE128\n }\n}');
    expect(s.get('a/strap')).toEqual({ map: 'a/in.tga', twoSided: true, alphaTest: 0, blend: false });
    expect(s.get('b')).toMatchObject({ map: 'b', twoSided: true });
    expect(s.get('r')).toMatchObject({ map: 'r.tga', twoSided: false, alphaTest: 0.5 });
  });

  it('decodes TGA bottom-up, plain and run-length encoded', () => {
    const head = (type: number): number[] => [0, 0, type, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 2, 0, 24, 0];
    const expected = [6, 5, 4, 255, 3, 2, 1, 255];
    expect([...parseTga(Uint8Array.from([...head(2), 1, 2, 3, 4, 5, 6])).data]).toEqual(expected);
    expect([...parseTga(Uint8Array.from([...head(10), 1, 1, 2, 3, 4, 5, 6])).data]).toEqual(expected);
    expect(() => parseTga(Uint8Array.from([...head(2), 1, 2]))).toThrow(/cut off/);
  });
});

describe.skipIf(!existsSync(PAK))('stock pak0.pk3', () => {
  let files: GameFiles;
  let mdxBytes: Uint8Array;
  let skeleton: MdxSkeleton;
  let bodies: Map<string, MdmModel>;
  const bone = (name: string): number => skeleton.bones.findIndex((b) => b.name === `Bip01 ${name}`);

  beforeAll(async () => {
    files = await openPk3File(await openAsBlob(PAK));
    mdxBytes = await files.read('animations/human/base/body.mdx');
    skeleton = parseMdx(mdxBytes);
    bodies = new Map();
    for (const c of CHARACTERS) {
      const def = parseChar(text(await files.read(`characters/temperate/${c}.char`)));
      bodies.set(c, parseMdm(await files.read(def.get('mesh')!)));
    }
  });

  it('has the expected skeleton', () => {
    expect(skeleton.bones).toHaveLength(53);
    expect(skeleton.numFrames).toBe(4887);
    expect(() => skeleton.sampleFrame(4887)).toThrow(RangeError);
  });

  it('gives proper rotations in every frame', () => {
    const p = createPose(53);
    let worst = 0;
    for (let f = 0; f < skeleton.numFrames; f++) {
      const m = skeleton.sampleFrame(f, p).rot;
      for (let o = 0; o < m.length; o += 9) {
        for (let i = 0; i < 3; i++) {
          for (let j = i; j < 3; j++) {
            const dot = m[o + i * 3]! * m[o + j * 3]! + m[o + i * 3 + 1]! * m[o + j * 3 + 1]! + m[o + i * 3 + 2]! * m[o + j * 3 + 2]!;
            worst = Math.max(worst, Math.abs(dot - (i === j ? 1 : 0)));
          }
        }
        const det =
          m[o]! * (m[o + 4]! * m[o + 8]! - m[o + 5]! * m[o + 7]!) -
          m[o + 1]! * (m[o + 3]! * m[o + 8]! - m[o + 5]! * m[o + 6]!) +
          m[o + 2]! * (m[o + 3]! * m[o + 7]! - m[o + 4]! * m[o + 6]!);
        worst = Math.max(worst, Math.abs(det - 1));
      }
    }
    expect(worst).toBeLessThan(1e-5);
  });

  // A transposed matrix would still be a rotation, but the child would not stay on the bone's own X axis.
  it('puts the child joint at (parentDist, 0, 0) in the space of limb bones', () => {
    const p = createPose(53);
    for (let f = 0; f < skeleton.numFrames; f += 37) {
      skeleton.sampleFrame(f, p);
      for (const side of ['L', 'R']) {
        for (const [a, b] of [['UpperArm', 'Forearm'], ['Forearm', 'Hand'], ['Thigh', 'Calf'], ['Calf', 'Foot']]) {
          const pa = bone(`${side} ${a}`), ch = bone(`${side} ${b}`);
          const d = [0, 1, 2].map((k) => p.pos[ch * 3 + k]! - p.pos[pa * 3 + k]!);
          const local = [0, 1, 2].map((c) => d.reduce((s, v, k) => s + v * p.rot[pa * 9 + k * 3 + c]!, 0));
          expect(Math.hypot(local[0]! - skeleton.bones[ch]!.parentDist, local[1]!, local[2]!)).toBeLessThan(0.05);
        }
      }
    }
  });

  it('matches a literal port of the engine code (AngleVectors, table sines)', () => {
    const view = new DataView(mdxBytes.buffer, mdxBytes.byteOffset);
    const table = Float32Array.from({ length: 4096 }, (_, i) => Math.sin((i * 2 * Math.PI) / 4096));
    const sin = (a: number): number => table[(a & 65535) >> 4]!;
    const cos = (a: number): number => table[(((a & 65535) >> 4) + 1024) & 4095]!;
    for (const frame of [0, 1094, 2600, 4274, 4886]) {
      const p = skeleton.sampleFrame(frame);
      const base = view.getInt32(80, true) + frame * (52 + 53 * 12);
      const at: number[][] = [];
      for (let b = 0; b < 53; b++) {
        const s = [0, 1, 2, 3, 4, 5].map((i) => view.getInt16(base + 52 + b * 12 + i * 2, true));
        const [pitch, yaw, roll] = s.slice(0, 3).map((x) => (x * 360 / 65536) * (Math.PI / 180)) as [number, number, number];
        const [sp, cp, sy, cy, sr, cr] = [pitch, yaw, roll].flatMap((a) => [Math.sin(a), Math.cos(a)]) as number[];
        const forward = [cp! * cy!, cp! * sy!, -sp!];
        const right = [-1 * sr! * sp! * cy! + -1 * cr! * -sy!, -1 * sr! * sp! * sy! + -1 * cr! * cy!, -1 * sr! * cp!];
        const up = [cr! * sp! * cy! + -sr! * -sy!, cr! * sp! * sy! + -sr! * cy!, cr! * cp!];
        [...forward, ...right.map((x) => -x), ...up].forEach((x, i) => expect(p.rot[b * 9 + i]).toBeCloseTo(x, 5));

        const parent = view.getInt32(view.getInt32(84, true) + b * 80 + 64, true);
        const dist = view.getFloat32(view.getInt32(84, true) + b * 80 + 72, true);
        at[b] = parent < 0
          ? [40, 44, 48].map((o) => view.getFloat32(base + o, true))
          : [cos(s[4]!) * cos(s[5]!), cos(s[4]!) * sin(s[5]!), -sin(s[4]!)].map((d, k) => at[parent]![k]! + dist * d);
        at[b]!.forEach((x, k) => expect(Math.abs(p.pos[b * 3 + k]! - x)).toBeLessThan(0.1)); // sine table steps
      }
    }
  });

  it('has the left side at +Y, feet down and toes forward', () => {
    const { pos } = skeleton.sampleFrame(1094);
    const y = (n: string): number => pos[bone(n) * 3 + 1]!;
    expect(y('L Hand')).toBeGreaterThan(5);
    expect(y('R Hand')).toBeLessThan(-5);
    expect(y('L Foot')).toBeGreaterThan(y('R Foot'));
    expect(pos[bone('Head') * 3 + 2]! - pos[bone('L Foot') * 3 + 2]!).toBeGreaterThan(45);
    expect(pos[bone('L Toe0') * 3]! + pos[bone('R Toe0') * 3]!).toBeGreaterThan(pos[bone('L Foot') * 3]! + pos[bone('R Foot') * 3]! + 5);
  });

  it.each(CHARACTERS)('%s: mesh is sane and stays inside the frame bounds', (name) => {
    const body = bodies.get(name)!;
    expect(body.surfaces.map((s) => s.name).sort()).toEqual(['l_legs', 'u_body', 'u_lfthand', 'u_rthand']);
    for (const s of body.surfaces) {
      const refs = new Set(s.boneReferences);
      expect(s.weightBone.every((b) => b < 53 && refs.has(b))).toBe(true); // global bone numbers
      for (let v = 0; v < s.numVerts; v++) {
        let sum = 0;
        for (let w = s.weightStart[v]!; w < s.weightStart[v + 1]!; w++) sum += s.weight[w]!;
        expect(sum).toBeCloseTo(1, 2);
      }
    }
    for (const frame of [1094, 1704, 2623]) {
      const pose = skeleton.sampleFrame(frame);
      const { min, max } = skeleton.frameBounds(frame);
      let outside = 0, lowest = 0, facing = 0, triangles = 0;
      for (const s of body.surfaces) {
        const pos = new Float32Array(s.numVerts * 3), nor = new Float32Array(s.numVerts * 3);
        skinSurface(s, pose, pos, nor);
        pos.forEach((x, i) => (outside = Math.max(outside, min[i % 3]! - x, x - max[i % 3]!)));
        pos.forEach((x, i) => i % 3 === 2 && (lowest = Math.min(lowest, x)));
        const f = countFacing(s.indices, pos, nor);
        facing += f.clockwise;
        triangles += f.total;
      }
      expect(outside).toBeLessThan(3);
      // The stock bounds are roomy, so also check where the body really is.
      expect(lowest).toBeGreaterThan(-25.5);
      expect(lowest).toBeLessThan(-23.5);
      expect(facing / triangles).toBeGreaterThan(0.95);
      for (const tag of body.tags) {
        const { origin, axis } = tagTransform(tag, pose);
        const d = Math.hypot(...[0, 1, 2].map((k) => origin[k]! - pose.pos[tag.bone * 3 + k]!));
        expect(d).toBeCloseTo(Math.hypot(...tag.offset), 3);
        expect(d).toBeLessThan(18);
        expect(Math.hypot(axis[0]!, axis[1]!, axis[2]!)).toBeCloseTo(1, 2);
      }
      const head = tagTransform(body.tags.find((t) => t.name === 'tag_head')!, pose);
      expect(head.origin[2]).toBeGreaterThan(pose.pos[bone('Neck') * 3 + 2]!);
      if (frame === 1094) expect(head.axis[0]).toBeGreaterThan(0.99); // face looks forward
      expect(head.axis[8]).toBeGreaterThan(0.95); // and is upright
    }
  });

  it('parses every player md3', async () => {
    const names = files.list('models/players/').filter((n) => n.endsWith('.md3'));
    expect(names.length).toBeGreaterThan(15);
    for (const name of names) {
      const m = parseMd3(await files.read(name));
      let clockwise = 0, total = 0;
      for (const s of m.surfaces) {
        const f = countFacing(s.indices, s.positions, s.normals);
        clockwise += f.clockwise;
        total += f.total;
      }
      expect(clockwise / total, name).toBeGreaterThan(0.9);
    }
    const head = parseMd3(await files.read('models/players/hud/head.md3'));
    expect(head.numFrames).toBe(401);
    expect(head.tags[148]!.map((t) => t.name)).toEqual(['tag_mouth']);
  });

  it('loads the clips of body.mdx only', async () => {
    const clips = await loadAnimGroup(files);
    expect(clips.length).toBeGreaterThan(150);
    expect(clips.find((c) => c.name === 'relaxed_idle_no')).toMatchObject({ firstFrame: 1094, length: 219, fps: 15 });
    for (const c of clips) expect(c.firstFrame + c.length, c.name).toBeLessThanOrEqual(skeleton.numFrames);
  });

  it('finds a texture for every surface and rejects cut-off models', async () => {
    const shaders = parseShaders(text(await files.read('scripts/models_players.shader')));
    for (const c of CHARACTERS) {
      const def = parseChar(text(await files.read(`characters/temperate/${c}.char`)));
      const skin = parseSkin(text(await files.read(`${stripExtension(def.get('mesh')!)}_${def.get('skin')}.skin`)));
      for (const s of bodies.get(c)!.surfaces) {
        const name = stripExtension(skin.surfaces.get(s.name)!);
        const image = stripExtension(shaders.get(name)?.map ?? name);
        expect(files.has(`${image}.tga`) || files.has(`${image}.jpg`), image).toBe(true);
      }
    }
    const mdm = await files.read('models/players/temperate/axis/soldier/body.mdm');
    for (const n of [0, 50, 5000, mdm.length - 1500]) expect(() => parseMdm(mdm.subarray(0, n))).toThrow();
    expect(() => parseMdx(mdxBytes.subarray(0, 100000))).toThrow();
    expect(() => parseMd3(mdm)).toThrow();
  });
});

/** Counts triangles whose clockwise side is the one the normals point to. */
function countFacing(indices: Uint16Array, pos: Float32Array, nor: Float32Array): { clockwise: number; total: number } {
  let clockwise = 0, total = 0;
  const at = (a: Float32Array, i: number, k: number): number => a[indices[i]! * 3 + k]!;
  for (let i = 0; i < indices.length; i += 3) {
    const u = [0, 1, 2].map((k) => at(pos, i + 1, k) - at(pos, i, k)) as [number, number, number];
    const w = [0, 1, 2].map((k) => at(pos, i + 2, k) - at(pos, i, k)) as [number, number, number];
    const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    if (Math.hypot(...n) < 1e-4) continue;
    total++;
    if (n.reduce((s, x, k) => s + x * (at(nor, i, k) + at(nor, i + 1, k) + at(nor, i + 2, k)), 0) < 0) clockwise++;
  }
  return { clockwise, total };
}
