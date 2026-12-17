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

  /* Separable box blur with a sliding window, so the cost does not grow with the radius.
     Two passes come close to a gaussian. */
  function blurField(g, w, h, r, passes) {
    r = Math.round(r);
    if (r < 1) return g;
    var tmp = new Float32Array(g.length), x, y, s, n, row, add, rem, k;
    for (var pass = 0; pass < (passes || 2); pass++) {
      for (y = 0; y < h; y++) {
        row = y * w; s = 0; n = 0;
        for (k = 0; k <= r && k < w; k++) { s += g[row + k]; n++; }
        for (x = 0; x < w; x++) {
          tmp[row + x] = s / n;
          add = x + r + 1; rem = x - r;
          if (add < w) { s += g[row + add]; n++; }
          if (rem >= 0) { s -= g[row + rem]; n--; }
        }
      }
      for (x = 0; x < w; x++) {
        s = 0; n = 0;
        for (k = 0; k <= r && k < h; k++) { s += tmp[k * w + x]; n++; }
        for (y = 0; y < h; y++) {
          g[y * w + x] = s / n;
          add = y + r + 1; rem = y - r;
          if (add < h) { s += tmp[add * w + x]; n++; }
          if (rem >= 0) { s -= tmp[rem * w + x]; n--; }
        }
      }
    }
    return g;
  }

  /* Grow the bright (inside) areas of a field by r pixels in every direction. */
  function growField(g, w, h, r) {
    if (r < 1) return g;
    var tmp = new Float32Array(g.length), x, y, k, m, v;
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      m = -Infinity;
      for (k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++) { v = g[y * w + k]; if (v > m) m = v; }
      tmp[y * w + x] = m;
    }
    for (x = 0; x < w; x++) for (y = 0; y < h; y++) {
      m = -Infinity;
      for (k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++) { v = tmp[k * w + x]; if (v > m) m = v; }
      g[y * w + x] = m;
    }
    return g;
  }

  /* Smooth a field without losing narrow strokes: the blurred field decides the outline,
     but anything that is clearly inside before blurring stays inside. */
  function smoothKeepingThin(f, w, h, r, margin, sharpR) {
    if (r < 1) return f;
    var sharp = new Float32Array(f);
    if (sharpR) blurField(sharp, w, h, sharpR, 1);
    blurField(f, w, h, r, 2);
    for (var i = 0; i < f.length; i++) { var v = sharp[i] - margin; if (v > f[i]) f[i] = v; }
    return f;
  }

  /* Squared distance from every pixel to the nearest pixel where zero[i] is set
     (Felzenszwalb and Huttenlocher's linear-time distance transform). */
  function distSq(zero, w, h) {
    var INF = 1e20, d = new Float64Array(w * h), m = Math.max(w, h), i, x, y;
    var f = new Float64Array(m), o = new Float64Array(m), v = new Int32Array(m), z = new Float64Array(m + 1);
    function pass(len) {
      var k = 0, q, s;
      v[0] = 0; z[0] = -INF; z[1] = INF;
      for (q = 1; q < len; q++) {
        do {
          s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
        } while (s <= z[k] && --k >= 0);
        k++; v[k] = q; z[k] = s; z[k + 1] = INF;
      }
      for (k = 0, q = 0; q < len; q++) {
        while (z[k + 1] < q) k++;
        o[q] = (q - v[k]) * (q - v[k]) + f[v[k]];
      }
    }
    for (i = 0; i < d.length; i++) d[i] = zero[i] ? 0 : INF;
    for (x = 0; x < w; x++) {
      for (y = 0; y < h; y++) f[y] = d[y * w + x];
      pass(h);
      for (y = 0; y < h; y++) d[y * w + x] = o[y];
    }
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) f[x] = d[y * w + x];
      pass(w);
      for (x = 0; x < w; x++) d[y * w + x] = o[x];
    }
    return d;
  }

  /* Parts of a shape narrower than about 2 * r pixels: wear the shape away by r with a round
     brush, grow what is left back, and mark whatever did not return. */
  function thinParts(inside, w, h, r, into) {
    var n = inside.length, i, flag = new Uint8Array(n);
    for (i = 0; i < n; i++) flag[i] = inside[i] ? 0 : 1;
    var d = distSq(flag, w, h), any = false;
    for (i = 0; i < n; i++) { flag[i] = d[i] > r * r ? 1 : 0; if (flag[i]) any = true; }
    if (!any) { for (i = 0; i < n; i++) if (inside[i]) into[i] = 255; return; }
    d = distSq(flag, w, h);
    var back = (r + 1.5) * (r + 1.5);
    for (i = 0; i < n; i++) if (inside[i] && d[i] > back) into[i] = 255;
  }

  /* Mask of what to add so that no part of the shape is narrower than 2 * r pixels.
     Finds the narrow parts, takes their centre line (the ridge of the distance to the edge)
     and draws it with a round brush of radius r. Wide parts are left exactly as they were. */
  function widenThin(inside, w, h, r) {
    var n = inside.length, i, flag = new Uint8Array(n);
    for (i = 0; i < n; i++) flag[i] = inside[i] ? 0 : 1;
    var d = distSq(flag, w, h), any = false;
    for (i = 0; i < n; i++) { flag[i] = d[i] > r * r ? 1 : 0; if (flag[i]) any = true; }
    var thin = new Uint8Array(n), count = 0;
    if (any) {
      var back = distSq(flag, w, h), lim = (r + 1.5) * (r + 1.5);
      for (i = 0; i < n; i++) if (inside[i] && back[i] > lim) { thin[i] = 1; count++; }
    } else {
      for (i = 0; i < n; i++) if (inside[i]) { thin[i] = 1; count++; }
    }
    if (!count) return null;
    /* Ignore tiny thin bits such as the very tips of sharp corners. */
    var stack = new Int32Array(count), minArea = Math.max(6, 3 * r * r), x, y, p, q, sp, k;
    for (i = 0; i < n; i++) {
      if (thin[i] !== 1) continue;
      var members = [i]; thin[i] = 2; sp = 0; stack[sp++] = i;
      while (sp) {
        p = stack[--sp]; x = p % w; y = (p - x) / w;
        var nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
        for (k = 0; k < 4; k++) { q = nb[k]; if (q >= 0 && thin[q] === 1) { thin[q] = 2; stack[sp++] = q; members.push(q); } }
      }
      if (members.length < minArea) for (k = 0; k < members.length; k++) thin[members[k]] = 0;
    }
    var ridge = new Uint8Array(n), found = false, pairs = [[-1, 0, 1, 0], [0, -1, 0, 1], [-1, -1, 1, 1], [1, -1, -1, 1]];
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      p = y * w + x;
      if (!thin[p]) continue;
      for (k = 0; k < 4; k++) {
        var ax = x + pairs[k][0], ay = y + pairs[k][1], bx = x + pairs[k][2], by = y + pairs[k][3];
        if (ax < 0 || bx < 0 || ax >= w || bx >= w || ay < 0 || by < 0 || ay >= h || by >= h) continue;
        var da = d[ay * w + ax], db = d[by * w + bx], dp = d[p];
        if ((dp >= da && dp > db) || (dp > da && dp >= db)) { ridge[p] = 1; found = true; break; }
      }
    }
    if (!found) return null;
    /* At a blunt end the centre line forks towards the corners. Drop those forks (points much
       closer to the edge than the centre line nearby), or the ends would swell into knobs. */
    var keepR = new Uint8Array(n);
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      p = y * w + x;
      if (!ridge[p]) continue;
      var top = 0;
      for (var yy = Math.max(0, y - r); yy <= Math.min(h - 1, y + r); yy++) {
        for (var xx = Math.max(0, x - r); xx <= Math.min(w - 1, x + r); xx++) {
          q = yy * w + xx;
          if (ridge[q] && d[q] > top) top = d[q];
        }
      }
      if (d[p] >= 0.45 * top) keepR[p] = 1;   // squared distances: about two thirds of the half-width
    }
    ridge = keepR;
    var reach = distSq(ridge, w, h), add = new Uint8Array(n);
    for (i = 0; i < n; i++) add[i] = reach[i] <= r * r ? 1 : 0;
    return add;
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
           layout ('even' square cells, 'tight' rows closed up, 'fill' as many as fit),
           widthIn (width of a single copy in inches; leave out to keep pixel size),
           upscale (how much the source was enlarged before tracing; widens the smoothing),
           thicken (0-6 steps of growing every shape), local (local cutoff, single mode),
           minWidthIn (narrowest part that cuts cleanly, default 1/16 in),
           fixThin (widen only the parts narrower than minWidthIn; needs a real size).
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
    var grow = Math.round((opts.thicken || 0) * Math.max(w, h) / 700);
    function insideOf(f, lv) {
      var b = new Uint8Array(n);
      for (var q = 0; q < n; q++) b[q] = f[q] > lv ? 1 : 0;
      return b;
    }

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
      var g = toGray(data, w, h);
      var otsu = otsuThreshold(g);
      var cutLight = !!opts.invert !== lightArt, level, margin;
      /* Work on an "ink" field where the part to cut is always the high side. */
      if (!cutLight) for (i = 0; i < n; i++) g[i] = 255 - g[i];
      if (opts.local) {
        /* Local cutoff: a pixel is ink when it stands out from its surroundings, so faint
           strokes and unevenly lit drawings survive. Solidly inked areas are kept as well,
           otherwise large filled shapes would come out hollow. */
        var c = opts.threshold == null ? 16 : 2 + (245 - opts.threshold) * 0.15;
        threshold = opts.threshold == null ? 152 : opts.threshold;
        var around = blurField(new Float32Array(g), w, h, Math.max(8, Math.round(Math.max(w, h) / 14)), 2);
        var solidInk = 255 - (cutLight ? 255 - otsu : otsu) * 0.5;
        for (i = 0; i < n; i++) g[i] = Math.max(g[i] - around[i] - c, g[i] - solidInk);
        level = 0; margin = 5;
      } else {
        threshold = opts.threshold == null ? otsu : opts.threshold;
        level = cutLight ? threshold : 255 - threshold; margin = 30;
      }
      growField(g, w, h, grow);
      smoothKeepingThin(g, w, h, opts.smooth * up, margin, 0);
      traced.push({ color: opts.fill || '#000000', loops: traceField(g, w, h, level, opts.despeckle, eps),
                    inside: insideOf(g, level), field: g, level: level });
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
      if (opts.smooth > 0) {
        var mr = Math.min(opts.smooth + 1, 3), raw = idx;
        idx = modeFilter(new Uint8Array(raw), w, h, P + 1, mr, 2);
        /* The tidy-up above also wipes out narrow strokes. Put a stroke back when it runs
           through a single color; a sliver between two different colors is edge fuzz and stays gone. */
        var back = new Uint8Array(idx), wr = mr + 1;
        for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
          i = y * w + x;
          var own = raw[i];
          if (own === idx[i] || own === P) continue;
          var other = -1, mixed = false;
          for (var yy = Math.max(0, y - wr); yy <= Math.min(h - 1, y + wr) && !mixed; yy++) {
            for (var xx = Math.max(0, x - wr); xx <= Math.min(w - 1, x + wr); xx++) {
              var v = idx[yy * w + xx];
              if (v === own) continue;
              if (other < 0) other = v; else if (v !== other) { mixed = true; break; }
            }
          }
          if (!mixed) back[i] = own;
        }
        idx = back;
      }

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
        growField(field, w, h, grow);
        smoothKeepingThin(field, w, h, Math.max(1, Math.min(opts.smooth, 2)) * up, 25, 1);
        traced.push({ color: hx, loops: traceField(field, w, h, 127.5, opts.despeckle, eps),
                      inside: insideOf(field, 127.5), field: opts.fixThin ? new Float32Array(field) : null, level: 127.5 });
      }
    }

    var layers, box;
    function measure() {
    layers = []; box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    traced.forEach(function (ly) {
      var shapes = 0;
      ly.loops.forEach(function (lp) {
        if (lp.outer) shapes++;
        for (var k = 0; k < lp.pts.length; k += 2) {
          if (lp.pts[k] < box.x0) box.x0 = lp.pts[k]; if (lp.pts[k] > box.x1) box.x1 = lp.pts[k];
          if (lp.pts[k + 1] < box.y0) box.y0 = lp.pts[k + 1]; if (lp.pts[k + 1] > box.y1) box.y1 = lp.pts[k + 1];
        }
      });
      if (shapes) layers.push({ color: ly.color, shapes: shapes, loops: ly.loops, inside: ly.inside });
    });
    }

    /* Where each copy goes. Sizes in inches are written in 1/72 inch units, the scale
       Cricut Design Space expects. Without a size the traced pixel size is kept. */
    var tile = Math.max(1, opts.tile || 1), places, outW, outH, copyIn, gridOut;
    function arrange() {
    places = [{ k: 1, x: 0, y: 0 }]; outW = w; outH = h; copyIn = null; gridOut = null;
    if (layers.length) {
      var bw = Math.max(1, box.x1 - box.x0), bh = Math.max(1, box.y1 - box.y0), k;
      if (tile > 1) {
        var sheet = (opts.sheetIn || 11.5) * 72, gap = (opts.gapIn == null ? 0.25 : opts.gapIn) * 72;
        var cell = (sheet - gap * (tile - 1)) / tile;
        k = Math.min(cell / bw, cell / bh);
        /* 'even' keeps square cells. 'tight' closes the rows and columns up to the artwork.
           'fill' does the same and then adds as many extra rows or columns as the sheet holds. */
        var layout = opts.layout || 'even', cw = cell, ch = cell, cols = tile, rows = tile;
        if (layout !== 'even') { cw = bw * k; ch = bh * k; }
        if (layout === 'fill') {
          cols = Math.max(tile, Math.floor((sheet + gap + 0.01) / (cw + gap)));
          rows = Math.max(tile, Math.floor((sheet + gap + 0.01) / (ch + gap)));
        }
        places = [];
        for (var gy = 0; gy < rows; gy++) for (var gx = 0; gx < cols; gx++) {
          places.push({ k: k,
            x: gx * (cw + gap) + (cw - bw * k) / 2 - box.x0 * k,
            y: gy * (ch + gap) + (ch - bh * k) / 2 - box.y0 * k });
        }
        outW = Math.round((cols * (cw + gap) - gap) * 100) / 100;
        outH = Math.round((rows * (ch + gap) - gap) * 100) / 100;
        gridOut = { cols: cols, rows: rows, w: outW / 72, h: outH / 72 };
        copyIn = { w: bw * k / 72, h: bh * k / 72 };
      } else if (opts.widthIn > 0) {
        k = opts.widthIn * 72 / bw;
        places = [{ k: k, x: -box.x0 * k, y: -box.y0 * k }];
        outW = Math.round(bw * k * 100) / 100; outH = Math.round(bh * k * 100) / 100;
        copyIn = { w: bw * k / 72, h: bh * k / 72 };
      }
    }
    }
    measure(); arrange();

    /* Optional: widen only the parts that are too narrow to cut, leaving the rest untouched. */
    var minIn = opts.minWidthIn || 0.0625, widened = false;
    if (opts.fixThin && copyIn) {
      var fr = Math.ceil((minIn / 2) * 72 / places[0].k);
      if (fr >= 2) traced.forEach(function (ly) {
        var add = ly.field ? widenThin(ly.inside, w, h, fr) : null;
        if (!add) return;
        var gf = new Float32Array(n), q;
        for (q = 0; q < n; q++) gf[q] = add[q] ? 255 : 0;
        blurField(gf, w, h, 1, 2);
        for (q = 0; q < n; q++) { var nv = ly.level + gf[q] - 127.5; if (nv > ly.field[q]) ly.field[q] = nv; }
        ly.loops = traceField(ly.field, w, h, ly.level, opts.despeckle, eps);
        ly.inside = insideOf(ly.field, ly.level);
        widened = true;
      });
      if (widened) { measure(); arrange(); }
    }

    /* With a real size known, find the parts too narrow to cut and weed cleanly. */
    var thinD = '', thinCount = 0;
    if (copyIn) {
      var rad = Math.round(0.9 * (minIn / 2) * 72 / places[0].k);
      if (rad >= 1) {
        var thin = new Float32Array(n);
        layers.forEach(function (ly) { thinParts(ly.inside, w, h, rad, thin); });
        blurField(thin, w, h, 1, 1);
        var tl = traceField(thin, w, h, 100, Math.max(6, 3 * rad * rad), eps);
        tl.forEach(function (lp) { if (lp.outer) thinCount++; });
        places.forEach(function (t) { tl.forEach(function (lp) { thinD += curvePath(lp.pts, t, cornerCos, eps); }); });
      }
    }

    var head = '<svg xmlns="http://www.w3.org/2000/svg" width="' + outW + '" height="' + outH +
      '" viewBox="0 0 ' + outW + ' ' + outH + '">\n', body = '';
    layers.forEach(function (ly, li) {
      var d = '';
      places.forEach(function (t) {
        ly.loops.forEach(function (lp) { d += curvePath(lp.pts, t, cornerCos, eps); });
      });
      delete ly.loops; delete ly.inside;
      body += '<path id="layer-' + (li + 1) + '" fill="' + ly.color + '" fill-rule="evenodd" d="' + d + '"/>\n';
    });
    var svg = head + body + '</svg>\n';
    /* The preview adds the too-thin areas on top; the downloaded file never contains them. */
    var preview = thinD ? head + body + '<path class="thin" fill-rule="evenodd" d="' + thinD + '"/>\n</svg>\n' : svg;
    return { svg: svg, preview: preview, thin: thinCount, widened: widened, minWidthIn: minIn,
             layers: layers, palette: palette, width: outW, height: outH, threshold: threshold,
             copies: places.length, copyIn: copyIn, grid: gridOut, lightArt: lightArt && opts.mode === 'single' };
  }

  var api = { convert: convert, otsuThreshold: otsuThreshold };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ToSVG = api;
})(typeof self !== 'undefined' ? self : this);
