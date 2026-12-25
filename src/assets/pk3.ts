/**
 * Random access to a pk3 (ZIP) without reading all of it: over HTTP Range requests or from a local file.
 * The archive is untrusted input, so every offset and size is checked before use.
 */
import { inflateSync } from 'fflate';
import type { GameFiles, ProgressFn } from '../types';

const MAX_DIRECTORY = 32 << 20;
const MAX_ENTRY = 64 << 20;
const MAX_TAIL = 22 + 0xffff;
/** Unwanted bytes we rather download than pay another round trip for. */
const MAX_GAP = 48 << 10;
const MAX_GROUP = 4 << 20;
const PARALLEL = 4;
const CACHE_NAME = 'pk3-v1';

type ByteCounter = (bytes: number) => void;

interface ByteSource {
  readonly size: number;
  /** Bytes [start, end). */
  read(start: number, end: number, onBytes?: ByteCounter): Promise<Uint8Array>;
  /** Cache key prefix; null when entries need no persistent cache. */
  readonly cacheId: string | null;
}

interface Entry {
  name: string;
  method: number;
  crc: number;
  packedSize: number;
  size: number;
  offset: number;
  /** Upper bound of this entry's bytes: the next local header or the central directory. */
  end: number;
}

export class Pk3Error extends Error {
  override name = 'Pk3Error';
}

export async function openPk3Url(url: string, onProgress?: ProgressFn): Promise<GameFiles> {
  return Pk3.open(await openHttp(url), onProgress);
}

export async function openPk3File(file: Blob): Promise<GameFiles> {
  return Pk3.open({
    size: file.size,
    cacheId: null,
    read: async (start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer()),
  });
}

/** Loads many entries in few requests, so that later `read` calls are instant. Names that do not exist are skipped. */
export async function prefetch(files: GameFiles, names: Iterable<string>, onProgress?: ProgressFn): Promise<void> {
  if (files instanceof Pk3) await files.prefetch(names, onProgress);
}

const normalise = (name: string): string => name.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();

// ---------- HTTP ----------

/** Pauses before trying again when a connection drops without any progress, ms. */
const RETRY_DELAYS = [300, 1000, 2500];

/**
 * Only `bytes=a-b` is sent: that form is CORS-safelisted, and the mirror rejects preflights.
 */
async function openHttp(url: string): Promise<ByteSource> {
  const absolute = new URL(url, typeof location === 'undefined' ? undefined : location.href).href;

  const request = async (start: number, end: number): Promise<Response> => {
    let response: Response;
    try {
      response = await fetch(absolute, { headers: { Range: `bytes=${start}-${end - 1}` } });
    } catch (cause) {
      throw new Pk3Error(`Cannot reach ${absolute} (offline, or the server does not allow cross-origin range requests)`, { cause });
    }
    if (response.status === 206) return response;
    // Without this the browser would go on downloading the whole file.
    await response.body?.cancel().catch(() => {});
    if (response.status === 200) throw new Pk3Error(`${absolute}: the server ignores range requests, refusing to download the whole file`);
    throw new Pk3Error(`${absolute}: HTTP ${response.status}`);
  };

  const probe = await request(0, 1);
  const total = /\/(\d+)$/.exec(probe.headers.get('Content-Range') ?? '');
  await probe.arrayBuffer();
  let size = total ? Number(total[1]) : NaN;
  if (!total) {
    // Content-Range may not be exposed to other origins; Content-Length always is.
    const head = await fetch(absolute, { method: 'HEAD' });
    if (head.ok) size = Number(head.headers.get('Content-Length') ?? NaN);
  }
  if (!Number.isSafeInteger(size) || size <= 0) throw new Pk3Error(`${absolute}: the server does not tell the file size`);
  const version = probe.headers.get('Last-Modified') ?? '';

  return {
    size,
    cacheId: `${absolute}|${size}|${version}`,
    async read(start, end, onBytes) {
      const out = new Uint8Array(end - start);
      let filled = 0;
      /** Reads from where the last attempt stopped; throws a plain error when the connection drops. */
      const attempt = async (): Promise<void> => {
        const from = start + filled;
        const response = await request(from, end);
        const range = response.headers.get('Content-Range');
        if (range && !range.startsWith(`bytes ${from}-${end - 1}/`)) {
          await response.body?.cancel().catch(() => {});
          throw new Pk3Error(`${absolute}: asked for bytes ${from}-${end - 1}, got "${range}"`);
        }
        const reader = response.body?.getReader();
        while (reader) {
          const { done, value } = await reader.read();
          if (done) break;
          if (filled + value.length > out.length) {
            await reader.cancel().catch(() => {});
            throw new Pk3Error(`${absolute}: more data than requested`);
          }
          out.set(value, filled);
          filled += value.length;
          onBytes?.(value.length);
        }
        if (filled !== out.length) throw new Error('connection ended early');
      };
      for (let failures = 0; ; ) {
        const before = filled;
        try {
          await attempt();
          return out;
        } catch (cause) {
          // Wrong answers from the server will not improve; dropped connections may.
          if (cause instanceof Pk3Error && !cause.cause) throw cause;
          failures = filled > before ? 1 : failures + 1;
          if (failures > RETRY_DELAYS.length) {
            throw cause instanceof Pk3Error ? cause : new Pk3Error(`${absolute}: the connection keeps dropping`, { cause });
          }
          await new Promise((done) => setTimeout(done, RETRY_DELAYS[failures - 1]));
        }
      }
    },
  };
}

