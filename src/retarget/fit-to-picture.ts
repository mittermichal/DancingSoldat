import { JOINT_INDEX, type JointName, type PoseFrame, type Skeleton, type SkeletonPose, type Vec3 } from '../types';

const PAIRS: [string, string][] = [
  ['UpperArm', 'Shoulder'], ['Forearm', 'Elbow'], ['Hand', 'Wrist'], ['Thigh', 'Hip'], ['Calf', 'Knee'], ['Foot', 'Ankle'],
];

/**
 * Finds where a posed character has to stand in front of the camera (at the origin, looking along -X) so that its joints
 * cover the detected ones in the picture as well as possible. `focal` is in picture heights, `aspect` is width / height.
 * This also makes both the same size in the picture, whatever the real distance was. Null when too little is visible.
 */
export function createPictureFit(skeleton: Skeleton): (pose: SkeletonPose, frame: PoseFrame, focal: number, aspect: number) => Vec3 | null {
  const joints = [['L', 'left'], ['R', 'right']].flatMap(([side, name]) =>
    PAIRS.map(([bone, joint]) => ({
      bone: skeleton.bones.findIndex((b) => b.name.toLowerCase() === `bip01 ${side} ${bone}`.toLowerCase()),
      joint: JOINT_INDEX[`${name}${joint}` as JointName],
    })),
  ).filter((j) => j.bone >= 0);

  return (pose, frame, focal, aspect) => {
    // Joint i is seen at u = (y + ty) / (D - x), v = (z + tz) / (D - x): linear in ty, tz and the distance D.
    let n = 0, su = 0, sv = 0, sq = 0, sa = 0, sb = 0, sr = 0, seen = 0;
    for (const { bone, joint } of joints) {
      const w = frame.confidence[joint]!;
      if (w < 0.3) continue;
      const u = ((frame.image[joint * 2]! - 0.5) * aspect) / focal;
      const v = (0.5 - frame.image[joint * 2 + 1]!) / focal;
      const [x, y, z] = [pose.pos[bone * 3]!, pose.pos[bone * 3 + 1]!, pose.pos[bone * 3 + 2]!];
      const a = u * x + y; // u * D - ty = a
      const b = v * x + z; // v * D - tz = b
      seen++;
      n += w;
      su += w * u;
      sv += w * v;
      sq += w * (u * u + v * v);
      sa += w * a;
      sb += w * b;
      sr += w * (u * a + v * b);
    }
    if (seen < 4) return null;
    const spread = sq - (su * su + sv * sv) / n;
    const distance = (sr - (su * sa + sv * sb) / n) / spread;
    if (!(spread > 1e-9) || !(distance > 40)) return null;
    return [-distance, (su * distance - sa) / n, (sv * distance - sb) / n];
  };
}
