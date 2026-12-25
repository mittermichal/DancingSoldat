/** CPU skinning, same maths as RB_MDM_SurfaceAnim and R_MDM_GetBoneTag in the engine. */
import type { SkeletonPose, Vec3 } from '../types';
import type { MdmSurface, MdmTag } from './mdm';

/** Writes 3 floats per vertex to outPos and outNormal, in ET model space. */
export function skinSurface(surface: MdmSurface, pose: SkeletonPose, outPos: Float32Array, outNormal: Float32Array): void {
  const { rot, pos } = pose;
  const { numVerts, weightStart, weightBone, weight, weightOffset, normals } = surface;
  for (let v = 0, w = 0; v < numVerts; v++) {
    // The engine turns the normal with the first bone only.
    const n = weightBone[w]! * 9;
    const nx = normals[v * 3]!, ny = normals[v * 3 + 1]!, nz = normals[v * 3 + 2]!;
    outNormal[v * 3] = rot[n]! * nx + rot[n + 1]! * ny + rot[n + 2]! * nz;
    outNormal[v * 3 + 1] = rot[n + 3]! * nx + rot[n + 4]! * ny + rot[n + 5]! * nz;
    outNormal[v * 3 + 2] = rot[n + 6]! * nx + rot[n + 7]! * ny + rot[n + 8]! * nz;

    let x = 0, y = 0, z = 0;
    for (const end = weightStart[v + 1]!; w < end; w++) {
      const b = weightBone[w]!;
      const m = b * 9, p = b * 3, s = weight[w]!;
      const ox = weightOffset[w * 3]!, oy = weightOffset[w * 3 + 1]!, oz = weightOffset[w * 3 + 2]!;
      x += s * (rot[m]! * ox + rot[m + 1]! * oy + rot[m + 2]! * oz + pos[p]!);
      y += s * (rot[m + 3]! * ox + rot[m + 4]! * oy + rot[m + 5]! * oz + pos[p + 1]!);
      z += s * (rot[m + 6]! * ox + rot[m + 7]! * oy + rot[m + 8]! * oz + pos[p + 2]!);
    }
    outPos[v * 3] = x;
    outPos[v * 3 + 1] = y;
    outPos[v * 3 + 2] = z;
  }
}

export interface TagTransform {
  origin: Vec3;
  /** Three basis vectors in model space, one after the other. */
  axis: number[];
}

export function tagTransform(tag: MdmTag, pose: SkeletonPose): TagTransform {
  const m = tag.bone * 9;
  const turn = (x: number, y: number, z: number): Vec3 => [
    pose.rot[m]! * x + pose.rot[m + 1]! * y + pose.rot[m + 2]! * z,
    pose.rot[m + 3]! * x + pose.rot[m + 4]! * y + pose.rot[m + 5]! * z,
    pose.rot[m + 6]! * x + pose.rot[m + 7]! * y + pose.rot[m + 8]! * z,
  ];
  const origin = turn(...tag.offset);
  for (let k = 0; k < 3; k++) origin[k]! += pose.pos[tag.bone * 3 + k]!;
  const a = tag.axis;
  return { origin, axis: [0, 3, 6].flatMap((j) => turn(a[j]!, a[j + 1]!, a[j + 2]!)) };
}
