import { JOINT_INDEX, type JointName, type PoseFrame } from '../types';

const LEFT = '#ff9f43';
const RIGHT = '#38bdf8';
const CENTRE = '#f8fafc';

const SIDE_BONES: [string, string][] = [
  ['Shoulder', 'Elbow'], ['Elbow', 'Wrist'], ['Wrist', 'Index'], ['Wrist', 'Pinky'], ['Wrist', 'Thumb'], ['Index', 'Pinky'],
  ['Shoulder', 'Hip'], ['Hip', 'Knee'], ['Knee', 'Ankle'], ['Ankle', 'Heel'], ['Heel', 'FootIndex'], ['Ankle', 'FootIndex'],
];
const bone = (a: string, b: string, colour: string) =>
  [JOINT_INDEX[a as JointName], JOINT_INDEX[b as JointName], colour] as const;
const BONES = [
  bone('leftShoulder', 'rightShoulder', CENTRE), bone('leftHip', 'rightHip', CENTRE),
  bone('nose', 'leftEye', CENTRE), bone('nose', 'rightEye', CENTRE),
  bone('leftEye', 'leftEar', CENTRE), bone('rightEye', 'rightEar', CENTRE),
  ...SIDE_BONES.map(([a, b]) => bone(`left${a}`, `left${b}`, LEFT)),
  ...SIDE_BONES.map(([a, b]) => bone(`right${a}`, `right${b}`, RIGHT)),
];

/**
 * Draws the 2D skeleton over an image shown at `width` x `height` canvas units. Orange is the person's left, blue their
 * right; uncertain joints fade out. Does not clear the canvas.
 */
export function drawPoseOverlay(ctx: CanvasRenderingContext2D, frame: PoseFrame, width: number, height: number): void {
  const x = (i: number) => frame.image[i * 2]! * width;
  const y = (i: number) => frame.image[i * 2 + 1]! * height;
  const alpha = (c: number) => Math.min(1, Math.max(0.15, c * 1.25));
  const line = Math.max(1.5, Math.min(width, height) / 160);
  ctx.save();
  ctx.lineCap = 'round';
  for (const [a, b, colour] of BONES) {
    ctx.globalAlpha = alpha(Math.min(frame.confidence[a]!, frame.confidence[b]!));
    ctx.beginPath();
    ctx.moveTo(x(a), y(a));
    ctx.lineTo(x(b), y(b));
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)';
    ctx.lineWidth = line * 2;
    ctx.stroke();
    ctx.strokeStyle = colour;
    ctx.lineWidth = line;
    ctx.stroke();
  }
  ctx.fillStyle = CENTRE;
  for (let i = 0; i < frame.confidence.length; i++) {
    ctx.globalAlpha = alpha(frame.confidence[i]!);
    ctx.beginPath();
    ctx.arc(x(i), y(i), line * 0.9, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}
