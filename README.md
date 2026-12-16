# toSVG

Turn a JPG, JPEG or PNG into a clean SVG cut file, mostly for Cricut.

Live site: https://700799.github.io/tosvg/

- **One color** makes a single silhouette layer with an adjustable darkness cutoff.
- **Color layers** makes one layer per color, for cutting each from a different material.
- Smoothing, speck removal and a detail setting keep the cut paths easy to weed.
- Everything runs in the browser. Images are never uploaded.

Plain static files: `index.html`, `tosvg-core.js` and the public-domain
[imagetracerjs](https://github.com/jankovicsandras/imagetracerjs) in `vendor/`.