// ---------- persistent cache ----------

/** Best effort: private windows, insecure origins and full disks simply mean no cache. */
class EntryCache {
  private readonly cache: Promise<Cache | null>;

  constructor(private readonly id: string | null) {
    this.cache =
      id !== null && typeof caches !== 'undefined' ? caches.open(CACHE_NAME).catch(() => null) : Promise.resolve(null);
  }

  private key(name: string): string {
    return `${location.origin}/__pk3__/${encodeURIComponent(this.id!)}/${encodeURIComponent(name)}`;
  }

  async get(name: string): Promise<Uint8Array | null> {
    try {
      const hit = await (await this.cache)?.match(this.key(name));
      return hit ? new Uint8Array(await hit.arrayBuffer()) : null;
    } catch {
      return null;
    }
  }

  async put(name: string, bytes: Uint8Array): Promise<void> {
    try {
      await (await this.cache)?.put(this.key(name), new Response(bytes.slice()));
    } catch {
      // Not cached; it will be fetched again next time.
    }
  }
}

// ---------- ZIP ----------

class Pk3 implements GameFiles {
  /** Packed bytes that are loaded or on their way. Only kept for remote archives. */
  private readonly packed = new Map<string, Promise<Uint8Array>>();

  private constructor(
    private readonly source: ByteSource,
    private readonly cache: EntryCache,
    private readonly entries: Map<string, Entry>,
  ) {}

