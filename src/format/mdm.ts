/** MDM: skinned mesh and bone tags, without any animation data. */
import type { Vec3 } from '../types';
import { Reader, readTriangles } from './reader';

export interface MdmSurface {
  name: string; // lower case, as the engine matches it against .skin files
  shader: string;
  numVerts: number;
  /** Original winding: clockwise seen from outside. */
  indices: Uint16Array;
  /** 2 per vertex, v = 0 is the TOP row of the image. */
  uvs: Float32Array;
  /** Normal in the space of the vertex's first bone, 3 per vertex. */
  normals: Float32Array;
  /** Weights of vertex i are [weightStart[i], weightStart[i + 1]). */
  weightStart: Uint32Array;
  weightBone: Uint8Array; // index into the skeleton's bones (NOT into boneReferences)
  weight: Float32Array;
  weightOffset: Float32Array; // 3 per weight, in bone space
  /** All bones this surface depends on (parents included). */
  boneReferences: number[];
}

export interface MdmTag {
  name: string;
  bone: number;
  /** Three basis vectors in bone space, one after the other: axis[j * 3 + k] is component k of vector j. */
  axis: number[];
  offset: Vec3;
}

export interface MdmModel {
  surfaces: MdmSurface[];
  tags: MdmTag[];
}

const MAX_WEIGHTS = 16;
const MAX_BONES = 128;

export function parseMdm(bytes: Uint8Array): MdmModel {
  const r = new Reader(bytes, 'MDM');
  r.header(100, 'MDMW', 3);
  const numSurfaces = r.count(80, 32, 'surface count');
  const numTags = r.count(88, 128, 'tag count');

  const surfaces: MdmSurface[] = [];
  let at = r.i32(84);
  for (let i = 0; i < numSurfaces; i++) {
    r.range(at, 1, 176, 'surface');
    surfaces.push(readSurface(r, at));
    at = next(r, at, 172);
  }

  const tags: MdmTag[] = [];
  at = r.i32(92);
  for (let i = 0; i < numTags; i++) {
    r.range(at, 1, 128, 'tag');
    tags.push({
      name: r.str(at),
      axis: Array.from({ length: 9 }, (_, k) => r.f32(at + 64 + k * 4)),
      bone: boneIndex(r, at + 100),
      offset: [r.f32(at + 104), r.f32(at + 108), r.f32(at + 112)],
    });
    at = next(r, at, 124);
  }
  return { surfaces, tags };
}

function next(r: Reader, at: number, field: number): number {
  const size = r.i32(at + field);
  return size > 0 ? at + size : r.fail('bad chunk size');
}

function boneIndex(r: Reader, at: number): number {
  const bone = r.i32(at);
  return bone >= 0 && bone < MAX_BONES ? bone : r.fail(`bad bone index ${bone}`);
}

function readSurface(r: Reader, base: number): MdmSurface {
  const numVerts = r.count(base + 144, 6000, 'vertex count');
  const numTriangles = r.count(base + 152, 8192, 'triangle count');
  const numRefs = r.count(base + 164, MAX_BONES, 'bone reference count');
  const ofsRefs = base + r.i32(base + 168);
  r.range(ofsRefs, numRefs, 4, 'bone references');

  const normals = new Float32Array(numVerts * 3);
  const uvs = new Float32Array(numVerts * 2);
  const weightStart = new Uint32Array(numVerts + 1);
  const bone: number[] = [];
  const weight: number[] = [];
  const offset: number[] = [];

  let at = base + r.i32(base + 148);
  for (let v = 0; v < numVerts; v++) {
    r.range(at, 1, 24, 'vertex');
    for (let k = 0; k < 3; k++) normals[v * 3 + k] = r.f32(at + k * 4);
    uvs[v * 2] = r.f32(at + 12);
    uvs[v * 2 + 1] = r.f32(at + 16);
    const n = r.count(at + 20, MAX_WEIGHTS, 'weight count');
    if (n === 0) r.fail('vertex without weights');
    at += 24;
    r.range(at, n, 20, 'weights');
    for (let w = 0; w < n; w++, at += 20) {
      bone.push(boneIndex(r, at));
      weight.push(r.f32(at + 4));
      offset.push(r.f32(at + 8), r.f32(at + 12), r.f32(at + 16));
    }
    weightStart[v + 1] = bone.length;
  }

  return {
    name: r.str(base + 4).toLowerCase(),
    shader: r.str(base + 68),
    numVerts,
    indices: readTriangles(r, base + r.i32(base + 156), numTriangles, numVerts),
    uvs,
    normals,
    weightStart,
    weightBone: Uint8Array.from(bone),
    weight: Float32Array.from(weight),
    weightOffset: Float32Array.from(offset),
    boneReferences: Array.from({ length: numRefs }, (_, i) => boneIndex(r, ofsRefs + i * 4)),
  };
}
