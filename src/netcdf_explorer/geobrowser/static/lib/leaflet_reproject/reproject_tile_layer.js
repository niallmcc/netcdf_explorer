/*
 * reproject_tile_layer.js: show ordinary map tiles (e.g. OpenStreetMap) on a
 * Leaflet map in any proj4 CRS, by warping them in the browser.
 *
 * Requires Leaflet 1.9, proj4js and Proj4Leaflet, loaded first. Keep
 * reproject_tile_worker.js next to this file: the tile layer starts it as a web worker.
 *
 *   const crs = L.Reproject.crsFromDefinition(def);   // def: one of projections/*.json
 *   const map = L.map('map', { crs, maxZoom: crs.options.resolutions.length - 1 });
 *   L.tileLayer.reprojected('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
 *     attribution: '&copy; OpenStreetMap contributors',
 *   }).addTo(map);
 *
 * Adds to the global L:
 *   L.TileLayer.Reprojected, L.tileLayer.reprojected(url?, options?)   the warping tile layer
 *   L.Reproject.crsFromDefinition(def)   L.Proj.CRS from a projection definition (below)
 *   L.Reproject.loadDefinitions(dir)     fetch dir/index.json and every definition it lists
 *   L.Reproject.defaultView(crs, size)   { center, zoom } showing the CRS's whole extent
 *   L.Reproject.projectIfValid(crs, ll)  projected point, or null if ll isn't a real point of crs
 *   L.Reproject.graticule(crs, options)  dashed lat/lng lines, clipped to the CRS (an L.Polyline)
 *
 * A projection definition is a plain object, as stored in projections/*.json:
 *   code       e.g. "EPSG:27700"
 *   name       label, e.g. for a menu
 *   group      menu section, e.g. "Polar"
 *   proj4      proj4 definition string
 *   areaOfUse  [west, south, east, north] in degrees; east < west crosses the antimeridian
 * and optionally:
 *   extent     [minX, minY, maxX, maxY] in projected units; default: the area of use, projected, plus 5%
 *   grid       { origin: [x, y], resolutions: [...] } to match a published tile grid;
 *              default: a square power-of-two grid anchored at the top-left of the extent
 *   view       { center: [lat, lng], zoom }; default: L.Reproject.defaultView
 *
 * The layer also works on any L.Proj.CRS you build yourself, as long as you set
 * crs.proj4def to its proj4 definition string (the workers rebuild the projection
 * from it). crsFromDefinition does that for you.
 */
