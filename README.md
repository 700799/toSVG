# toSVG

Turn a JPG, JPEG or PNG into a clean SVG cut file, mostly for Cricut.

Live site: https://700799.github.io/tosvg/

- **One color** makes a single silhouette layer with an adjustable darkness cutoff.
- **Color layers** makes one layer per color, for cutting each from a different material.
- Smooth curve tracing with sharp corners kept; smoothing, speck removal and a detail setting keep the cut paths easy to weed.
- Tap a color to leave it out, set an exact width in inches, or fill a 12 × 12 mat with a 2×2 to 5×5 grid of copies.
- Text mode: type words in one of 50 open-licensed Google Fonts, or load your own font file.
- Downloads are named by date and a running number, such as `20261216-1.svg`.
- Transparent PNGs keep their transparency as background, including white artwork.
- Everything runs in the browser. Images are never uploaded.

Plain static files: `index.html` and `tosvg-core.js` (the tracer). The public-domain
[imagetracerjs](https://github.com/jankovicsandras/imagetracerjs) in `vendor/` is used only to pick the color palette.
