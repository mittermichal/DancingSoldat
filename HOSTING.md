# Hosting

The app is a static site: `npm ci && npm run build`, then serve `dist/` over HTTPS (the camera and WebGPU need it).
No server code, no special headers. Paths are relative, so it works at a domain root and in a subfolder.

Plan: GitHub Pages at `dance.greatshot.xyz`.

1. Repository -> Settings -> Pages -> Source: GitHub Actions; a workflow that builds and deploys `dist/`.
2. DNS for greatshot.xyz: `dance CNAME <github-user>.github.io.`
3. Settings -> Pages -> Custom domain: `dance.greatshot.xyz`, then "Enforce HTTPS" once the certificate is ready.
   Verify the domain in the GitHub account settings first, to prevent takeover of the subdomain.

Fetched by visitors' browsers at run time, not part of the build:

| What | From |
|---|---|
| Player models | mirror.etlegacy.com (range requests into pak0.pk3) |
| Fast detection model | storage.googleapis.com |
| Quality detection model (non-commercial licence) | huggingface.co |

Before going public:

- Ask the ET: Legacy team whether the site may use their mirror, and settle the EULA question (it restricts public display
  and derivative works).
- Never commit `local/` or any `.pk3`, `.onnx`, `.task` file (`.gitignore` covers them).
- Decide on a licence for this repository. The interface uses greatshot.css (GPL-3.0 with additional terms), which becomes part
  of the build, so the app as a whole has to be published under GPL-3.0 with its source available. Ship that library's
  `LICENSE`, `NOTICE` and `fonts/OFL.txt` with the site.

## Interface library
greatshot.css is installed by npm from GitHub, pinned to one commit. To update it:
`npm install github:mittermichal/greatshot.css#<commit>`. To try local changes: `npm link ../greatshot.css` (`npm ci` undoes it; Vite then also
needs `server.fs.allow` for the fonts). Adjustments that only this app needs are in `src/ui/style.css` and `src/ui/tooltips.ts`.

## Dancer finder (optional, added later)
"Choose dancer" downloads EdgeTAM (65 MB, Apache-2.0) from `huggingface.co/jax-image-tools/edgetam-video-onnx`, pinned to one
revision and checked by hash. `src/pose/edgetam-tables.json` holds two small tables from facebook/EdgeTAM (Apache-2.0): keep the
credit when publishing. The connection policy already allows Hugging Face.
