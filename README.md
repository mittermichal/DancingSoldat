# Dancing Soldat

A web app that makes a Wolfenstein: Enemy Territory soldier copy your dance, from a camera or from a video.

- **Dance live** in front of the camera and record it.
- **Copy a dance from a video:** pick the part and the dancer, then let the app find the poses.
- **Play a saved motion:** open a BVH file made by the app, alone or next to its original video.
- **Save** a video (also side by side with the original, or with a transparent background) or a BVH motion file for Blender and
  other 3D programs.
- **Dress the soldier:** team, class, rank, helmet, backpack, expression, blood, or no trousers.

Everything runs in the browser. Camera pictures, videos and game files are not uploaded.

## Player models

The game's models are not part of this repository. The app reads them from the `pak0.pk3` of your own game installation, or
downloads only the player models from the ET: Legacy mirror after you accept the game's licence agreement.

## Running it

Needs a current Node.js (20.19 or 22.12 and later).

```sh
npm ci
npm run dev      # development server
npm run build    # static site in dist/
npm test
```

Some tests need the game's `pak0.pk3` at `local/pak0.pk3` and are skipped without it. `local/` is ignored by git.
See [HOSTING.md](HOSTING.md) for publishing the site.

So far it has been tested in Chrome on Linux. The optional Quality detection and dancer selection need WebGPU.

## Licence

GPL-3.0, see [LICENSE](LICENSE). The menus use [greatshot.css](https://github.com/mittermichal/greatshot.css), which has additional
terms and its own notices.

Downloaded when needed, under their own licences:

- [MediaPipe Pose Landmarker](https://ai.google.dev/edge/mediapipe) (Apache-2.0)
- [InstantHMR](https://huggingface.co/yomita/instanthmr-web), the Quality detection (non-commercial use only)
- [EdgeTAM](https://github.com/facebookresearch/EdgeTAM) (Apache-2.0); `src/pose/edgetam-tables.json` contains two small tables from it

Not affiliated with or endorsed by id Software, ZeniMax, Splash Damage or the ET: Legacy team.
