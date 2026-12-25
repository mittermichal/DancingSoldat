/** Loads everything a character needs and builds its three.js objects, in ET space. */
import {
  BufferAttribute, BufferGeometry, DataTexture, DoubleSide, DynamicDrawUsage, FrontSide, Group,
  LinearFilter, LinearMipmapLinearFilter, Matrix4, Mesh, MeshLambertMaterial, RepeatWrapping, SRGBColorSpace, Texture, Vector3,
} from 'three';
import { prefetch } from '../assets/pk3';
import {
  normalisePath, parseChar, parseMd3, parseMdm, parseMdx, parseShaders, parseSkin, parseTga, skinSurface, stripExtension,
  tagTransform, HUMAN_BODY_MDX, type Md3Model, type MdmModel, type MdmTag, type ShaderDef, type Skin,
} from '../format';
import type { GameFiles, ProgressFn, Skeleton, SkeletonPose } from '../types';
import { DEFAULT_LOOK, faceFrames, HIGHEST_RANK, type Look } from './look';

export type Team = 'axis' | 'allied';
export type SoldierClass = 'soldier' | 'medic' | 'engineer' | 'fieldops' | 'cvops';

/** The only scripts of the stock pak that define player model shaders. */
const SHADER_SCRIPTS = ['scripts/models_players.shader', 'scripts/gfx_hud.shader'];

/** Accessory -> tag, from cg_character.c and CG_Player. */
const BODY_ACCESSORIES: Record<string, string> = {
  md3_beltr: 'tag_bright', // sic, the engine swaps these two
  md3_beltl: 'tag_bleft',
  md3_belt: 'tag_ubelt',
  md3_back: 'tag_back',
  md3_weapon: 'tag_weapon',
  md3_weapon2: 'tag_weapon2',
};
const HEAD_ACCESSORIES = ['md3_hat', 'md3_hat2', 'md3_hat3', 'md3_rank'];
const HEAD_TAG = 'tag_mouth';

/** Badges of the stock pak, for both teams. Rank 1 has none, as in the game. */
const rankShader = (rank: number): string => `models/players/temperate/common/rank${rank}`;
const RANKS = Array.from({ length: HIGHEST_RANK - 1 }, (_, i) => i + 2);

/** A second skin over the head: blood with a transparent background. */
const bloodShader = (level: number): string => `models/players/hud/damagedskins/blood0${level}`;
const BLOOD_LEVELS = [1, 2, 3, 4];

const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

// The skeleton is the same for all characters, and big.
const skeletons = new WeakMap<GameFiles, Promise<Skeleton>>();
function loadSkeleton(files: GameFiles): Promise<Skeleton> {
  let skeleton = skeletons.get(files);
  if (!skeleton) {
    skeleton = files.read(HUMAN_BODY_MDX).then(parseMdx);
    skeleton.catch(() => skeletons.delete(files));
    skeletons.set(files, skeleton);
  }
  return skeleton;
}

interface Part {
  model: Md3Model;
  skin: Skin | null;
}

interface Body {
  model: MdmModel;
  skin: Skin;
}

