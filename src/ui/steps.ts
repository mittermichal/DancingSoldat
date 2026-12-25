export type Mode = 'start' | 'camera' | 'video' | 'motion';

export interface Step {
  id: string;
  name: string;
  tip: string;
}

const STEPS: Record<Mode, Step[]> = {
  start: [],
  camera: [
    { id: 'detect', name: 'Dance', tip: 'Get into the picture and choose how poses are detected' },
    { id: 'adjust', name: 'Adjust', tip: 'Choose the soldier and how he moves' },
    { id: 'save', name: 'Record', tip: 'Record your moves and save them' },
  ],
  video: [
    { id: 'part', name: 'Part', tip: 'Choose the part of the video to use' },
    { id: 'dancer', name: 'Dancer', tip: 'Choose who to follow when there are several people' },
    { id: 'detect', name: 'Analyse', tip: 'Find the poses in the chosen part' },
    { id: 'adjust', name: 'Adjust', tip: 'Check the result, choose the soldier and how he moves' },
    { id: 'save', name: 'Save', tip: 'Save a video or a motion file' },
  ],
  motion: [
    { id: 'motion', name: 'Motion', tip: 'Line the motion up with its video' },
    { id: 'adjust', name: 'Soldier', tip: 'Choose the soldier' },
    { id: 'save', name: 'Save', tip: 'Save a video of it' },
  ],
};

export const stepsFor = (mode: Mode): Step[] => STEPS[mode];

/** `where` lists modes ("video") or single steps ("video:part"), separated by spaces. */
export const isShown = (where: string, mode: Mode, step: string): boolean =>
  where.split(' ').some((w) => w === mode || w === `${mode}:${step}`);
