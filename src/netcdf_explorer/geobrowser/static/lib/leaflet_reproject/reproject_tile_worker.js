// Web worker that renders reprojected map tiles.
//
// It does all the heavy work for L.TileLayer.Reprojected: projecting the mesh,
// choosing the source zoom, fetching and decoding source tiles, and the
// per-pixel resampling. The main thread only posts tile requests and copies the
// finished pixels onto each tile's canvas.
//
// Messages in:
//   { type: 'init', proj4Url, dest, source, options }   once, before any render
//   { type: 'render', id, x, y, z, w, h }     render one destination tile
//   { type: 'cancel', id }                     Leaflet dropped the tile; skip it if not started
// Messages out:
//   { id, buffer, w, h }   RGBA pixels (transferred)
//   { id, empty: true }    nothing valid in this tile
//   { id, error }          failure


const D2R = Math.PI / 180;
let dest, source, opt;
const cache = new Map();      // source tile key -> Promise<ImageBitmap>
const cancelled = new Set();

// ---------------------------------------------------------------------------
// Destination CRS: tile grid (origin + resolutions) over a proj4 projection.
// Same pixel convention as Proj4Leaflet: x = origin.x + gx * res, y = origin.y - gy * res.
// ---------------------------------------------------------------------------
function makeDest(d) {
  const proj = proj4(d.def);
  return {
    res: d.resolutions,
    ox: d.origin[0],
    oy: d.origin[1],
    // global destination pixel -> [lng, lat], or null if outside the projection's valid area.
    // Out-of-domain points often come back NaN, throw, or land somewhere else, so check that
    // projecting the result forward again gives back the same point.
    toLngLat(gx, gy, z) {
      const r = this.res[z], x = this.ox + gx * r, y = this.oy - gy * r;
      try {
        const ll = proj.inverse([x, y]);
        if (!isFinite(ll[0]) || !isFinite(ll[1]) || Math.abs(ll[1]) > 90) return null;
        const p = proj.forward(ll);
        if (!(Math.abs(p[0] - x) <= r * 0.01 && Math.abs(p[1] - y) <= r * 0.01)) return null;
        return ll;
      } catch (e) {
        return null;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Source tile set. Two kinds:
//   { kind: 'webmercator', url, ... }                   standard XYZ tiles (EPSG:3857)
//   { kind: 'proj', def, origin, resolutions, bounds }  any tile grid over a proj4 projection
// toPixel returns the global source pixel at zoom z; lng may lie outside ±180
// (it has been unwrapped by the caller), which both kinds handle.
// ---------------------------------------------------------------------------
function makeSource(s) {
  if (s.kind === 'webmercator') {
    const maxLat = s.maxLat ?? 85.0511287798;
    return {
      ...s,
      wrapTiles: z => 2 ** z,
      isValid: (lng, lat) => Math.abs(lat) <= maxLat,
      toPixel(lng, lat, z) {
        const scale = s.tileSize * 2 ** z;
        return [
          scale * (lng / 360 + 0.5),
          scale * (0.5 - Math.log(Math.tan(Math.PI / 4 + lat * D2R / 2)) / (2 * Math.PI)),
        ];
      },
    };
  }
  if (s.kind === 'proj') {
    const proj = proj4(s.def);
    const [bx0, by0, bx1, by1] = s.bounds || [-Infinity, -Infinity, Infinity, Infinity];
    const fwd = (lng, lat) => { try { return proj.forward([lng, lat]); } catch (e) { return [NaN, NaN]; } };
    return {
      ...s,
      maxZoom: Math.min(s.maxZoom ?? Infinity, s.resolutions.length - 1),
      wrapTiles: () => null,
      isValid(lng, lat) {
        const p = fwd(lng, lat);
        return isFinite(p[0]) && isFinite(p[1]) && p[0] >= bx0 && p[0] <= bx1 && p[1] >= by0 && p[1] <= by1;
      },
      toPixel(lng, lat, z) {
        const p = fwd(lng, lat), r = s.resolutions[z];
        return [(p[0] - s.origin[0]) / r, (s.origin[1] - p[1]) / r];
      },
    };
  }
  throw new Error(`unknown source kind ${s.kind}`);
}

// ---------------------------------------------------------------------------
// Source tile loading, cached as promises so tiles sharing a source image fetch it once
// ---------------------------------------------------------------------------
function loadSource(z, x, y) {
  const key = `${z}/${x}/${y}`;
  let p = cache.get(key);
  if (p) {
    cache.delete(key);   // move to most-recently-used position
    cache.set(key, p);
    return p;
  }
  const url = source.url.replace('{z}', z).replace('{x}', x).replace('{y}', y).replace('{s}', 'a');
  p = fetch(url, { mode: 'cors' })
    .then(r => { if (!r.ok) throw new Error(`${r.status} ${url}`); return r.blob(); })
    .then(b => createImageBitmap(b));
  p.catch(() => cache.delete(key));
  cache.set(key, p);
  while (cache.size > opt.cacheSize) {
    const oldest = cache.keys().next().value;
    cache.get(oldest).then(bm => bm.close(), () => {});
    cache.delete(oldest);
  }
  return p;
}

// ---------------------------------------------------------------------------
// Rendering one destination tile
// ---------------------------------------------------------------------------
async function render({ id, x: tx, y: ty, z: tz, w, h }) {
  const step = opt.meshStep;
  const nx = Math.ceil(w / step) + 1, ny = Math.ceil(h / step) + 1;
  const cx = nx - 1, cy = ny - 1;

  // destination pixel within this tile -> [lng, lat] valid in both CRSs, or null
  const toLL = (px, py) => {
    const ll = dest.toLngLat(tx * w + px, ty * h + py, tz);
    return ll && source.isValid(ll[0], ll[1]) ? ll : null;
  };

  // (a) exact positions at mesh vertices and cell centres
  const vLL = new Array(nx * ny), cLL = new Array(cx * cy);
  for (let j = 0; j < ny; j++)
    for (let i = 0; i < nx; i++)
      vLL[j * nx + i] = toLL(Math.min(i * step, w), Math.min(j * step, h));
  for (let j = 0; j < cy; j++)
    for (let i = 0; i < cx; i++)
      cLL[j * cx + i] = toLL(Math.min((i + 0.5) * step, w), Math.min((j + 0.5) * step, h));

  // Valid areas thinner than the mesh can slip between mesh points (e.g. a sliver just
  // inside the source's ±85° limit), so before giving up on a tile, probe it more densely.
  const probes = [];
  if (!vLL.some(Boolean) && !cLL.some(Boolean)) {
    const ps = opt.probeStep;
    for (let y = ps / 2; y < h; y += ps)
      for (let x = ps / 2; x < w; x += ps) {
        const ll = toLL(x, y);
        if (ll) probes.push({ x, y, ll });
      }
    if (!probes.length) return { id, empty: true };
  }

  // reference longitude for unwrapping: the valid point nearest the tile centre.
  // Unwrapping stops tiles that straddle the antimeridian from spanning the whole world.
  let refLng = null, best = Infinity;
  const consider = (x, y, ll) => {
    const d = (x - w / 2) ** 2 + (y - h / 2) ** 2;
    if (ll && d < best) { best = d; refLng = ll[0]; }
  };
  vLL.forEach((ll, k) => consider((k % nx) * step, Math.floor(k / nx) * step, ll));
  cLL.forEach((ll, k) => consider((k % cx + 0.5) * step, (Math.floor(k / cx) + 0.5) * step, ll));
  probes.forEach(p => consider(p.x, p.y, p.ll));
  const toSrc = (ll, z) => source.toPixel(ll[0] + 360 * Math.round((refLng - ll[0]) / 360), ll[1], z);

  // (b) choose the source zoom from the mesh: for each fully valid cell, measure how many
  // zoom-0 source pixels one destination pixel spans, and pick the zoom at which the most
  // compressed cell gets about one source px per destination px.
  const area4 = p => Math.abs((p[2][0] - p[0][0]) * (p[3][1] - p[1][1]) - (p[3][0] - p[1][0]) * (p[2][1] - p[0][1])) / 2;
  let need = -Infinity;
  for (let j = 0; j < cy; j++) {
    for (let i = 0; i < cx; i++) {
      const k = j * nx + i, q = [vLL[k], vLL[k + 1], vLL[k + nx + 1], vLL[k + nx]];
      if (q.some(ll => !ll)) continue;
      const a = area4(q.map(ll => toSrc(ll, 0)));
      if (a > 0) need = Math.max(need, Math.log2(step / Math.sqrt(a)));
    }
  }
  // no complete cell to measure (only slivers are valid): use 1px finite differences instead
  if (!isFinite(need)) {
    const pts = [];
    vLL.forEach((ll, k) => ll && pts.push([Math.min((k % nx) * step, w - 1), Math.min(Math.floor(k / nx) * step, h - 1)]));
    cLL.forEach((ll, k) => ll && pts.push([(k % cx + 0.5) * step, (Math.floor(k / cx) + 0.5) * step]));
    probes.forEach(p => pts.push([p.x, p.y]));
    for (const [x, y] of pts) {
      const a = toLL(x, y), bx = toLL(x + 1, y) || toLL(x - 1, y), by = toLL(x, y + 1) || toLL(x, y - 1);
      if (!a || !bx || !by) continue;
      const pa = toSrc(a, 0), pbx = toSrc(bx, 0), pby = toSrc(by, 0);
      const ar = Math.abs((pbx[0] - pa[0]) * (pby[1] - pa[1]) - (pby[0] - pa[0]) * (pbx[1] - pa[1]));
      if (ar > 0) need = Math.max(need, Math.log2(1 / Math.sqrt(ar)));
    }
  }
  const minZ = source.minZoom ?? 0, maxZ = source.maxZoom ?? 19;
  let z = isFinite(need) ? Math.ceil(need - 0.25) : minZ;
  z = Math.max(minZ, Math.min(maxZ, z));

  // (c) source positions at that zoom, and per cell: interpolate from the mesh, or project
  // every pixel exactly. Exact is used where a cell touches an invalid area, crosses the
  // longitude unwrap seam, or where bilinear interpolation is too far off at the cell centre.
  // The window is the bounding box of all valid points; exact cells can reach past it, so
  // then it is grown by one cell's extent. If it gets too large, drop the source zoom.
  let vS, cS, minX, minY, maxX, maxY;
  const exact = new Uint8Array(cx * cy);
  for (;; z--) {
    vS = vLL.map(ll => ll && toSrc(ll, z));
    cS = cLL.map(ll => ll && toSrc(ll, z));
    const pS = probes.map(p => toSrc(p.ll, z));
    minX = minY = Infinity; maxX = maxY = -Infinity;
    for (const p of vS.concat(cS, pS)) {
      if (!p) continue;
      minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
      minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
    }
    let anyExact = false, cellExtent = 0;
    for (let j = 0; j < cy; j++) {
      for (let i = 0; i < cx; i++) {
        const k = j * nx + i, c = cS[j * cx + i];
        const q = [vS[k], vS[k + 1], vS[k + nx], vS[k + nx + 1]];
        let isExact = !c || q.some(p => !p);
        if (!isExact) {
          const ix = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, iy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
          isExact = Math.hypot(ix - c[0], iy - c[1]) > opt.maxMeshError;
          cellExtent = Math.max(cellExtent, Math.hypot(q[3][0] - q[0][0], q[3][1] - q[0][1]),
                                            Math.hypot(q[2][0] - q[1][0], q[2][1] - q[1][1]));
        }
        exact[j * cx + i] = isExact;
        anyExact ||= isExact;
      }
    }
    // 4px covers bilinear sampling at the edges; slivers with no full cell fall back to one tile
    const pad = anyExact ? (cellExtent || source.tileSize) : 4;
    minX -= pad; minY -= pad; maxX += pad; maxY += pad;
    if (z <= minZ || Math.max(maxX - minX, maxY - minY) <= opt.maxSourceSize) break;
  }

  // (d) fetch the covering source tiles onto one canvas
  const ts = source.tileSize, nWorld = source.wrapTiles(z);
  const sx0 = Math.floor(minX / ts), sx1 = Math.floor(maxX / ts);
  const sy0 = Math.max(0, Math.floor(minY / ts));
  const sy1 = nWorld ? Math.min(nWorld - 1, Math.floor(maxY / ts)) : Math.floor(maxY / ts);
  if (sy1 < sy0 || sx1 < sx0) return { id, empty: true };
  const sw = (sx1 - sx0 + 1) * ts, sh = (sy1 - sy0 + 1) * ts;
  const srcCanvas = new OffscreenCanvas(sw, sh);
  const sctx = srcCanvas.getContext('2d', { willReadFrequently: true });
  const jobs = [];
  for (let sy = sy0; sy <= sy1; sy++) {
    for (let sx = sx0; sx <= sx1; sx++) {
      const wx = nWorld ? ((sx % nWorld) + nWorld) % nWorld : sx;
      jobs.push(loadSource(z, wx, sy)
        .then(bm => sctx.drawImage(bm, (sx - sx0) * ts, (sy - sy0) * ts))
        .catch(() => {}));   // a missing source tile leaves a transparent hole
    }
  }
  await Promise.all(jobs);
  if (cancelled.delete(id)) return null;   // Leaflet no longer wants this tile
  const sdata = sctx.getImageData(0, 0, sw, sh).data;
  const offX = sx0 * ts + 0.5, offY = sy0 * ts + 0.5;   // + 0.5: sample at source pixel centres

  // (e) render: destination pixel centre -> source position -> bilinear sample
  const od = new Uint8ClampedArray(w * h * 4);
  const sample = (o4, px, py) => {
    if (px < -1 || py < -1 || px > sw || py > sh) return;
    // clamp to the edge pixels, so points within half a pixel of the source's edge
    // (e.g. right at ±85.05° for Web Mercator) still get a colour
    px = Math.min(Math.max(px, 0), sw - 1.001);
    py = Math.min(Math.max(py, 0), sh - 1.001);
    const x0 = Math.floor(px), y0 = Math.floor(py);
    const ax = px - x0, ay = py - y0;
    const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4;
    const w00 = (1 - ax) * (1 - ay), w10 = ax * (1 - ay), w01 = (1 - ax) * ay, w11 = ax * ay;
    for (let c = 0; c < 4; c++)
      od[o4 + c] = w00 * sdata[i00 + c] + w10 * sdata[i10 + c] + w01 * sdata[i01 + c] + w11 * sdata[i11 + c];
  };
  for (let y = 0; y < h; y++) {
    const fj = (y + 0.5) / step, j = Math.min(Math.floor(fj), cy - 1), v = fj - j;
    for (let x = 0; x < w; x++) {
      const fi = (x + 0.5) / step, i = Math.min(Math.floor(fi), cx - 1), u = fi - i;
      const o4 = (y * w + x) * 4;
      if (exact[j * cx + i]) {
        const ll = toLL(x + 0.5, y + 0.5);
        if (!ll) continue;
        const p = toSrc(ll, z);
        sample(o4, p[0] - offX, p[1] - offY);
      } else {
        const k = j * nx + i, a = vS[k], b = vS[k + 1], c = vS[k + nx], d = vS[k + nx + 1];
        const px = (1 - v) * ((1 - u) * a[0] + u * b[0]) + v * ((1 - u) * c[0] + u * d[0]);
        const py = (1 - v) * ((1 - u) * a[1] + u * b[1]) + v * ((1 - u) * c[1] + u * d[1]);
        sample(o4, px - offX, py - offY);
      }
    }
  }
  return { id, buffer: od.buffer, w, h };
}

// ---------------------------------------------------------------------------
self.onmessage = async e => {
  const m = e.data;
  if (m.type === 'init') {
    // the page tells us which proj4js to use (normally the same copy it loaded itself)
    if (typeof proj4 === 'undefined') importScripts(m.proj4Url);
    dest = makeDest(m.dest);
    source = makeSource(m.source);
    opt = m.options;
  } else if (m.type === 'cancel') {
    cancelled.add(m.id);
  } else if (m.type === 'render') {
    if (cancelled.delete(m.id)) return;
    try {
      const out = await render(m);
      if (out) self.postMessage(out, out.buffer ? [out.buffer] : []);
    } catch (err) {
      self.postMessage({ id: m.id, error: String(err && err.message || err) });
    }
  }
};