  static async open(source: ByteSource, onProgress?: ProgressFn): Promise<Pk3> {
    const cache = new EntryCache(source.cacheId);
    // The cached copy starts with its own file offset, see below.
    const cached = await cache.get('directory');
    if (cached && cached.length > 8) {
      try {
        const start = new DataView(cached.buffer, cached.byteOffset).getFloat64(0, true);
        return new Pk3(source, cache, parseDirectory(cached.subarray(8), start, source.size));
      } catch {
        // Damaged cache: read the real one.
      }
    }

    if (source.size < 22) throw new Pk3Error('Not a pk3 file (too short)');
    const label = 'file list';
    let loaded = 0;
    let total = Math.min(MAX_TAIL, source.size);
    const count: ByteCounter = (n) => onProgress?.((loaded += n), total, label);

    const tailStart = source.size - total;
    const tail = await source.read(tailStart, source.size, count);
    const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
    let eocd = tail.length - 22;
    while (eocd >= 0 && !(view.getUint32(eocd, true) === 0x06054b50 && eocd + 22 + view.getUint16(eocd + 20, true) <= tail.length)) eocd--;
    if (eocd < 0) throw new Pk3Error('Not a pk3 file (no ZIP directory found)');

    const length = view.getUint32(eocd + 12, true);
    const start = view.getUint32(eocd + 16, true);
    if (start === 0xffffffff || length === 0xffffffff) throw new Pk3Error('ZIP64 archives are not supported');
    if (length > MAX_DIRECTORY || start + length > tailStart + eocd) throw new Pk3Error('Damaged pk3 file (bad directory position)');

    let directory: Uint8Array;
    if (start >= tailStart) {
      directory = tail.subarray(start - tailStart, start - tailStart + length);
    } else {
      total += tailStart - start;
      directory = new Uint8Array(length);
      directory.set(await source.read(start, Math.min(tailStart, start + length), count));
      if (start + length > tailStart) directory.set(tail.subarray(0, start + length - tailStart), tailStart - start);
    }
    const entries = parseDirectory(directory, start, source.size);

    const copy = new Uint8Array(8 + directory.length);
    new DataView(copy.buffer).setFloat64(0, start, true);
    copy.set(directory, 8);
    void cache.put('directory', copy);
    return new Pk3(source, cache, entries);
  }

  has(name: string): boolean {
    return this.entries.has(normalise(name));
  }

  list(prefix: string): string[] {
    const p = normalise(prefix);
    return [...this.entries.values()].filter((e) => normalise(e.name).startsWith(p)).map((e) => e.name);
  }

  async read(name: string): Promise<Uint8Array> {
    const key = normalise(name);
    const entry = this.entries.get(key);
    if (!entry) throw new Pk3Error(`${name}: not in this pk3`);
    let pending = this.packed.get(key);
    if (!pending) {
      this.load([key]).catch(() => {}); // Registers the promise at once; errors arrive through it.
      pending = this.packed.get(key)!;
    }
    if (this.source.cacheId === null) this.packed.delete(key);
    return unpack(entry, await pending);
  }

  async prefetch(names: Iterable<string>, onProgress?: ProgressFn): Promise<void> {
    if (this.source.cacheId === null) return; // Slicing a local file is already fast.
    const keys = [...new Set([...names].map(normalise))].filter((k) => this.entries.has(k));
    await this.load(keys.filter((k) => !this.packed.has(k)), onProgress);
    await Promise.all(keys.map((k) => this.packed.get(k)));
  }

