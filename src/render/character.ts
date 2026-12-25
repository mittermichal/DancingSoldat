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

export type Team = 'axis' | 'allied';
export type SoldierClass = 'soldier' | 'medic' | 'engineer' | 'fieldops' | 'cvops';

/** The only scripts of the stock pak that define player model shaders. */
const SHADER_SCRIPTS = ['scripts/models_players.shader', 'scripts/gfx_hud.shader'];

/** Accessory -> tag, from cg_character.c and CG_Player. md3_rank is left out: the game hides it for rank 0. */
const BODY_ACCESSORIES: Record<string, string> = {
  md3_beltr: 'tag_bright', // sic, the engine swaps these two
  md3_beltl: 'tag_bleft',
  md3_belt: 'tag_ubelt',
  md3_back: 'tag_back',
  md3_weapon: 'tag_weapon',
  md3_weapon2: 'tag_weapon2',
};
const HEAD_ACCESSORIES = ['md3_hat', 'md3_hat2', 'md3_hat3'];
const HEAD_TAG = 'tag_mouth';

/** HD_IDLE1 in animations/human/heads/base.anim: small eye movements, what the game plays on living players. */
const HEAD_IDLE = { first: 148, length: 40, fps: 8 };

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

  const accessorySkin = (model: string): string => `${stripExtension(model)}_${skinName}.skin`;
  const accessories = [...bodySkin.models].filter(([type, model]) => (type in BODY_ACCESSORIES || HEAD_ACCESSORIES.includes(type)) && files.has(model));
  await prefetch(files, [meshFile, headFile, headSkinFile, ...accessories.flatMap(([, model]) => [model, accessorySkin(model)])], onProgress);

  const shaders = new Map<string, ShaderDef>();
  for (const script of SHADER_SCRIPTS) {
    if (!files.has(script)) continue;
    for (const [name, shader] of parseShaders(decode(await files.read(script)))) if (!shaders.has(name)) shaders.set(name, shader);
  }

  const body = parseMdm(await files.read(meshFile));
  const head: Part = { model: parseMd3(await files.read(headFile)), skin: await readSkin(headSkinFile) };
  const parts = new Map<string, Part>();
  for (const [type, model] of accessories) {
    parts.set(type, { model: parseMd3(await files.read(model)), skin: await readSkin(accessorySkin(model)) });
  }

  const skeleton = await loadSkeleton(files);
  const maxBone = Math.max(...body.tags.map((t) => t.bone), ...body.surfaces.flatMap((s) => [...s.weightBone]));
  if (maxBone >= skeleton.bones.length) throw new Error(`${meshFile}: does not fit the skeleton`);

  // shader names of all surfaces, then their images in one go
  const names = new Set<string>();
  for (const s of body.surfaces) names.add(shaderName(bodySkin, s.name, s.shader));
  for (const { model, skin } of [head, ...parts.values()]) for (const s of model.surfaces) names.add(shaderName(skin, s.name, s.shader));
  const images = new Map([...names].map((n) => [n, findImage(files, shaders.get(n)?.map ?? n)]));
  await prefetch(files, [...images.values()].filter((f) => f !== null), onProgress);

  const materials = new MaterialSet();
  try {
    await Promise.all([...names].map((name) => materials.load(files, name, images.get(name) ?? null, shaders.get(name))));
    return new Character(skeleton, body, bodySkin, head, parts, materials);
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
  private readonly meshes: Mesh<BufferGeometry>[];

  constructor(name: string, readonly part: Part, materials: MaterialSet) {
    this.group = attachment(name);
    this.meshes = part.model.surfaces.map((s) =>
      createMesh(s.name, s.indices, s.uvs, s.numVerts, materials.get(shaderName(part.skin, s.name, s.shader))));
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

export class Character {
  readonly group = new Group();
  private readonly bodyMeshes: Mesh<BufferGeometry>[];
  private readonly head: Md3Object;
  private readonly hats: Group[] = [];
  private hat?: Group;
  private readonly tagged: { tag: MdmTag; group: Group }[] = [];

  constructor(
    readonly skeleton: Skeleton,
    private readonly body: MdmModel,
    bodySkin: Skin,
    head: Part,
    parts: Map<string, Part>,
    private readonly materials: MaterialSet,
  ) {
    this.bodyMeshes = body.surfaces.map((s) =>
      createMesh(s.name, s.indices, s.uvs, s.numVerts, materials.get(shaderName(bodySkin, s.name, s.shader))));
    this.group.add(...this.bodyMeshes);

    this.head = new Md3Object('head', head, materials);
    this.attach('tag_head', this.head.group);
    for (const [type, part] of parts) {
      const { group } = new Md3Object(type, part, materials);
      if (HEAD_ACCESSORIES.includes(type)) {
        this.head.group.add(group);
        this.hats.push(group);
        if (type === 'md3_hat') this.hat = group;
      } else {
        this.attach(BODY_ACCESSORIES[type]!, group);
      }
    }
    this.animateHead(0);
  }

  private attach(tagName: string, group: Group): void {
    const tag = this.body.tags.find((t) => t.name === tagName);
    if (!tag) return;
    this.tagged.push({ tag, group });
    this.group.add(group);
  }

  setPose(pose: SkeletonPose): void {
    this.body.surfaces.forEach((surface, i) => {
      const mesh = this.bodyMeshes[i]!;
      skinSurface(surface, pose, array(mesh, 'position'), array(mesh, 'normal'));
      mesh.geometry.getAttribute('position').needsUpdate = true;
      mesh.geometry.getAttribute('normal').needsUpdate = true;
    });
    for (const { tag, group } of this.tagged) {
      const { origin, axis } = tagTransform(tag, pose);
      setTag(group.matrix, origin, axis);
      group.matrixWorldNeedsUpdate = true;
    }
  }

  /** Eye movement and blinking; hats follow the head's own tag. */
  animateHead(seconds: number): void {
    const { model } = this.head.part;
    const { first, length, fps } = model.numFrames >= HEAD_IDLE.first + HEAD_IDLE.length ? HEAD_IDLE : { first: 0, length: 1, fps: 1 };
    const t = (seconds * fps) % length;
    const from = first + Math.floor(t);
    const to = first + ((Math.floor(t) + 1) % length);
    this.head.setFrame(from, to, t % 1);
    const tag = model.tags[t % 1 < 0.5 ? from : to]!.find((x) => x.name === HEAD_TAG);
    for (const hat of this.hats) {
      hat.visible = tag !== undefined;
      if (!tag) continue;
      setTag(hat.matrix, tag.origin, tag.axis);
      hat.matrixWorldNeedsUpdate = true;
    }
  }

  /** Helmet or cap. Like the game after a headshot, this leaves md3_hat2 and md3_hat3 on. */
  setHelmet(on: boolean): void {
    // Not `visible`: animateHead sets that on every frame. Emptying the layers hides the mesh and its shadow.
    this.hat?.traverse((o) => (on ? o.layers.set(0) : o.layers.disableAll()));
  }

  dispose(): void {
    this.group.removeFromParent();
    this.group.traverse((o) => {
      if (o instanceof Mesh) o.geometry.dispose();
    });
    this.materials.dispose();
  }
}