export async function loadCharacter(files: GameFiles, team: Team, cls: SoldierClass, onProgress?: ProgressFn): Promise<Character> {
  // Three rounds, because each file names the next ones: definition, then models and skins, then textures.
  const charFile = `characters/temperate/${team}/${cls}.char`;
  const folder = `models/players/temperate/${team}/`;
  const guesses = [`${folder}${cls}/body.mdm`, `${folder}${cls}/body_${cls}.skin`];
  await prefetch(files, [charFile, ...SHADER_SCRIPTS, HUMAN_BODY_MDX, 'animations/human_base.anim', 'animations/human/base/body.aninc', ...guesses], onProgress);

  const def = parseChar(decode(await files.read(charFile)));
  const need = (key: string): string => {
    const value = def.get(key);
    if (!value) throw new Error(`${charFile}: no "${key}"`);
    return normalisePath(value);
  };
  const readSkin = async (name: string): Promise<Skin | null> =>
    files.has(name) ? parseSkin(decode(await files.read(name))) : null;

  const skinName = need('skin');
  const meshFile = need('mesh');
  const headFile = need('hudhead');
  const headSkinFile = need('hudheadskin');
  const bodySkin = await readSkin(`${stripExtension(meshFile)}_${skinName}.skin`);
  if (!bodySkin) throw new Error(`${charFile}: skin "${skinName}" not found`);

  // What is left of a corpse after a covert ops took its uniform.
  const bareFile = def.has('undressedcorpsemodel') ? need('undressedcorpsemodel') : '';
  const bareSkin = bareFile && files.has(bareFile) ? await readSkin(`${stripExtension(bareFile)}_${def.get('undressedcorpseskin')}.skin`) : null;

  const accessorySkin = (model: string): string => `${stripExtension(model)}_${skinName}.skin`;
  const accessories = [...bodySkin.models].filter(([type, model]) => (type in BODY_ACCESSORIES || HEAD_ACCESSORIES.includes(type)) && files.has(model));
  await prefetch(files, [meshFile, ...(bareSkin ? [bareFile] : []), headFile, headSkinFile, ...accessories.flatMap(([, model]) => [model, accessorySkin(model)])], onProgress);

  const shaders = new Map<string, ShaderDef>();
  for (const script of SHADER_SCRIPTS) {
    if (!files.has(script)) continue;
    for (const [name, shader] of parseShaders(decode(await files.read(script)))) if (!shaders.has(name)) shaders.set(name, shader);
  }

  const body: Body = { model: parseMdm(await files.read(meshFile)), skin: bodySkin };
  const bare: Body | null = bareSkin && { model: parseMdm(await files.read(bareFile)), skin: bareSkin };
  const bodies = bare ? [body, bare] : [body];
  const head: Part = { model: parseMd3(await files.read(headFile)), skin: await readSkin(headSkinFile) };
  const parts = new Map<string, Part>();
  for (const [type, model] of accessories) {
    parts.set(type, { model: parseMd3(await files.read(model)), skin: await readSkin(accessorySkin(model)) });
  }

  const skeleton = await loadSkeleton(files);
  for (const { model } of bodies) {
    const maxBone = Math.max(...model.tags.map((t) => t.bone), ...model.surfaces.flatMap((s) => [...s.weightBone]));
    if (maxBone >= skeleton.bones.length) throw new Error(`${model === body.model ? meshFile : bareFile}: does not fit the skeleton`);
  }

  // shader names of all surfaces, then their images in one go
  const names = new Set<string>(BLOOD_LEVELS.map(bloodShader));
  if (parts.has('md3_rank')) for (const rank of RANKS) names.add(rankShader(rank));
  for (const { model, skin } of [...bodies, head, ...[...parts].filter(([type]) => type !== 'md3_rank').map(([, part]) => part)]) for (const s of model.surfaces) names.add(shaderName(skin, s.name, s.shader));
  const images = new Map([...names].map((n) => [n, findImage(files, shaders.get(n)?.map ?? n)]));
  await prefetch(files, [...images.values()].filter((f) => f !== null), onProgress);

  const materials = new MaterialSet();
  try {
    await Promise.all([...names].map((name) => materials.load(files, name, images.get(name) ?? null, shaders.get(name))));
    return new Character(skeleton, body, bare, head, parts, materials);
  } catch (error) {
    materials.dispose();
    throw error;
  }
}

function shaderName(skin: Skin | null, surface: string, embedded: string): string {
  return stripExtension(skin?.surfaces.get(surface) ?? normalisePath(embedded));
}

/** The engine ignores the extension given and takes whichever file exists. */
function findImage(files: GameFiles, name: string): string | null {
  const base = stripExtension(name);
  return ['.tga', '.jpg', '.jpeg'].map((e) => base + e).find((f) => files.has(f)) ?? null;
}

class MaterialSet {
  private readonly materials = new Map<string, MeshLambertMaterial>();
  private readonly textures: Texture[] = [];

  async load(files: GameFiles, name: string, image: string | null, shader: ShaderDef | undefined): Promise<void> {
    const texture = image ? await loadTexture(await files.read(image), image.endsWith('.tga')) : null;
    if (texture) this.textures.push(texture);
    else console.warn(`No texture for "${name}"`);
    this.materials.set(name, new MeshLambertMaterial({
      name,
      map: texture,
      color: texture ? 0xffffff : 0x808080,
      side: shader?.twoSided ? DoubleSide : FrontSide,
      // Without this three.js draws shadows from back faces only, and thin parts leak light.
      shadowSide: DoubleSide,
      alphaTest: shader?.alphaTest ?? 0,
      transparent: shader?.blend ?? false,
      // Blended images lie on top of another surface: blood on the head.
      depthWrite: !shader?.blend,
      polygonOffset: shader?.blend ?? false,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -2,
    }));
  }

  get(name: string): MeshLambertMaterial {
    return this.materials.get(name)!;
  }