  /** Registers a promise for every key before the first await, so concurrent callers share the work. */
  private async load(keys: string[], onProgress?: ProgressFn): Promise<void> {
    const waiting = new Map<string, { resolve(b: Uint8Array): void; reject(e: unknown): void }>();
    for (const key of keys) {
      const promise = new Promise<Uint8Array>((resolve, reject) => waiting.set(key, { resolve, reject }));
      promise.catch(() => {}); // Reported to whoever reads the entry.
      this.packed.set(key, promise);
    }

    const missing: Entry[] = [];
    await Promise.all(
      keys.map(async (key) => {
        const entry = this.entries.get(key)!;
        const hit = await this.cache.get(key);
        if (hit && hit.length === entry.packedSize) waiting.get(key)!.resolve(hit);
        else missing.push(entry);
      }),
    );

    missing.sort((a, b) => a.offset - b.offset);
    const groups: Entry[][] = [];
    for (const entry of missing) {
      const group = groups.at(-1);
      const last = group?.at(-1);
      if (group && last && entry.offset - last.end <= MAX_GAP && entry.end - group[0]!.offset <= MAX_GROUP) group.push(entry);
      else groups.push([entry]);
    }

    const total = groups.reduce((sum, g) => sum + g.at(-1)!.end - g[0]!.offset, 0);
    let loaded = 0;
    const errors: unknown[] = [];
    const worker = async (): Promise<void> => {
      for (let group = groups.shift(); group; group = groups.shift()) {
        const start = group[0]!.offset;
        try {
          const bytes = await this.source.read(start, group.at(-1)!.end, (n) => onProgress?.((loaded += n), total, 'game files'));
          for (const entry of group) {
            const key = normalise(entry.name);
            const data = packedData(entry, bytes.subarray(entry.offset - start, entry.end - start));
            waiting.get(key)!.resolve(data);
            if (this.source.cacheId !== null) void this.cache.put(key, data);
          }
        } catch (error) {
          errors.push(error);
          for (const entry of group) {
            const key = normalise(entry.name);
            waiting.get(key)!.reject(error); // No effect on those already resolved.
            this.packed.delete(key); // Allow a retry.
          }
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    if (errors.length) throw errors[0];
  }
}

function parseDirectory(bytes: Uint8Array, directoryStart: number, fileSize: number): Map<string, Entry> {
  if (!(directoryStart >= 0 && directoryStart + bytes.length <= fileSize)) throw new Pk3Error('Damaged pk3 file (bad directory position)');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const all: Entry[] = [];
  for (let at = 0; at + 46 <= bytes.length; ) {
    if (view.getUint32(at, true) !== 0x02014b50) throw new Pk3Error('Damaged pk3 file (bad directory entry)');
    const nameLength = view.getUint16(at + 28, true);
    const next = at + 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    if (next > bytes.length) throw new Pk3Error('Damaged pk3 file (directory cut off)');
    const flags = view.getUint16(at + 8, true);
    all.push({
      name: decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength)).replace(/\\/g, '/'),
      method: flags & 1 ? -1 : view.getUint16(at + 10, true),
      crc: view.getUint32(at + 16, true),
      packedSize: view.getUint32(at + 20, true),
      size: view.getUint32(at + 24, true),
      offset: view.getUint32(at + 42, true),
      end: 0,
    });
    at = next;
  }

  all.sort((a, b) => a.offset - b.offset);
  let end = directoryStart;
  for (let i = all.length - 1; i >= 0; i--) {
    const entry = all[i]!;
    entry.end = Math.min(end, entry.offset + 30 + 2 * 0xffff + entry.packedSize);
    end = Math.min(end, entry.offset);
  }

  const entries = new Map<string, Entry>();
  for (const entry of all) {
    const key = normalise(entry.name);
    // Entries that do not fit in the file (or overlap) are left out rather than failing the whole pak.
    if (key && !key.endsWith('/') && entry.end - entry.offset >= 30 + entry.packedSize) entries.set(key, entry);
  }
  return entries;
}

/** Cuts the packed data out of [local header .. next entry). The local header's lengths may differ from the directory's. */
function packedData(entry: Entry, bytes: Uint8Array): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x04034b50) throw new Pk3Error(`${entry.name}: damaged pk3 entry`);
  const start = 30 + view.getUint16(26, true) + view.getUint16(28, true);
  if (start + entry.packedSize > bytes.length) throw new Pk3Error(`${entry.name}: damaged pk3 entry (cut off)`);
  return bytes.slice(start, start + entry.packedSize);
}

function unpack(entry: Entry, packed: Uint8Array): Uint8Array {
  if (entry.size > MAX_ENTRY || entry.packedSize > MAX_ENTRY) throw new Pk3Error(`${entry.name}: too big (${entry.size} bytes)`);
  let out: Uint8Array;
  if (entry.method === 0) out = packed.slice();
  else if (entry.method === 8) {
    try {
      out = inflateSync(packed, { out: new Uint8Array(entry.size) });
    } catch (cause) {
      throw new Pk3Error(`${entry.name}: damaged compressed data`, { cause });
    }
  } else throw new Pk3Error(`${entry.name}: encrypted or unsupported compression`);
  if (out.length !== entry.size || crc32(out) !== entry.crc) throw new Pk3Error(`${entry.name}: checksum mismatch`);
  return out;
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]!) & 255]! ^ (crc >>> 8);
  return ~crc >>> 0;
}
