/* toSVG core: turns pixel data into a layered SVG made for cutting machines.
   Pure functions, no DOM. Needs ImageTracer (vendor/imagetracer_v1.2.6.js). */
(function (root) {
  'use strict';

  function getTracer() {
    return root.ImageTracer || (typeof require === 'function' ? require('./vendor/imagetracer_v1.2.6.js') : null);
  }

  /* Flatten transparency onto white so see-through PNG areas count as background. */
  function flattenOnWhite(data) {
    for (var i = 0; i < data.length; i += 4) {
      var a = data[i + 3];
      if (a < 255) {
        var k = a / 255;
        data[i] = Math.round(data[i] * k + 255 * (1 - k));
        data[i + 1] = Math.round(data[i + 1] * k + 255 * (1 - k));
        data[i + 2] = Math.round(data[i + 2] * k + 255 * (1 - k));
        data[i + 3] = 255;
      }
    }
    return data;
  }

  function toGray(data, w, h) {
    var g = new Float32Array(w * h);
    for (var i = 0, p = 0; p < g.length; i += 4, p++) {
      g[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    }
    return g;
  }

  /* Separable box blur, run twice (close to a gaussian). */
  function blurGray(g, w, h, r) {
    if (r < 1) return g;
    var tmp = new Float32Array(g.length), x, y, k, s, n;
    for (var pass = 0; pass < 2; pass++) {
      for (y = 0; y < h; y++) {
        for (x = 0; x < w; x++) {
          s = 0; n = 0;
          for (k = -r; k <= r; k++) { var xx = x + k; if (xx >= 0 && xx < w) { s += g[y * w + xx]; n++; } }
          tmp[y * w + x] = s / n;
        }
      }
      for (x = 0; x < w; x++) {
        for (y = 0; y < h; y++) {
          s = 0; n = 0;
          for (k = -r; k <= r; k++) { var yy = y + k; if (yy >= 0 && yy < h) { s += tmp[yy * w + x]; n++; } }
          g[y * w + x] = s / n;
        }
      }
    }
    return g;
  }

  /* Otsu's method: the brightness cutoff that best separates dark from light. */
  function otsuThreshold(g) {
    var hist = new Array(256).fill(0), i;
    for (i = 0; i < g.length; i++) hist[Math.min(255, Math.max(0, Math.round(g[i])))]++;
    var total = g.length, sum = 0;
    for (i = 0; i < 256; i++) sum += i * hist[i];
    var sumB = 0, wB = 0, best = 0, cut = 128;
    for (i = 0; i < 256; i++) {
      wB += hist[i]; if (!wB) continue;
      var wF = total - wB; if (!wF) break;
      sumB += i * hist[i];
      var mB = sumB / wB, mF = (sum - sumB) / wF;
      var between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; cut = i; }
    }
    return cut;
  }

  function hex(c) {
    function h(v) { v = Math.max(0, Math.min(255, Math.round(v))).toString(16); return v.length < 2 ? '0' + v : v; }
    return '#' + h(c.r) + h(c.g) + h(c.b);
  }

  function num(v) { return String(Math.round(v * 10) / 10); }

  /* One closed subpath. Holes are written backwards so they punch out under both fill rules. */
  function subpath(segs, reverse) {
    var d = '', i, s;
    if (!segs.length) return d;
    if (!reverse) {
      d = 'M' + num(segs[0].x1) + ' ' + num(segs[0].y1);
      for (i = 0; i < segs.length; i++) {
        s = segs[i];
        d += s.type + num(s.x2) + ' ' + num(s.y2);
        if (s.type === 'Q') d += ' ' + num(s.x3) + ' ' + num(s.y3);
      }
    } else {
      s = segs[segs.length - 1];
      d = s.type === 'Q' ? 'M' + num(s.x3) + ' ' + num(s.y3) : 'M' + num(s.x2) + ' ' + num(s.y2);
      for (i = segs.length - 1; i >= 0; i--) {
        s = segs[i];
        d += s.type;
        if (s.type === 'Q') d += num(s.x2) + ' ' + num(s.y2) + ' ';
        d += num(s.x1) + ' ' + num(s.y1);
      }
    }
    return d + 'Z';
  }

  /* Each pixel takes the most common color index around it. */
  function modeFilter(idx, w, h, n, r, passes) {
    var out = new Uint8Array(idx.length), cnt = new Uint16Array(n);
    for (var p = 0; p < passes; p++) {
      for (var y = 0; y < h; y++) {
        var y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
        for (var x = 0; x < w; x++) {
          var x0 = Math.max(0, x - r), x1 = Math.min(w - 1, x + r), c;
          cnt.fill(0);
          for (var yy = y0; yy <= y1; yy++) for (var xx = x0; xx <= x1; xx++) cnt[idx[yy * w + xx]]++;
          var best = idx[y * w + x], bc = cnt[best];
          for (c = 0; c < n; c++) if (cnt[c] > bc) { bc = cnt[c]; best = c; }
          out[y * w + x] = best;
        }
      }
      var t = idx; idx = out; out = t;
    }
    return idx;
  }

  function borderColor(data, w, h) {
    var r = 0, g = 0, b = 0, n = 0;
    function add(x, y) { var i = (y * w + x) * 4; r += data[i]; g += data[i + 1]; b += data[i + 2]; n++; }
    for (var x = 0; x < w; x++) { add(x, 0); add(x, h - 1); }
    for (var y = 0; y < h; y++) { add(0, y); add(w - 1, y); }
    return { r: r / n, g: g / n, b: b / n };
  }

  /* imgd: {width, height, data} (RGBA). Returns {svg, layers:[{color, shapes}], width, height, threshold}.
     opts: mode 'single' | 'color', threshold (0-255 or null = auto), invert, colors (2-8),
           smooth (0-4), despeckle (0-64), dropBackground, fill (single-colour hex). */
  function convert(imgd, opts) {
    var IT = getTracer();
    var w = imgd.width, h = imgd.height;
    var data = flattenOnWhite(new Uint8ClampedArray(imgd.data));
    var topts = { ltres: 1, qtres: 1, pathomit: opts.despeckle, rightangleenhance: true, layering: 0 };
    var keep, threshold = null, i;

    if (opts.mode === 'single') {
      var g = blurGray(toGray(data, w, h), w, h, opts.smooth);
      threshold = opts.threshold == null ? otsuThreshold(g) : opts.threshold;
      for (i = 0; i < g.length; i++) {
        var dark = g[i] <= threshold;
        if (opts.invert) dark = !dark;
        var v = dark ? 0 : 255;
        data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = v;
      }
      topts.pal = [{ r: 0, g: 0, b: 0, a: 255 }, { r: 255, g: 255, b: 255, a: 255 }];
      topts.colorquantcycles = 1;
      keep = function (c) { return c.r < 128; };
    } else {
      topts.numberofcolors = opts.colors;
      topts.colorsampling = 2;
      topts.colorquantcycles = 4;
      topts.blurradius = opts.smooth;
      topts.blurdelta = 64;
      keep = function () { return true; };
    }

    if (opts.mode === 'color') {
      /* Pick the palette, then tidy the color map so soft edges do not turn into slivers. */
      var q = IT.colorquantization({ width: w, height: h, data: data }, IT.checkoptions(topts));
      var pal = q.palette, idx = new Uint8Array(w * h), x, y;
      for (y = 0; y < h; y++) for (x = 0; x < w; x++) idx[y * w + x] = Math.max(0, q.array[y + 1][x + 1]);
      if (opts.smooth > 0) idx = modeFilter(idx, w, h, pal.length, Math.min(opts.smooth + 1, 3), 2);
      for (i = 0; i < idx.length; i++) {
        var pc = pal[idx[i]];
        data[i * 4] = pc.r; data[i * 4 + 1] = pc.g; data[i * 4 + 2] = pc.b; data[i * 4 + 3] = 255;
      }
      topts.pal = pal.map(function (c) { return { r: c.r, g: c.g, b: c.b, a: 255 }; });
      topts.colorquantcycles = 1;
      topts.blurradius = 0;
    }

    var td = IT.imagedataToTracedata({ width: w, height: h, data: data }, topts);

    if (opts.mode === 'color' && opts.dropBackground) {
      var bc = borderColor(data, w, h), bgs = {};
      for (i = 0; i < td.palette.length; i++) {
        var p = td.palette[i];
        var dist = Math.sqrt((p.r - bc.r) * (p.r - bc.r) + (p.g - bc.g) * (p.g - bc.g) + (p.b - bc.b) * (p.b - bc.b));
        if (dist < 28) bgs[i] = true;   /* the background and anything nearly the same shade */
      }
      keep = function (c, n) { return !bgs[n]; };
    }

    var layers = [];
    for (var l = 0; l < td.layers.length; l++) {
      if (!keep(td.palette[l], l)) continue;
      var d = '', shapes = 0;
      for (var pi = 0; pi < td.layers[l].length; pi++) {
        var path = td.layers[l][pi];
        d += subpath(path.segments, !!path.isholepath);
        if (!path.isholepath) shapes++;
      }
      if (!shapes) continue;
      var color = opts.mode === 'single' ? (opts.fill || '#000000') : hex(td.palette[l]);
      layers.push({ color: color, shapes: shapes, d: d });
    }
    /* Darkest first reads naturally in the layer list. */
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h +
      '" viewBox="0 0 ' + w + ' ' + h + '">\n';
    layers.forEach(function (ly, n) {
      svg += '<path id="layer-' + (n + 1) + '" fill="' + ly.color + '" fill-rule="evenodd" d="' + ly.d + '"/>\n';
    });
    svg += '</svg>\n';
    return { svg: svg, layers: layers, width: w, height: h, threshold: threshold };
  }

  var api = { convert: convert, otsuThreshold: otsuThreshold };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ToSVG = api;
})(typeof self !== 'undefined' ? self : this);
