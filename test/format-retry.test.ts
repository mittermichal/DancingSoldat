import { zipSync } from 'fflate';
import { afterEach, expect, it, vi } from 'vitest';
import { openPk3Url } from '../src/assets/pk3';

afterEach(() => vi.unstubAllGlobals());

it('resumes a download whose connection keeps dropping', async () => {
  const content = Uint8Array.from({ length: 50000 }, (_, i) => (i * 7919) % 251);
  const zip = zipSync({ 'a.bin': [content, { level: 0 }] });
  let drops = 0;
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    const [, a, b] = /bytes=(\d+)-(\d+)/.exec((init!.headers as Record<string, string>).Range!)!;
    const part = zip.slice(Number(a), Number(b) + 1);
    const headers = { 'Content-Range': `bytes ${a}-${Number(a) + part.length - 1}/${zip.length}` };
    if (part.length < 1000) return new Response(part, { status: 206, headers });
    drops++;
    let sent = false;
    // Delivers some bytes, then breaks.
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent) c.error(new TypeError('network error'));
        else c.enqueue(part.slice(0, 20000));
        sent = true;
      },
    });
    return new Response(body, { status: 206, headers });
  });
  const files = await openPk3Url('https://example.test/x.pk3');
  expect(await files.read('a.bin')).toEqual(content);
  expect(drops).toBeGreaterThan(1);
});
