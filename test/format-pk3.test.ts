import { zipSync, strToU8 } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openPk3File, openPk3Url, prefetch } from '../src/assets/pk3';

const noise = Uint8Array.from({ length: 300_000 }, (_, i) => (Math.imul(i, 2654435761) >>> 13) & 255);
const zip = zipSync({
  'Dir/Hello.txt': strToU8('hello '.repeat(100)),
  'dir/stored.bin': [Uint8Array.from([1, 2, 3]), { level: 0 }],
  'big.bin': [noise, { level: 0 }],
  'last.txt': strToU8('last'),
});

function serve(bytes: Uint8Array, ranges = true): { requests: string[] } {
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit = {}) => {
    const range = new Headers(init.headers).get('Range');
    requests.push(range ?? init.method ?? 'GET');
    const m = /^bytes=(\d+)-(\d+)$/.exec(range ?? '');
    if (!m || !ranges) return new Response(bytes.slice(), { status: 200 });
    const [a, b] = [Number(m[1]), Math.min(Number(m[2]), bytes.length - 1)];
    return new Response(bytes.slice(a, b + 1), { status: 206, headers: { 'Content-Range': `bytes ${a}-${b}/${bytes.length}` } });
  });
  return { requests };
}

afterEach(() => vi.unstubAllGlobals());

describe('pk3', () => {
  it('reads a local file, ignoring case and slash direction', async () => {
    const f = await openPk3File(new Blob([zip]));
    expect(f.has('DIR\\hello.TXT')).toBe(true);
    expect(f.list('dir/').sort()).toEqual(['Dir/Hello.txt', 'dir/stored.bin']);
    expect(new TextDecoder().decode(await f.read('dir/hello.txt'))).toBe('hello '.repeat(100));
    expect([...(await f.read('dir/stored.bin'))]).toEqual([1, 2, 3]);
    await expect(f.read('nope')).rejects.toThrow(/not in this pk3/);
  });

  it('allows the same entry to be read twice at once', async () => {
    const f = await openPk3File(new Blob([zip]));
    const [a, b] = await Promise.all([f.read('last.txt'), f.read('LAST.txt')]);
    expect(a).toEqual(strToU8('last'));
    expect(b).toEqual(a);
  });

  it('reads over HTTP with explicit ranges, few requests and progress', async () => {
    const { requests } = serve(zip);
    const f = await openPk3Url('https://example.test/a.pk3');
    const before = requests.length;
    let last = [0, 0];
    await prefetch(f, ['dir/hello.txt', 'dir/stored.bin', 'big.bin', 'last.txt', 'missing'], (a, b) => (last = [a, b]));
    expect(requests.length - before).toBe(1);
    expect(last[0]).toBe(last[1]);
    expect(await f.read('big.bin')).toEqual(noise);
    expect(requests.length - before).toBe(1);
    expect(requests.every((r) => /^bytes=\d+-\d+$/.test(r))).toBe(true);
  });

  it('refuses a server without range support', async () => {
    const { requests } = serve(zip, false);
    await expect(openPk3Url('https://example.test/a.pk3')).rejects.toThrow(/ignores range requests/);
    expect(requests).toHaveLength(1);
  });

  it('detects damage', async () => {
    const bad = zip.slice();
    const at = Buffer.from(bad).indexOf(Buffer.from(noise.slice(0, 32)));
    bad[at + 1000]! ^= 1;
    await expect((await openPk3File(new Blob([bad]))).read('big.bin')).rejects.toThrow(/checksum/);
    await expect(openPk3File(new Blob([zip.slice(0, 5000)]))).rejects.toThrow(/Not a pk3/);
    const eocd = zip.length - 22;
    const lying = zip.slice();
    new DataView(lying.buffer).setUint32(eocd + 16, 0x7fffffff, true);
    await expect(openPk3File(new Blob([lying]))).rejects.toThrow(/directory position/);
  });

  it('can retry after a network error', async () => {
    serve(zip);
    const f = await openPk3Url('https://example.test/a.pk3');
    vi.stubGlobal('fetch', async () => Promise.reject(new TypeError('offline')));
    await expect(f.read('last.txt')).rejects.toThrow(/Cannot reach/);
    serve(zip);
    expect(new TextDecoder().decode(await f.read('last.txt'))).toBe('last');
  });
});