(function () {
  'use strict';

  if (!window.L || !L.Proj || !window.proj4) {
    throw new Error('reproject_tile_layer.js needs Leaflet, proj4js and Proj4Leaflet loaded first');
  }

  // Where this file was loaded from, so the worker (and the default proj4 copy) are found
  // next to it rather than next to whichever page includes it.
  const SCRIPT_URL = (document.currentScript && document.currentScript.src) || location.href;

  // The proj4 script the page already loaded, so the workers use the same version;
  // failing that, the vendored copy next to this file.
  function defaultProj4Url() {
    for (const s of document.getElementsByTagName('script')) {
      if (/(^|\/)proj4(-src)?(\.min)?\.js(\?|$)/.test(s.src)) return s.src;
    }
    return new URL('vendor/proj4js/2.9.0/proj4.js', SCRIPT_URL).href;
  }

  // =========================================================================
  // CRS helpers
  // =========================================================================

  // Bounding box of the area of use in projected coordinates: project a grid of points
  // across it (the edges alone are not enough, e.g. a polar cap's pole is inside).
  function extentFromAreaOfUse(def) {
    let [w, s, e, n] = def.areaOfUse;
    if (e < w) e += 360;
    const proj = proj4(def.proj4), N = 64;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i <= N; i++) {
      for (let j = 0; j <= N; j++) {
        let p;
        try { p = proj.forward([w + (e - w) * i / N, s + (n - s) * j / N]); } catch (err) { continue; }
        if (!isFinite(p[0]) || !isFinite(p[1])) continue;
        minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
        minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
      }
    }
    const padX = (maxX - minX) * 0.05, padY = (maxY - minY) * 0.05;
    return [minX - padX, minY - padY, maxX + padX, maxY + padY];
  }

  // Leaflet assumes every pixel converts to a lat/lng: it unprojects the viewport's top-left
  // corner when laying out tile levels, and the mouse position on every move. Projections
  // with a bounded domain (e.g. LAEA, which only reaches the antipode) can't do that beyond
  // their edge, and Leaflet then throws "Invalid LatLng object: (NaN, NaN)". So such points
  // unproject to a placeholder LatLng that remembers its projected position, and project()
  // hands that position straight back, keeping the round trip Leaflet relies on exact.
  function allowOutOfDomain(crs) {
    const projection = crs.projection;
    const unproject = projection.unproject.bind(projection);
    const project = projection.project.bind(projection);
    projection.unproject = (p, ...rest) => {
      try {
        const ll = unproject(p, ...rest);
        if (isFinite(ll.lat) && isFinite(ll.lng)) return ll;
      } catch (e) { /* proj4 gave NaN, which L.LatLng rejects */ }
      const placeholder = L.latLng(0, 0);
      placeholder.outside = true;
      placeholder.projected = L.point(p.x, p.y);
      return placeholder;
    };
    projection.project = (ll, ...rest) => (ll.outside ? ll.projected.clone() : project(ll, ...rest));
  }

  function crsFromDefinition(def) {
    const [minX, minY, maxX, maxY] = def.extent || extentFromAreaOfUse(def);
    let origin, resolutions;
    if (def.grid) {
      ({ origin, resolutions } = def.grid);
    } else {
      // level 0 is one 256px tile covering the extent; halve down to about 25cm (or 1e-6°) per pixel
      const res0 = Math.max(maxX - minX, maxY - minY) / 256;
      const finest = /\+proj=longlat\b/.test(def.proj4) ? 1e-6 : 0.25;
      const levels = Math.min(25, Math.ceil(Math.log2(res0 / finest)) + 1);
      origin = [minX, maxY];
      resolutions = Array.from({ length: levels }, (_, i) => res0 / 2 ** i);
    }
    const crs = new L.Proj.CRS(def.code, def.proj4, {
      origin, resolutions, bounds: L.bounds([minX, minY], [maxX, maxY]),
    });
    crs.proj4def = def.proj4;
    allowOutOfDomain(crs);
    return crs;
  }

  // Fetch dir/index.json (a list of file names, in order) and each definition it lists.
  // Files that fail to load or whose proj4 string proj4js can't parse are skipped with a warning.
  async function loadDefinitions(dir = 'projections/') {
    const base = new URL(dir.endsWith('/') ? dir : dir + '/', location.href);
    const files = await fetch(new URL('index.json', base)).then(r => r.json());
    const defs = await Promise.all(files.map(f =>
      fetch(new URL(f, base))
        .then(r => { if (!r.ok) throw new Error(`${r.status}`); return r.json(); })
        .then(d => { proj4(d.proj4); return d; })   // fail early on a bad definition string
        .catch(err => { console.warn(`skipping ${dir}${f}:`, err.message || err); return null; })));
    return defs.filter(Boolean);
  }

  // The centre of the CRS's extent, at the deepest zoom where the whole extent fits in
  // size (an L.Point in px, e.g. map.getSize()).
  function defaultView(crs, size) {
    const b = crs.options.bounds, res = crs.options.resolutions;
    const w = b.max.x - b.min.x, h = b.max.y - b.min.y;
    let zoom = 0;
    while (zoom + 1 < res.length && w / res[zoom + 1] <= size.x && h / res[zoom + 1] <= size.y) zoom++;
    const center = crs.projection.unproject(L.point((b.min.x + b.max.x) / 2, (b.min.y + b.max.y) / 2));
    return { center, zoom };
  }

  // Projected point for ll if it is a genuine point of `crs`, else null. Out-of-domain
  // points often project to NaN, throw, or come back as a different place, so check the round trip.
  function projectIfValid(crs, ll) {
    if (ll.outside) return null;   // placeholder for a point beyond the projection's edge
    try {
      const p = crs.projection.project(ll);
      if (!isFinite(p.x) || !isFinite(p.y)) return null;
      const back = crs.projection.unproject(p);
      const dLon = ((back.lng - ll.lng + 540) % 360) - 180;
      return Math.abs(back.lat - ll.lat) < 1e-6 && Math.abs(dLon) < 1e-6 ? p : null;
    } catch (e) {
      return null;
    }
  }

  // =========================================================================
  // Graticule: vector lines that Proj4Leaflet projects exactly, useful as an alignment
  // check against the warped tiles. Lines are split where they leave the CRS's valid
  // area or jump across a projection seam.
  // =========================================================================
  function graticule(crs, options) {
    const o = Object.assign({ latStep: 10, lngStep: 30 }, options);
    const b = crs.options.bounds;
    const jump = Math.max(b.max.x - b.min.x, b.max.y - b.min.y) / 8;
    const lines = [];
    const addLine = pts => {
      let seg = [], prev = null;
      for (const ll of pts) {
        let p = projectIfValid(crs, ll);
        if (p && !b.contains(p)) p = null;   // clip to the CRS extent
        if (!p || (prev && Math.hypot(p.x - prev.x, p.y - prev.y) > jump)) {
          if (seg.length > 1) lines.push(seg);
          seg = [];
        }
        if (p) seg.push(ll);
        prev = p;
      }
      if (seg.length > 1) lines.push(seg);
    };
    for (let lat = -90 + o.latStep; lat < 90; lat += o.latStep) {
      const pts = [];
      for (let lng = -180; lng <= 180; lng += 1) pts.push(L.latLng(lat, lng));
      addLine(pts);
    }
    for (let lng = -180; lng < 180; lng += o.lngStep) {
      const pts = [];
      for (let lat = -89; lat <= 89; lat += 0.5) pts.push(L.latLng(lat, lng));
      addLine(pts);
    }
    const style = Object.assign(
      { color: '#c03', weight: 1, opacity: 0.6, dashArray: '3 3', interactive: false }, options);
    delete style.latStep;
    delete style.lngStep;
    return L.polyline(lines, style);
  }

  // =========================================================================
  // Reprojecting tile layer
  //
  // A thin Leaflet wrapper: each tile request is posted to a pool of web workers
  // (reproject_tile_worker.js), which fetch the source tiles, warp them into the map's
  // CRS and post the pixels back. The main thread only copies those pixels onto
  // the tile's canvas, so panning and zooming stay smooth while tiles render.
  // =========================================================================
  const DEFAULT_SOURCE = {
    kind: 'webmercator',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    tileSize: 256,
    minZoom: 0,
    maxZoom: 19,
  };

  L.TileLayer.Reprojected = L.GridLayer.extend({
    options: {
      workerUrl: new URL('reproject_tile_worker.js', SCRIPT_URL).href,
      proj4Url: null,        // proj4js for the workers; default: the page's own proj4 script
      workers: Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)),
      // Source tile set; must be a plain object, since it is sent to the workers. Fields
      // left out are taken from DEFAULT_SOURCE (OpenStreetMap).
      // kind 'webmercator': standard XYZ tiles {url, tileSize, minZoom, maxZoom}.
      // kind 'proj': any tile grid over a proj4 projection, given as
      //   { url, tileSize, minZoom, maxZoom, def, origin, resolutions, bounds: [minX, minY, maxX, maxY] }.
      source: null,
      meshStep: 16,          // destination pixels between exactly-projected mesh vertices
      maxMeshError: 0.5,     // source px; cells whose interpolation is worse are projected per pixel
      probeStep: 4,          // destination px between probes when the mesh finds nothing valid in a tile
      maxSourceSize: 2048,   // cap on the source canvas side in px (limits tiles fetched per destination tile)
      cacheSize: 400,        // source tiles cached per worker
    },

    // new L.TileLayer.Reprojected(url?, options?): url is the source's {z}/{x}/{y} template
    initialize(url, options) {
      if (typeof url !== 'string') { options = url; url = null; }
      L.setOptions(this, options);
      this.options.source = Object.assign({}, DEFAULT_SOURCE, this.options.source, url ? { url } : null);
    },

    onAdd(map) {
      const crs = map.options.crs;
      if (!crs.proj4def) {
        throw new Error('L.TileLayer.Reprojected needs a map CRS with a proj4def string ' +
                        '(use L.Reproject.crsFromDefinition, or set crs.proj4def yourself)');
      }
      const o = this.options;
      const init = {
        type: 'init',
        proj4Url: o.proj4Url || defaultProj4Url(),
        dest: { def: crs.proj4def, origin: crs.options.origin, resolutions: crs.options.resolutions },
        source: o.source,
        options: { meshStep: o.meshStep, maxMeshError: o.maxMeshError, probeStep: o.probeStep,
                   maxSourceSize: o.maxSourceSize, cacheSize: o.cacheSize },
      };
      this._seq = 0;
      this._pending = new Map();   // request id -> { canvas, done, worker }
      this._workers = Array.from({ length: o.workers }, () => {
        const w = new Worker(o.workerUrl);
        w.busy = 0;
        w.onmessage = e => this._onResult(w, e.data);
        w.onerror = e => console.error('reprojection worker:', e.message);
        w.postMessage(init);
        return w;
      });
      this.on('tileunload', this._onTileUnload, this);
      L.GridLayer.prototype.onAdd.call(this, map);
    },

    onRemove(map) {
      L.GridLayer.prototype.onRemove.call(this, map);
      this.off('tileunload', this._onTileUnload, this);
      this._workers.forEach(w => w.terminate());
      this._workers = [];
      this._pending.clear();
    },

    createTile(coords, done) {
      const size = this.getTileSize();
      const canvas = L.DomUtil.create('canvas', 'leaflet-tile');
      canvas.width = size.x;
      canvas.height = size.y;
      // send it to the least busy worker
      const worker = this._workers.reduce((a, b) => (b.busy < a.busy ? b : a));
      const id = ++this._seq;
      canvas._reprojectId = id;
      this._pending.set(id, { canvas, done, worker });
      worker.busy++;
      worker.postMessage({ type: 'render', id, x: coords.x, y: coords.y, z: coords.z, w: size.x, h: size.y });
      return canvas;
    },

    _onResult(worker, msg) {
      const p = this._pending.get(msg.id);
      if (!p) return;   // tile was unloaded meanwhile
      this._pending.delete(msg.id);
      worker.busy--;
      if (msg.error) return p.done(new Error(msg.error), p.canvas);
      if (msg.buffer) {
        p.canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(msg.buffer), msg.w, msg.h), 0, 0);
      }
      p.done(null, p.canvas);
    },

    // Leaflet dropped a tile (panned or zoomed away): stop the worker spending time on it
    _onTileUnload(e) {
      const id = e.tile._reprojectId, p = this._pending.get(id);
      if (!p) return;
      this._pending.delete(id);
      p.worker.busy--;
      p.worker.postMessage({ type: 'cancel', id });
    },
  });

  L.tileLayer.reprojected = (url, options) => new L.TileLayer.Reprojected(url, options);

  L.Reproject = {
    crsFromDefinition, loadDefinitions, defaultView, projectIfValid, graticule, extentFromAreaOfUse,
  };
})();
