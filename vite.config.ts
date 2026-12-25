import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

/** Dev only: serves ./local/<file> (pak0, models, test clips) at /local/<file> with Range support. Never part of a build. */
function localFiles(): Plugin {
  return {
    name: 'local-files',
    configureServer(server) {
      server.middlewares.use('/local', (req, res) => {
        const path = resolve('local', basename(decodeURIComponent((req.url ?? '').split('?')[0]!)));
        if (!existsSync(path) || !statSync(path).isFile()) {
          res.statusCode = 404;
          res.end();
          return;
        }
        const size = statSync(path).size;
        const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
        const start = m ? Number(m[1]) : 0;
        const end = m && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
        if (start > end) {
          res.statusCode = 416;
          res.end();
          return;
        }
        const type = path.endsWith('.webm') ? 'video/webm' : path.endsWith('.mp4') ? 'video/mp4' : 'application/octet-stream';
        res.writeHead(m ? 206 : 200, {
          'Content-Type': type,
          'Content-Length': end - start + 1,
          'Accept-Ranges': 'bytes',
          ...(m ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
        });
        if (req.method === 'HEAD') res.end();
        else createReadStream(path, { start, end }).pipe(res);
      });
    },
  };
}

/**
 * The page may only talk to the sites it needs. This also stops MediaPipe from sending usage statistics to Google
 * (odml.pa.googleapis.com), for which the app would otherwise have to ask every user's consent.
 */
function connectionPolicy(): Plugin {
  const hosts = [
    "'self'", 'blob:', 'data:',
    'https://pak.greatshot.xyz', // player models
    'https://storage.googleapis.com', // MediaPipe model
    'https://huggingface.co', 'https://*.hf.co', // InstantHMR models; downloads redirect to *.hf.co
  ];
  return {
    name: 'connection-policy',
    transformIndexHtml: (_html, ctx) => [{
      tag: 'meta',
      attrs: { 'http-equiv': 'Content-Security-Policy', content: `connect-src ${[...hosts, ...(ctx.server ? ['ws:'] : [])].join(' ')}` },
      injectTo: 'head-prepend',
    }],
  };
}

/** licences.txt: the licence texts of everything that ends up in the build, which have to be published with it. */
function licences(): Plugin {
  const files: [string, string[]][] = [
    ['Dancing Soldat', ['LICENSE']],
    ['greatshot.css', ['LICENSE', 'NOTICE'].map((f) => `node_modules/greatshot.css/${f}`)],
    ['Courier Prime (font)', ['node_modules/greatshot.css/fonts/OFL.txt']],
    ['MediaPipe', ['LICENSE', 'NOTICE'].map((f) => `node_modules/@mediapipe/tasks-vision/${f}`)],
    ['ONNX Runtime', ['licences/onnxruntime-web.txt']], // its npm package has no licence file
    ...['three', 'mediabunny', 'fflate'].map((n): [string, string[]] => [n, [`node_modules/${n}/LICENSE`]]),
  ];
  const text = (): string => files
    .map(([name, paths]) => [`${'='.repeat(80)}\n${name}\n${'='.repeat(80)}`, ...paths.map((p) => readFileSync(p, 'utf8').trim())].join('\n\n'))
    .join('\n\n\n');
  return {
    name: 'licences',
    configureServer(server) {
      server.middlewares.use('/licences.txt', (_req, res) => {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end(text());
      });
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'licences.txt', source: text() });
    },
  };
}

export default defineConfig({
  base: './', // works on a domain root and in a GitHub Pages project folder
  plugins: [localFiles(), connectionPolicy(), licences()],
  server: { host: '127.0.0.1' },
  optimizeDeps: { exclude: ['onnxruntime-web'] },
});
