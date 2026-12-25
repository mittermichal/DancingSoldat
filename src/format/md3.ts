/** MD3: vertex-animated model (head, helmets, backpacks). */
import type { Vec3 } from '../types';
import { Reader, readTriangles } from './reader';

export interface Md3Surface {
  name: string; // lower case, LOD suffix removed
  shader: string; // embedded shader name, may be ''
  numVerts: number;
  /** Original winding: clockwise seen from outside. */
  indices: Uint16Array;
  /** 2 per vertex, v = 0 is the TOP row of the image. */
  uvs: Float32Array;
  /** 3 per vertex per frame. */
  positions: Float32Array;
  normals: Float32Array;
}

export interface Md3Tag {
  name: string;
  origin: Vec3;
  /** Three basis vectors, one after the other. */
  axis: number[];
}

export interface Md3Model {
  numFrames: number;
  surfaces: Md3Surface[];
  /** tags[frame][i] */
  tags: Md3Tag[][];
}

const XYZ_SCALE = 1 / 64;

export function parseMd3(bytes: Uint8Array): Md3Model {
  const r = new Reader(bytes, 'MD3');
  r.header(108, 'IDP3', 15);
  const numFrames = r.count(76, 1024, 'frame count');
  const numTags = r.count(80, 128, 'tag count');
  const numSurfaces = r.count(84, 32, 'surface count');
  if (numFrames === 0) r.fail('no frames');

  const ofsTags = r.i32(96);
  r.range(ofsTags, numFrames * numTags, 112, 'tags');
  const tags = Array.from({ length: numFrames }, (_, f) =>
    Array.from({ length: numTags }, (_, t): Md3Tag => {
      const at = ofsTags + (f * numTags + t) * 112;
      return {
        name: r.str(at),
        origin: [r.f32(at + 64), r.f32(at + 68), r.f32(at + 72)],
        axis: Array.from({ length: 9 }, (_, k) => r.f32(at + 76 + k * 4)),
      };
    }),
  );

  const surfaces: Md3Surface[] = [];
  let at = r.i32(100);
  for (let i = 0; i < numSurfaces; i++) {
    r.range(at, 1, 108, 'surface');
    surfaces.push(readSurface(r, at, numFrames));
    const size = r.i32(at + 104);
    if (size <= 0) r.fail('bad surface size');
    at += size;
  }
  return { numFrames, surfaces, tags };
}

function readSurface(r: Reader, base: number, numFrames: number): Md3Surface {
  if (r.i32(base + 72) !== numFrames) r.fail('surface has another frame count');
  const numShaders = r.count(base + 76, 256, 'shader count');
  const numVerts = r.count(base + 80, 4096, 'vertex count');
  const numTriangles = r.count(base + 84, 8192, 'triangle count');
  const ofsShaders = base + r.i32(base + 92);
  const ofsSt = base + r.i32(base + 96);
  const ofsXyz = base + r.i32(base + 100);
  r.range(ofsShaders, numShaders, 68, 'shaders');
  r.range(ofsSt, numVerts, 8, 'texture coordinates');
  r.range(ofsXyz, numVerts * numFrames, 8, 'vertices');

  const uvs = Float32Array.from({ length: numVerts * 2 }, (_, i) => r.f32(ofsSt + i * 4));
  const positions = new Float32Array(numVerts * numFrames * 3);
  const normals = new Float32Array(positions.length);
  for (let i = 0; i < numVerts * numFrames; i++) {
    const at = ofsXyz + i * 8;
    for (let k = 0; k < 3; k++) positions[i * 3 + k] = r.i16(at + k * 2) * XYZ_SCALE;
    const lng = (r.bytes[at + 6]! * Math.PI) / 128;
    const lat = (r.bytes[at + 7]! * Math.PI) / 128;
    normals[i * 3] = Math.cos(lat) * Math.sin(lng);
    normals[i * 3 + 1] = Math.sin(lat) * Math.sin(lng);
    normals[i * 3 + 2] = Math.cos(lng);
  }

  return {
    name: r.str(base + 4).toLowerCase().replace(/(.)_.$/, '$1'), // the engine cuts a trailing "_1"
    shader: numShaders ? r.str(ofsShaders) : '',
    numVerts,
    indices: readTriangles(r, base + r.i32(base + 88), numTriangles, numVerts),
    uvs,
    positions,
    normals,
  };
}
