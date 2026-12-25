/** Text formats: .skin, .char, animation groups, shader scripts. */
import type { AnimationClip, GameFiles } from '../types';

export const normalisePath = (path: string): string => path.trim().replace(/\\/g, '/').toLowerCase();
export const stripExtension = (path: string): string => path.replace(/\.[^./\\]*$/, '');

const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/.*/g, '');

/** Tokens the way COM_Parse sees them; line ends are kept as '\n' tokens. */
const tokenize = (text: string): string[] => {
  const tokens = stripComments(text).match(/"[^"\n]*"|[{}]|\n|[^\s{}"]+/g) ?? [];
  return tokens.map((t) => (t.startsWith('"') ? t.slice(1, -1) : t));
};

export interface Skin {
  /** Surface name (lower case) -> shader name. */
  surfaces: Map<string, string>;
  /** "md3_hat", "md3_back", ... -> model path. */
  models: Map<string, string>;
}

export function parseSkin(text: string): Skin {
  const skin: Skin = { surfaces: new Map(), models: new Map() };
  for (const line of stripComments(text).split(/[\r\n]+/)) {
    const m = /^\s*"?([^",\s]+)"?\s*,\s*"?([^",\s]+)"?/.exec(line);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    if (key.startsWith('tag_')) continue;
    (key.startsWith('md3_') ? skin.models : skin.surfaces).set(key, normalisePath(m[2]!));
  }
  return skin;
}

/** Key/value pairs of a characterDef; keys in lower case. */
export function parseChar(text: string): Map<string, string> {
  const tokens = tokenize(text).filter((t) => t !== '\n');
  if (tokens[0]?.toLowerCase() !== 'characterdef' || tokens[1] !== '{') throw new Error('Not a .char file');
  const out = new Map<string, string>();
  for (let i = 2; i + 1 < tokens.length && tokens[i] !== '}'; i += 2) out.set(tokens[i]!.toLowerCase(), tokens[i + 1]!);
  return out;
}

export interface MdxClip extends AnimationClip {
  /** The .mdx file the frame numbers belong to (lower case). */
  file: string;
  /** Play the frames backwards. */
  reversed: boolean;
}

/**
 * Parses an animation group. The stock one holds only #include lines, so `include` must return those files' text;
 * see loadAnimGroup. Clips of all files are returned, tagged with `file`.
 */
export function parseAnimGroup(text: string, include?: (path: string) => string | undefined): MdxClip[] {
  const expand = (t: string, depth: number): string =>
    stripComments(t).replace(/^[ \t]*#include\s+"([^"\n]+)"/gm, (_, path: string) => {
      const inner = include?.(normalisePath(path));
      if (inner === undefined) throw new Error(`Animation group: missing include ${path}`);
      if (depth > 8) throw new Error('Animation group: includes nested too deep');
      return expand(inner, depth + 1);
    });

  const clips: MdxClip[] = [];
  let file = '';
  for (const line of expand(text, 0).split(/[\r\n]+/)) {
    const animfile = /^\s*animfile\s+"?([^"\s]+)/i.exec(line);
    if (animfile) {
      file = normalisePath(animfile[1]!);
      continue;
    }
    // name, first frame, length, looping, fps, move speed, transition, reversed
    const [name, ...rest] = line.trim().split(/\s+/);
    const [firstFrame, length, loop, fps, , , reversed] = rest.map(Number);
    if (!name || !file || rest.length < 4 || ![firstFrame, length, loop, fps].every(Number.isInteger)) continue;
    if (firstFrame! < 0 || length! < 1 || fps! < 1) continue;
    clips.push({
      name,
      firstFrame: firstFrame!,
      length: length!,
      loopFrames: Math.min(Math.max(loop!, 0), length!),
      fps: fps!,
      file,
      reversed: reversed === 1,
    });
  }
  return clips;
}

export const HUMAN_ANIM_GROUP = 'animations/human_base.anim';
export const HUMAN_BODY_MDX = 'animations/human/base/body.mdx';

/** Reads the group with its includes and keeps the clips that play from `file`. */
export async function loadAnimGroup(files: GameFiles, group = HUMAN_ANIM_GROUP, file = HUMAN_BODY_MDX): Promise<MdxClip[]> {
  const decode = async (name: string): Promise<string> => new TextDecoder().decode(await files.read(name));
  const text = await decode(group);
  const includes = new Map<string, string>();
  for (const [, path] of text.matchAll(/^[ \t]*#include\s+"([^"\n]+)"/gm)) {
    const key = normalisePath(path!);
    // Only the wanted file's clips are read; the others become empty.
    const wanted = stripExtension(key) === stripExtension(file);
    includes.set(key, wanted ? await decode(key) : '');
  }
  return parseAnimGroup(text, (path) => includes.get(path)).filter((clip) => clip.file === file);
}

export interface ShaderDef {
  /** Diffuse image path as written in the script (usually .tga, the file may be a .jpg); null if it has none. */
  map: string | null;
  twoSided: boolean;
  /** Alpha test threshold, 0 = opaque. */
  alphaTest: number;
  blend: boolean;
}

/** Parses a .shader script; keys are lower-case shader names. The first definition of a name wins, as in the engine. */
export function parseShaders(text: string): Map<string, ShaderDef> {
  const out = new Map<string, ShaderDef>();
  const tokens = tokenize(text);
  for (let i = 0; i < tokens.length; ) {
    const name = tokens[i++]!;
    if (name === '\n') continue;
    while (tokens[i] === '\n') i++;
    if (tokens[i] !== '{') continue;
    i++;

    const key = normalisePath(name);
    const def: ShaderDef = { map: null, twoSided: false, alphaTest: 0, blend: false };
    let stageMap: string | null = null;
    let stageBlend = false;
    let stageAlpha = 0;
    let envMapped = false;
    for (let depth = 1; depth > 0 && i < tokens.length; ) {
      const token = tokens[i++]!.toLowerCase();
      if (token === '{') {
        depth++;
        stageMap = null;
        stageBlend = envMapped = false;
        stageAlpha = 0;
        continue;
      }
      if (token === '}') {
        depth--;
        // The diffuse image is the first stage with a real image that is not a reflection.
        if (depth === 1 && stageMap && !envMapped && !def.map) {
          def.map = stageMap;
          def.blend = stageBlend;
          def.alphaTest = stageAlpha;
        }
        continue;
      }
      if (token === '\n') continue;
      const args: string[] = [];
      while (i < tokens.length && !['\n', '{', '}'].includes(tokens[i]!)) args.push(tokens[i++]!);
      const arg = (args[0] ?? '').toLowerCase();
      if (token === 'cull') def.twoSided = ['none', 'disable', 'twosided'].includes(arg);
      else if (token.startsWith('implicit')) {
        def.map = arg === '' || arg === '-' ? key : normalisePath(arg);
        if (token === 'implicitmask') def.alphaTest = 0.5;
        else if (token === 'implicitblend') def.blend = true;
      } else if (token === 'map' || token === 'clampmap') {
        if (arg && !arg.startsWith('$')) stageMap = normalisePath(arg);
      } else if (token === 'animmap') stageMap = args[1] ? normalisePath(args[1]) : null;
      else if (token === 'tcgen') envMapped = arg === 'environment';
      else if (token === 'blendfunc') stageBlend = true;
      else if (token === 'alphafunc') stageAlpha = arg === 'gt0' ? 1 / 255 : 0.5;
    }
    if (!out.has(key)) out.set(key, def);
  }
  return out;
}
