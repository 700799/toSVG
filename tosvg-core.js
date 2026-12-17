/* toSVG core: turns pixel data into a layered SVG made for cutting machines.
   Pure functions, no DOM.

   Tracing works on a smooth brightness (or color coverage) field rather than hard pixels:
   marching squares finds outlines at sub-pixel positions, the outlines are thinned to their
   key points, and smooth cubic curves are fitted between them with true corners kept sharp.
   ImageTracer (vendor/imagetracer_v1.2.6.js) is used only to pick the color palette. */
(function (root) {
  'use strict';

  function getTracer() {
    return root.ImageTracer || (typeof require === 'function' ? require('./vendor/imagetracer_v1.2.6.js') : null);
  }

  function toGray(data, w, h) {
    var g = new Float32Array(w * h);
    for (var i = 0, p = 0; p < g.length; i += 4, p++) {
      g[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    }
    return g;
  }

  /* Separable box blur, run twice (close to a gaussian). */
  function blurField(g, w, h, r) {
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
    return Math.min(245, Math.max(10, cut));
  }

  function hex(c) {
    function h(v) { v = Math.max(0, Math.min(255, Math.round(v))).toString(16); return v.length < 2 ? '0' + v : v; }
    return '#' + h(c.r) + h(c.g) + h(c.b);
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

  /* ---- Marching squares ---------------------------------------------------------------- */

  /* Segment table: for each corner pattern (tl=8, tr=4, br=2, bl=1) the pairs of cell edges
     (0 top, 1 right, 2 bottom, 3 left) an outline passes through, always directed so the
     inside is on the same hand. Patterns 16-19 are the two readings of the saddle cases. */
  var TABLE = (function () {
    var corner = [[0, 0], [1, 0], [1, 1], [0, 1]];           // tl, tr, br, bl
    var mid = [[0.5, 0], [1, 0.5], [0.5, 1], [0, 0.5]];
    function mk(a, b, c, inside) {
      var cr = (mid[b][0] - mid[a][0]) * (corner[c][1] - mid[a][1]) - (mid[b][1] - mid[a][1]) * (corner[c][0] - mid[a][0]);
      return ((cr > 0) === inside) ? [a, b] : [b, a];
    }
    var T = 0, R = 1, B = 2, L = 3, t = [];
    var plain = { 1: [L, B], 2: [B, R], 3: [L, R], 4: [T, R], 6: [T, B], 7: [T, L], 8: [T, L], 9: [T, B],
                  11: [T, R], 12: [L, R], 13: [B, R], 14: [L, B] };
    for (var c = 0; c < 16; c++) {
      t[c] = [];
      if (!plain[c]) continue;
      var bits = [c & 8, c & 4, c & 2, c & 1], ins = 0;
      while (!bits[ins]) ins++;
      t[c].push(mk(plain[c][0], plain[c][1], ins, true));
    }
    t[16] = [mk(T, L, 0, false), mk(B, R, 2, false)];   // 5 (tr, bl inside), joined through the middle
    t[17] = [mk(T, R, 1, true), mk(L, B, 3, true)];     // 5, kept apart
    t[18] = [mk(T, R, 1, false), mk(L, B, 3, false)];   // 10 (tl, br inside), joined
    t[19] = [mk(T, L, 0, true), mk(B, R, 2, true)];     // 10, kept apart
    return t;
  })();

  /* Closed outlines where the field crosses `level`. Returns arrays of [x0, y0, x1, y1, ...]. */
  function contours(f, w, h, level) {
    var W = w + 2, H = h + 2, p = new Float32Array(W * H), x, y, i;
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) p[(y + 1) * W + x + 1] = f[y * w + x];
    var next = new Int32Array(2 * W * H).fill(-1);
    for (y = 0; y < H - 1; y++) {
      for (x = 0; x < W - 1; x++) {
        i = y * W + x;
        var c = (p[i] > level ? 8 : 0) | (p[i + 1] > level ? 4 : 0) | (p[i + W + 1] > level ? 2 : 0) | (p[i + W] > level ? 1 : 0);
        if (c === 0 || c === 15) continue;
        if (c === 5 || c === 10) {
          var joined = (p[i] + p[i + 1] + p[i + W + 1] + p[i + W]) / 4 > level;
          c = c === 5 ? (joined ? 16 : 17) : (joined ? 18 : 19);
        }
        var e = [2 * i, 2 * (i + 1) + 1, 2 * (i + W), 2 * i + 1], segs = TABLE[c];
        for (var s = 0; s < segs.length; s++) next[e[segs[s][0]]] = e[segs[s][1]];
      }
    }
    function pt(id, out) {
      var j = id >> 1, a = p[j], b = (id & 1) ? p[j + W] : p[j + 1];
      var t = (level - a) / (b - a);
      if (!(t >= 0 && t <= 1)) t = 0.5;
      var px = j % W, py = (j - px) / W;
      if (id & 1) py += t; else px += t;
      out.push(Math.min(w, Math.max(0, px - 0.5)), Math.min(h, Math.max(0, py - 0.5)));
    }
    var loops = [];
    for (var st = 0; st < next.length; st++) {
      if (next[st] < 0) continue;
      var pts = [], cur = st;
      while (cur >= 0 && next[cur] >= 0) { pt(cur, pts); var nx = next[cur]; next[cur] = -1; cur = nx; }
      if (pts.length >= 6) loops.push(pts);
    }
    return loops;
  }

  function area(pts) {
    var a = 0, n = pts.length;
    for (var i = 0; i < n; i += 2) {
      var j = (i + 2) % n;
      a += pts[i] * pts[j + 1] - pts[j] * pts[i + 1];
    }
    return a / 2;
  }

  /* Ramer-Douglas-Peucker on a closed outline: keeps only the points that shape it. */
  function simplify(pts, eps) {
    var n = pts.length / 2, far = 0, fd = -1, i;
    for (i = 1; i < n; i++) {
      var dx = pts[i * 2] - pts[0], dy = pts[i * 2 + 1] - pts[1], d = dx * dx + dy * dy;
      if (d > fd) { fd = d; far = i; }
    }
    var keep = new Uint8Array(n + 1); keep[0] = keep[far] = keep[n] = 1;
    function X(k) { return pts[(k % n) * 2]; }
    function Y(k) { return pts[(k % n) * 2 + 1]; }
    var stack = [[0, far], [far, n]];
    while (stack.length) {
      var r = stack.pop(), a = r[0], b = r[1];
      if (b - a < 2) continue;
      var ax = X(a), ay = Y(a), bx = X(b), by = Y(b), ux = bx - ax, uy = by - ay, len = Math.sqrt(ux * ux + uy * uy);
      var md = -1, mi = -1;
      for (i = a + 1; i < b; i++) {
        var dd = len > 1e-9 ? Math.abs(ux * (Y(i) - ay) - uy * (X(i) - ax)) / len
                            : Math.sqrt((X(i) - ax) * (X(i) - ax) + (Y(i) - ay) * (Y(i) - ay));
        if (dd > md) { md = dd; mi = i; }
      }
      if (md > eps) { keep[mi] = 1; stack.push([a, mi], [mi, b]); }
    }
    var out = [];
    for (i = 0; i < n; i++) if (keep[i]) out.push(pts[i * 2], pts[i * 2 + 1]);
    return out;
  }

  /* Smooth closed path through the points. A point where the outline turns sharply stays a
     corner; everywhere else the curve passes through with a continuous direction. */
  function curvePath(pts, t, cornerCos, eps) {
    var n = pts.length / 2, m = t.k === 1 ? 10 : 100, i;
    function F(v) { return String(Math.round(v * m) / m); }
    function PX(i) { return pts[((i + n) % n) * 2] * t.k + t.x; }
    function PY(i) { return pts[((i + n) % n) * 2 + 1] * t.k + t.y; }
    var tx = new Float64Array(n), ty = new Float64Array(n), corner = new Uint8Array(n);
    for (i = 0; i < n; i++) {
      var ax = PX(i) - PX(i - 1), ay = PY(i) - PY(i - 1), bx = PX(i + 1) - PX(i), by = PY(i + 1) - PY(i);
      var la = Math.sqrt(ax * ax + ay * ay) || 1, lb = Math.sqrt(bx * bx + by * by) || 1;
      if ((ax * bx + ay * by) / (la * lb) < cornerCos) { corner[i] = 1; continue; }
      var dx = ax / la + bx / lb, dy = ay / la + by / lb, ld = Math.sqrt(dx * dx + dy * dy) || 1;
      tx[i] = dx / ld; ty[i] = dy / ld;
    }
    var d = 'M' + F(PX(0)) + ' ' + F(PY(0));
    for (i = 0; i < n; i++) {
      var j = (i + 1) % n, x0 = PX(i), y0 = PY(i), x1 = PX(j), y1 = PY(j);
      if (corner[i] && corner[j]) { d += 'L' + F(x1) + ' ' + F(y1); continue; }
      /* Every stretch between kept points is known to be nearly straight, so the handles are
         capped to stop the curve bowing away from it by more than about the tracing tolerance. */
      var sl = Math.sqrt((x1 - x0) * (x1 - x0) + (y1 - y0) * (y1 - y0)) || 1, ux = (x1 - x0) / sl, uy = (y1 - y0) / sl;
      var cap = 2 * eps * t.k;
      var h0 = Math.min(sl / 3, cap / Math.max(1e-6, Math.abs(tx[i] * uy - ty[i] * ux)));
      var h1 = Math.min(sl / 3, cap / Math.max(1e-6, Math.abs(tx[j] * uy - ty[j] * ux)));
      var c1x = corner[i] ? x0 + (x1 - x0) / 3 : x0 + tx[i] * h0, c1y = corner[i] ? y0 + (y1 - y0) / 3 : y0 + ty[i] * h0;
      var c2x = corner[j] ? x1 - (x1 - x0) / 3 : x1 - tx[j] * h1, c2y = corner[j] ? y1 - (y1 - y0) / 3 : y1 - ty[j] * h1;
      d += 'C' + F(c1x) + ' ' + F(c1y) + ' ' + F(c2x) + ' ' + F(c2y) + ' ' + F(x1) + ' ' + F(y1);
    }
    return d + 'Z';
  }

  /* Field -> cleaned outlines: [{pts, outer}] with specks and tiny holes dropped. */
  function traceField(f, w, h, level, minArea, eps) {
    var loops = contours(f, w, h, level), out = [], sign = 0, big = 0, i;
    for (i = 0; i < loops.length; i++) {
      var a = area(loops[i]);
      if (Math.abs(a) > big) { big = Math.abs(a); sign = a > 0 ? 1 : -1; }
      loops[i] = { raw: loops[i], a: a };
    }
    for (i = 0; i < loops.length; i++) {
      if (Math.abs(loops[i].a) < Math.max(1, minArea)) continue;
      var pts = simplify(loops[i].raw, eps);
      if (pts.length >= 6) out.push({ pts: pts, outer: loops[i].a * sign > 0 });
    }
    return out;
  }

  /* ---- Main entry ------------------------------------------------------------------------ */

  /* imgd: {width, height, data} (RGBA, transparency kept).
     opts: mode 'single' | 'color', threshold (0-255 or null = auto), invert, colors (2-8),
           smooth (0-4), despeckle (0-64), dropBackground, fill (single-color hex),
           hidden / shown (hex colors turned off / on by hand in color mode),
           tile (copies per row, 1 = off), sheetIn (sheet side in inches), gapIn,
           widthIn (width of a single copy in inches; leave out to keep pixel size),
           upscale (how much the source was enlarged before tracing; widens the smoothing).
     Returns {svg, layers, palette, width, height, threshold, copies, copyIn, lightArt}. */
  function convert(imgd, opts) {
    var w = imgd.width, h = imgd.height, n = w * h, src = imgd.data;
    var data = new Uint8ClampedArray(src), i, x, y;
    var up = Math.max(1, Math.round(opts.upscale || 1));   // source pixels were enlarged this much
    var eps = 0.8, cornerCos = Math.cos(62 * Math.PI / 180);

    /* What is see-through, and what color is the rest? */
    var clear = 0, solid = 0, sr = 0, sg = 0, sb = 0;
    for (i = 0; i < n; i++) {
      if (src[i * 4 + 3] < 128) clear++;
      else { solid++; sr += src[i * 4]; sg += src[i * 4 + 1]; sb += src[i * 4 + 2]; }
    }
    var hasAlpha = clear > n * 0.01 && solid > 0;
    var mean = solid ? { r: sr / solid, g: sg / solid, b: sb / solid } : { r: 255, g: 255, b: 255 };
    var lightArt = hasAlpha && (0.299 * mean.r + 0.587 * mean.g + 0.114 * mean.b) > 150;

    var traced = [], palette = [], threshold = null;

    if (opts.mode === 'single') {
      /* See-through areas become white, or black when the artwork itself is light,
         so white-on-transparent designs still stand out from their background. */
      var matte = lightArt ? 0 : 255;
      for (i = 0; i < n; i++) {
        var a = data[i * 4 + 3] / 255;
        data[i * 4] = data[i * 4] * a + matte * (1 - a);
        data[i * 4 + 1] = data[i * 4 + 1] * a + matte * (1 - a);
        data[i * 4 + 2] = data[i * 4 + 2] * a + matte * (1 - a);
      }
      var g = blurField(toGray(data, w, h), w, h, opts.smooth * up);
      threshold = opts.threshold == null ? otsuThreshold(g) : opts.threshold;
      var cutLight = !!opts.invert !== lightArt, level = threshold;
      if (!cutLight) { for (i = 0; i < n; i++) g[i] = 255 - g[i]; level = 255 - threshold; }
      traced.push({ color: opts.fill || '#000000', loops: traceField(g, w, h, level, opts.despeckle, eps) });
    } else {
      var IT = getTracer();
      for (i = 0; i < n; i++) {
        if (data[i * 4 + 3] < 128) { data[i * 4] = mean.r; data[i * 4 + 1] = mean.g; data[i * 4 + 2] = mean.b; }
        data[i * 4 + 3] = 255;
      }
      var q = IT.colorquantization({ width: w, height: h, data: data },
        IT.checkoptions({ numberofcolors: opts.colors, colorsampling: 2, colorquantcycles: 4, blurradius: 0 }));
      var pal = q.palette, P = pal.length, idx = new Uint8Array(n);
      for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
        i = y * w + x;
        idx[i] = src[i * 4 + 3] < 128 ? P : Math.max(0, q.array[y + 1][x + 1]);   // P = see-through
      }
      if (opts.smooth > 0) idx = modeFilter(idx, w, h, P + 1, Math.min(opts.smooth + 1, 3), 2);

      var count = new Uint32Array(P + 1), edge = new Uint32Array(P + 1);
      for (i = 0; i < n; i++) count[idx[i]]++;
      for (x = 0; x < w; x++) { edge[idx[x]]++; edge[idx[(h - 1) * w + x]]++; }
      for (y = 0; y < h; y++) { edge[idx[y * w]]++; edge[idx[y * w + w - 1]]++; }

      /* Background guess: the color that covers most of the border, plus near-identical shades.
         With a see-through background there is nothing to guess. */
      var auto = {};
      if (opts.dropBackground && !hasAlpha) {
        var bi = 0;
        for (i = 1; i < P; i++) if (edge[i] > edge[bi]) bi = i;
        for (i = 0; i < P; i++) {
          var dr = pal[i].r - pal[bi].r, dg = pal[i].g - pal[bi].g, db = pal[i].b - pal[bi].b;
          if (Math.sqrt(dr * dr + dg * dg + db * db) < 28) auto[i] = true;
        }
      }
      var hiddenSet = {}, shownSet = {};
      (opts.hidden || []).forEach(function (c) { hiddenSet[c] = true; });
      (opts.shown || []).forEach(function (c) { shownSet[c] = true; });

      var field = new Float32Array(n), seen = {};
      for (var c = 0; c < P; c++) {
        if (count[c] < Math.max(4, opts.despeckle)) continue;
        var hx = hex(pal[c]);
        if (seen[hx]) continue;
        seen[hx] = true;
        var hide = shownSet[hx] ? false : (hiddenSet[hx] ? true : !!auto[c]);
        palette.push({ color: hx, hidden: hide });
        if (hide) continue;
        for (i = 0; i < n; i++) field[i] = idx[i] === c ? 255 : 0;
        blurField(field, w, h, Math.max(1, Math.min(opts.smooth, 2)) * up);
        traced.push({ color: hx, loops: traceField(field, w, h, 127.5, opts.despeckle, eps) });
      }
    }

    var layers = [], box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    traced.forEach(function (ly) {
      var shapes = 0;
      ly.loops.forEach(function (lp) {
        if (lp.outer) shapes++;
        for (var k = 0; k < lp.pts.length; k += 2) {
          if (lp.pts[k] < box.x0) box.x0 = lp.pts[k]; if (lp.pts[k] > box.x1) box.x1 = lp.pts[k];
          if (lp.pts[k + 1] < box.y0) box.y0 = lp.pts[k + 1]; if (lp.pts[k + 1] > box.y1) box.y1 = lp.pts[k + 1];
        }
      });
      if (shapes) layers.push({ color: ly.color, shapes: shapes, loops: ly.loops });
    });

    /* Where each copy goes. Sizes in inches are written in 1/72 inch units, the scale
       Cricut Design Space expects. Without a size the traced pixel size is kept. */
    var tile = Math.max(1, opts.tile || 1), places = [{ k: 1, x: 0, y: 0 }];
    var outW = w, outH = h, copyIn = null;
    if (layers.length) {
      var bw = Math.max(1, box.x1 - box.x0), bh = Math.max(1, box.y1 - box.y0), k;
      if (tile > 1) {
        var sheet = (opts.sheetIn || 11.5) * 72, gap = (opts.gapIn == null ? 0.25 : opts.gapIn) * 72;
        var cell = (sheet - gap * (tile - 1)) / tile;
        k = Math.min(cell / bw, cell / bh);
        places = [];
        for (var gy = 0; gy < tile; gy++) for (var gx = 0; gx < tile; gx++) {
          places.push({ k: k,
            x: gx * (cell + gap) + (cell - bw * k) / 2 - box.x0 * k,
            y: gy * (cell + gap) + (cell - bh * k) / 2 - box.y0 * k });
        }
        outW = outH = Math.round(sheet);
        copyIn = { w: bw * k / 72, h: bh * k / 72 };
      } else if (opts.widthIn > 0) {
        k = opts.widthIn * 72 / bw;
        places = [{ k: k, x: -box.x0 * k, y: -box.y0 * k }];
        outW = Math.round(bw * k * 100) / 100; outH = Math.round(bh * k * 100) / 100;
        copyIn = { w: bw * k / 72, h: bh * k / 72 };
      }
    }

    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + outW + '" height="' + outH +
      '" viewBox="0 0 ' + outW + ' ' + outH + '">\n';
    layers.forEach(function (ly, li) {
      var d = '';
      places.forEach(function (t) {
        ly.loops.forEach(function (lp) { d += curvePath(lp.pts, t, cornerCos, eps); });
      });
      delete ly.loops;
      svg += '<path id="layer-' + (li + 1) + '" fill="' + ly.color + '" fill-rule="evenodd" d="' + d + '"/>\n';
    });
    svg += '</svg>\n';
    return { svg: svg, layers: layers, palette: palette, width: outW, height: outH, threshold: threshold,
             copies: places.length, copyIn: copyIn, lightArt: lightArt && opts.mode === 'single' };
  }

  var api = { convert: convert, otsuThreshold: otsuThreshold };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ToSVG = api;
})(typeof self !== 'undefined' ? self : this);
