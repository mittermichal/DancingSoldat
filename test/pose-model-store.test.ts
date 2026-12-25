import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteModel, getModel, isCached, type ModelSpec } from '../src/pose/model-store';

const DATA = Uint8Array.from({ length: 1000 }, (_, i) => i % 251);
const spec: ModelSpec = {
  label: 'Test', file: 'test.bin', url: 'https://models.test/test.bin', bytes: DATA.length, licence: '',
  sha256: createHash('sha256').update(DATA).digest('hex'),
};
type Reply = (range: string | null) => Response;
const full: Reply = () => new Response(DATA);

/** /local/ is missing; the public URL gives the replies in turn. Returns the Range header of each public request. */
function serve(...replies: Reply[]): (string | null)[] {
  const requests: (string | null)[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.startsWith('/local/')) return new Response(null, { status: 404 });
    const range = new Headers(init.headers).get('Range');
    requests.push(range);
    return replies[requests.length - 1]!(range);
  });
  return requests;
}

beforeEach(() => {
  const store = new Map<string, Response>();
  vi.stubGlobal('caches', {
    open: async () => ({
      match: async (k: string) => store.get(k)?.clone(),
      put: async (k: string, r: Response) => void store.set(k, r),
      delete: async (k: string) => store.delete(k),
    }),
  });
  vi.stubGlobal('setTimeout', (fn: () => void, ms: number) => (ms <= 5000 ? queueMicrotask(fn) : 0));
});
afterEach(() => vi.unstubAllGlobals());

describe('getModel', () => {
  it('downloads once, reports progress and then uses the store', async () => {
    const requests = serve(full);
    const progress = vi.fn();
    expect(await isCached(spec)).toBe(false);
    expect(await getModel(spec, progress)).toEqual(DATA);
    expect(progress).toHaveBeenLastCalledWith(1000, 1000, 'Test');
    expect(await isCached(spec)).toBe(true);
    expect(await getModel(spec)).toEqual(DATA);
    expect(requests).toHaveLength(1);
    await deleteModel(spec);
    expect(await isCached(spec)).toBe(false);
  });

  it('resumes an interrupted download', async () => {
    const cut: Reply = () => {
      let sent = false;
      return new Response(new ReadableStream({
        pull(c) {
          if (sent) c.error(new TypeError('network error'));
          else c.enqueue(DATA.slice(0, 400));
          sent = true;
        },
      }));
    };
    const requests = serve(cut, () => new Response(DATA.slice(400), { status: 206 }));
    expect(await getModel(spec)).toEqual(DATA);
    expect(requests).toEqual([null, 'bytes=400-']);
  });

  it('never stores wrong or incomplete files', async () => {
    serve(() => new Response(DATA.map((v) => v ^ 1)));
    await expect(getModel(spec)).rejects.toThrow('checksum');
    serve(() => new Response('<html>not found</html>', { status: 404 }));
    await expect(getModel(spec)).rejects.toThrow('404');
    const short: Reply = () => new Response(DATA.slice(0, 10));
    serve(short, short, short, short);
    await expect(getModel(spec)).rejects.toThrow('10 of 1000');
    expect(await isCached(spec)).toBe(false);
  });

  it('works without browser storage', async () => {
    vi.stubGlobal('caches', undefined);
    serve(full);
    expect(await getModel(spec)).toEqual(DATA);
    expect(await isCached(spec)).toBe(false);
  });

  it('shares one download between simultaneous callers', async () => {
    const requests = serve(full);
    await Promise.all([getModel(spec), getModel(spec)]);
    expect(requests).toHaveLength(1);
  });
});
