# Hosting

The app is a static site: `npm ci && npm run build`, then serve `dist/` over HTTPS (the camera and WebGPU need it).
No server code, no special headers. Paths are relative, so it works at a domain root and in a subfolder.

It is published with GitHub Pages at https://dance.greatshot.xyz: `.github/workflows/publish.yml` tests, builds and publishes every
push to `main`. The tests that need `pak0.pk3` are skipped there, so run `npm test` locally first.

- DNS for greatshot.xyz: `dance CNAME mittermichal.github.io`, not proxied by Cloudflare. The domain is verified in the GitHub account.
- Repository -> Settings -> Pages: source "GitHub Actions", custom domain `dance.greatshot.xyz`, "Enforce HTTPS".

Fetched by visitors' browsers at run time, not part of the build:

| What | From |
|---|---|
| Player models | pak.greatshot.xyz (range requests into pak0.pk3) |
| Fast detection model | storage.googleapis.com |
| Quality detection model (non-commercial licence) | huggingface.co |

Keep in mind:

- The game's EULA restricts distribution, public display and derivative works.
- Never commit `local/` or any `.pk3`, `.onnx`, `.task` file (`.gitignore` covers them).
- The interface uses greatshot.css (GPL-3.0 with additional terms), so the app as a whole is GPL-3.0 with its source available.
  The build writes the licence texts of everything in it to `licences.txt`: add new dependencies to the list in `vite.config.ts`.

## Player models
`pak.greatshot.xyz` is a public Cloudflare R2 bucket with a custom domain. It holds the unmodified `pak0.pk3` (228138631 bytes,
MD5 `9558347f477bfbdc65b06768ce2e31d1`) and `eula.txt`. Its CORS policy has to allow each address the app runs at
(`https://dance.greatshot.xyz`, `http://127.0.0.1:5173`), GET and HEAD, the `Range` header, and expose `Content-Length` and
`Content-Range`. To use another address, change `MODELS_URL` in `src/main.ts` and the connection policy in `vite.config.ts`.

## Interface library
greatshot.css is installed by npm from GitHub, pinned to one commit. To update it:
`npm install github:mittermichal/greatshot.css#<commit>`. To try local changes: `npm link ../greatshot.css` (`npm ci` undoes it; Vite then also
needs `server.fs.allow` for the fonts). Adjustments that only this app needs are in `src/ui/style.css` and `src/ui/tooltips.ts`.

## Dancer finder (optional, added later)
"Choose dancer" downloads EdgeTAM (65 MB, Apache-2.0) from `huggingface.co/jax-image-tools/edgetam-video-onnx`, pinned to one
revision and checked by hash. `src/pose/edgetam-tables.json` holds two small tables from facebook/EdgeTAM (Apache-2.0): keep the
credit when publishing. The connection policy already allows Hugging Face.
