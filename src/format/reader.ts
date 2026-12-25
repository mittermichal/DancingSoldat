/** Bounds-checked little-endian access to a model file. */
export class Reader {
  private readonly view: DataView;

  constructor(
    readonly bytes: Uint8Array,
    private readonly what: string,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  fail(message: string): never {
    throw new Error(`${this.what}: ${message}`);
  }

  /** Checks that `count` records of `stride` bytes at `offset` lie inside the file. */
  range(offset: number, count: number, stride: number, name: string): void {
    if (offset < 0 || count < 0 || offset + count * stride > this.bytes.length) this.fail(`${name} outside the file`);
  }

  i32 = (at: number): number => this.view.getInt32(at, true);
  i16 = (at: number): number => this.view.getInt16(at, true);
  f32 = (at: number): number => {
    const v = this.view.getFloat32(at, true);
    return Number.isFinite(v) ? v : this.fail('number is not finite');
  };

  /** Reads a count and checks it against a limit. */
  count(at: number, max: number, name: string): number {
    const n = this.i32(at);
    return n >= 0 && n <= max ? n : this.fail(`bad ${name} (${n})`);
  }

  /** NUL-terminated string in a fixed field (MAX_QPATH = 64). */
  str(at: number, length = 64): string {
    let s = '';
    for (let i = 0; i < length; i++) {
      const c = this.bytes[at + i]!;
      if (!c) break;
      s += String.fromCharCode(c);
    }
    return s;
  }

  header(minSize: number, ident: string, version: number): void {
    if (this.bytes.length < minSize) this.fail('file too short');
    if (this.str(0, 4) !== ident) this.fail(`not a ${ident} file`);
    if (this.i32(4) !== version) this.fail(`unsupported version ${this.i32(4)}`);
  }
}

/** Reads a flat triangle list, checking every index. */
export function readTriangles(r: Reader, at: number, count: number, vertexCount: number): Uint16Array {
  r.range(at, count, 12, 'triangles');
  const out = new Uint16Array(count * 3);
  for (let i = 0; i < out.length; i++) {
    const index = r.i32(at + i * 4);
    if (index < 0 || index >= vertexCount) r.fail('triangle index out of range');
    out[i] = index;
  }
  return out;
}