  dispose(): void {
    this.materials.forEach((m) => m.dispose());
    this.textures.forEach((t) => {
      t.dispose();
      if (typeof ImageBitmap !== 'undefined' && t.image instanceof ImageBitmap) t.image.close();
    });
  }
}

/** Both kinds end up with the top row first and v = 0 at the top, which is what ET's texture coordinates mean. */
async function loadTexture(bytes: Uint8Array, tga: boolean): Promise<Texture> {
  let texture: Texture;
  if (tga) {
    const { data, width, height } = parseTga(bytes);
    texture = new DataTexture(data as Uint8Array<ArrayBuffer>, width, height);
  } else {
    texture = new Texture(await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' }), { colorSpaceConversion: 'none' }));
  }
  texture.flipY = false;
  texture.colorSpace = SRGBColorSpace;
  texture.wrapS = texture.wrapT = RepeatWrapping;
  texture.magFilter = LinearFilter;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  return texture;
}

/** id Tech 3 front faces are clockwise, three.js wants counter-clockwise. */
function flipWinding(indices: Uint16Array): Uint16Array {
  const out = indices.slice();
  for (let i = 0; i < out.length; i += 3) [out[i + 1], out[i + 2]] = [out[i + 2]!, out[i + 1]!];
  return out;
}

function createMesh(name: string, indices: Uint16Array, uvs: Float32Array, vertices: number, material: MeshLambertMaterial): Mesh<BufferGeometry> {
  const geometry = new BufferGeometry();
  geometry.setIndex(new BufferAttribute(flipWinding(indices), 1));
  geometry.setAttribute('uv', new BufferAttribute(uvs, 2));
  for (const attribute of ['position', 'normal']) {
    geometry.setAttribute(attribute, new BufferAttribute(new Float32Array(vertices * 3), 3).setUsage(DynamicDrawUsage));
  }
  const mesh = new Mesh(geometry, material);
  mesh.name = name;
  mesh.frustumCulled = false; // vertices move, bounds would be stale
  mesh.castShadow = mesh.receiveShadow = true;
  return mesh;
}

const array = (mesh: Mesh<BufferGeometry>, name: string): Float32Array => mesh.geometry.getAttribute(name).array as Float32Array;

/** Engine tags keep their basis vectors in rows; three.js wants them in columns. */
function setTag(matrix: Matrix4, origin: ArrayLike<number>, a: ArrayLike<number>): void {
  matrix.makeBasis(new Vector3(a[0], a[1], a[2]), new Vector3(a[3], a[4], a[5]), new Vector3(a[6], a[7], a[8]));
  matrix.setPosition(origin[0]!, origin[1]!, origin[2]!);
}

function attachment(name: string): Group {
  const group = new Group();
  group.name = name;
  group.matrixAutoUpdate = false;
  return group;
}

/** An md3 with its meshes; frames can be blended. */
class Md3Object {
  readonly group: Group;
  readonly meshes: Mesh<BufferGeometry>[];

  constructor(name: string, readonly part: Part, material: (surface: string, embedded: string) => MeshLambertMaterial) {
    this.group = attachment(name);
    this.meshes = part.model.surfaces.map((s) => createMesh(s.name, s.indices, s.uvs, s.numVerts, material(s.name, s.shader)));
    this.group.add(...this.meshes);
    this.setFrame(0, 0, 0);
  }

  setFrame(from: number, to: number, blend: number): void {
    this.part.model.surfaces.forEach((s, i) => {
      const mesh = this.meshes[i]!;
      const size = s.numVerts * 3;
      for (const [name, source] of [['position', s.positions], ['normal', s.normals]] as const) {
        const out = array(mesh, name);
        for (let k = 0; k < size; k++) {
          const a = source[from * size + k]!;
          out[k] = a + (source[to * size + k]! - a) * blend;
        }
        mesh.geometry.getAttribute(name).needsUpdate = true;
      }
    });
  }
}

/** A skinned body with its meshes. */
class BodyObject {
  readonly group = new Group();
  private readonly meshes: Mesh<BufferGeometry>[];

  constructor(private readonly body: Body, materials: MaterialSet) {
    this.meshes = body.model.surfaces.map((s) =>
      createMesh(s.name, s.indices, s.uvs, s.numVerts, materials.get(shaderName(body.skin, s.name, s.shader))));
    this.group.add(...this.meshes);
  }

  setPose(pose: SkeletonPose): void {
    this.body.model.surfaces.forEach((surface, i) => {
      const mesh = this.meshes[i]!;
      skinSurface(surface, pose, array(mesh, 'position'), array(mesh, 'normal'));
      mesh.geometry.getAttribute('position').needsUpdate = true;
      mesh.geometry.getAttribute('normal').needsUpdate = true;
    });
  }
}

export class Character {
  readonly group = new Group();
  private readonly dressed: BodyObject;
  private readonly bare: BodyObject | null;
  private readonly head: Md3Object;
  private readonly blood: Mesh<BufferGeometry>[] = [];
  private readonly accessories = new Map<string, Md3Object>();
  private readonly tagged: { tag: MdmTag; group: Group }[] = [];
  private look: Look = DEFAULT_LOOK;

  constructor(
    readonly skeleton: Skeleton,
    private readonly body: Body,
    bare: Body | null,
    head: Part,
    parts: Map<string, Part>,
    private readonly materials: MaterialSet,
  ) {
    this.dressed = new BodyObject(body, materials);
    this.bare = bare && new BodyObject(bare, materials);
    this.group.add(this.dressed.group);
    if (this.bare) this.group.add(this.bare.group);

    this.head = new Md3Object('head', head, (surface, embedded) => materials.get(shaderName(head.skin, surface, embedded)));
    for (const mesh of this.head.meshes.filter((m) => m.name === 'head')) {
      const blood = new Mesh(mesh.geometry, materials.get(bloodShader(1))); // shares the shape, so it follows the expression
      blood.name = 'blood';
      blood.frustumCulled = false;
      blood.receiveShadow = true;
      this.blood.push(blood);
      this.head.group.add(blood);
    }
    this.attach('tag_head', this.head.group);
    for (const [type, part] of parts) {
      const object = new Md3Object(type, part, (surface, embedded) =>
        materials.get(type === 'md3_rank' ? rankShader(HIGHEST_RANK) : shaderName(part.skin, surface, embedded)));
      this.accessories.set(type, object);
      if (HEAD_ACCESSORIES.includes(type)) this.head.group.add(object.group);
      else this.attach(BODY_ACCESSORIES[type]!, object.group);
    }
    this.setLook(DEFAULT_LOOK);
  }

  private attach(tagName: string, group: Group): void {
    const tag = this.body.model.tags.find((t) => t.name === tagName);
    if (!tag) return;
    this.tagged.push({ tag, group });
    this.group.add(group);
  }

  setPose(pose: SkeletonPose): void {
    // Both, so that switching works without a new pose; they are small.
    this.dressed.setPose(pose);
    this.bare?.setPose(pose);
    for (const { tag, group } of this.tagged) {
      const { origin, axis } = tagTransform(tag, pose);
      setTag(group.matrix, origin, axis);
      group.matrixWorldNeedsUpdate = true;
    }
  }

  /** The expression, with its eye movement and blinking; what is worn on the head follows the head's own tag. */
  animateHead(seconds: number): void {
    const { model } = this.head.part;
    const { from, to, blend } = faceFrames(this.look.face, seconds, model.numFrames);
    this.head.setFrame(from, to, blend);
    const tag = model.tags[blend < 0.5 ? from : to]!.find((x) => x.name === HEAD_TAG);
    for (const type of HEAD_ACCESSORIES) {
      const group = this.accessories.get(type)?.group;
      if (!group) continue;
      group.visible = tag !== undefined && this.wears(type);
      if (!tag) continue;
      setTag(group.matrix, tag.origin, tag.axis);
      group.matrixWorldNeedsUpdate = true;
    }
  }

  /** Like the game after a headshot, no helmet means no badge either, but md3_hat2 and md3_hat3 stay. */
  private wears(type: string): boolean {
    const { helmet, backpack, rank } = this.look;
    if (type === 'md3_hat') return helmet;
    if (type === 'md3_rank') return helmet && rank > 1;
    return type !== 'md3_back' || backpack;
  }

  setLook(look: Look): void {
    this.look = look;
    const bare = look.stolenUniform && this.bare !== null;
    this.dressed.group.visible = !bare;
    if (this.bare) this.bare.group.visible = bare;
    for (const [type, { group, meshes }] of this.accessories) {
      group.visible = this.wears(type);
      if (type === 'md3_rank' && look.rank > 1) for (const mesh of meshes) mesh.material = this.materials.get(rankShader(look.rank));
    }
    for (const mesh of this.blood) {
      mesh.visible = look.blood > 0;
      if (look.blood > 0) mesh.material = this.materials.get(bloodShader(look.blood));
    }
    this.animateHead(0);
  }

  dispose(): void {
    this.group.removeFromParent();
    this.group.traverse((o) => {
      if (o instanceof Mesh) o.geometry.dispose();
    });
    this.materials.dispose();
  }
}
