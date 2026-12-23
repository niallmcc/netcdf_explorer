
// projection definitions offered in the projection menu (from the leaflet_reproject plugin)
const PROJECTIONS_DIR = "lib/leaflet_reproject/projections/";

// remembers the viewer's chosen projection between visits
const PROJECTION_STORAGE_KEY = "geobrowser.projection";

// plots are shown when zoomed in closer than this many metres per screen pixel
const PLOT_MAX_METRES_PER_PIXEL = 150;

// An image overlay whose image covers a box given by its four corners.  On a map in a different
// projection from the image the box is not a rectangle, so the image is warped (with a CSS
// perspective transform) to fit the four corners after projection.  Over the size of a plot
// box (~25km) this is accurate to within a pixel.
L.ImageOverlay.Warped = L.ImageOverlay.extend({

    // corners: L.LatLng of the image's top left, top right, bottom right and bottom left corners
    initialize: function(url, corners, options) {
        this._corners = corners;
        L.ImageOverlay.prototype.initialize.call(this, url, L.latLngBounds(this._corners), options);
    },

    onAdd: function(map) {
        L.ImageOverlay.prototype.onAdd.call(this, map);
        this.on("load", this._reset, this);
    },

    onRemove: function(map) {
        this.off("load", this._reset, this);
        L.ImageOverlay.prototype.onRemove.call(this, map);
    },

    _reset: function() {
        this._warp((corner) => this._map.latLngToLayerPoint(corner));
    },

    _animateZoom: function(e) {
        this._warp((corner) => this._map._latLngToNewLayerPoint(corner, e.zoom, e.center));
    },

    _warp: function(to_layer_point) {
        const image = this._image;
        const w = image.naturalWidth, h = image.naturalHeight;
        if (!w || !h) {
            image.style.visibility = "hidden"; // wait until the image has loaded and its size is known
            return;
        }
        const p = this._corners.map(to_layer_point);
        const t = L.ImageOverlay.Warped.perspective_transform(
            [0, 0, w, 0, w, h, 0, h],
            [p[0].x, p[0].y, p[1].x, p[1].y, p[2].x, p[2].y, p[3].x, p[3].y]);
        image.style.width = w + "px";
        image.style.height = h + "px";
        image.style.transformOrigin = "0 0";
        image.style.transform = "matrix3d(" + t.join(",") + ")";
        image.style.visibility = "";
    }
});

// CSS matrix3d values mapping the four points src (x0,y0,...,x3,y3) onto the four points dst
L.ImageOverlay.Warped.perspective_transform = function(src, dst) {
    const adj = (m) => [ // adjugate of a 3x3 matrix
        m[4]*m[8]-m[5]*m[7], m[2]*m[7]-m[1]*m[8], m[1]*m[5]-m[2]*m[4],
        m[5]*m[6]-m[3]*m[8], m[0]*m[8]-m[2]*m[6], m[2]*m[3]-m[0]*m[5],
        m[3]*m[7]-m[4]*m[6], m[1]*m[6]-m[0]*m[7], m[0]*m[4]-m[1]*m[3]
    ];
    const mul = (a, b) => { // 3x3 matrix product
        const c = [];
        for (let i = 0; i < 3; i++) {
            for (let j = 0; j < 3; j++) {
                c.push(a[3*i]*b[j] + a[3*i+1]*b[3+j] + a[3*i+2]*b[6+j]);
            }
        }
        return c;
    };
    const mulv = (m, v) => [
        m[0]*v[0]+m[1]*v[1]+m[2]*v[2], m[3]*v[0]+m[4]*v[1]+m[5]*v[2], m[6]*v[0]+m[7]*v[1]+m[8]*v[2]
    ];
    // matrix mapping the unit basis to the four points q
    const basis_to_points = (q) => {
        const m = [q[0], q[2], q[4], q[1], q[3], q[5], 1, 1, 1];
        const v = mulv(adj(m), [q[6], q[7], 1]);
        return mul(m, [v[0], 0, 0, 0, v[1], 0, 0, 0, v[2]]);
    };
    const t = mul(basis_to_points(dst), adj(basis_to_points(src)));
    for (let i = 0; i < 9; i++) {
        t[i] /= t[8];
    }
    // column-major 4x4
    return [t[0], t[3], 0, t[6],
            t[1], t[4], 0, t[7],
            0,    0,    1, 0,
            t[2], t[5], 0, t[8]];
};

L.imageOverlay.warped = function(url, corners, options) {
    return new L.ImageOverlay.Warped(url, corners, options);
};

class GeoBrowser {

    // options (all optional):
    //   projection:   code of the projection to start in, e.g. "EPSG:3413", unless the viewer chose another
    //   layer:        plot layer to start with, e.g. "visible"; default: the first in the menu
    //   time_range:   time range to start with, e.g. "2024_2025"; default: the last in the menu
    constructor(map_id, options) {
        this.map_id = map_id;
        this.options = options || {};
        this.map = null;

        this.labels_visible = false;
        this.outlines_visible = true;
        this.boxes_visible = true;
        this.base_layer = null; // set from the box layers in index.json by load

        this.box_layers = {};
        this.plot_layers = {};
        this.feature_layers = {};
        this.marker_layers = {};
        this.feature_name_control = document.getElementById("feature_name");
        this.feature_search_control = document.getElementById("feature_search");
        this.reset_search_control = document.getElementById("reset_search");
        this.select_time_range_control = document.getElementById("select_time_range");
        this.next_time_range_control = document.getElementById("next_time_range");
        this.base_layer_control = document.getElementById("base_layer");
        this.base_layer_control.addEventListener("input", (evt) => {
            this.set_base_layer();
        })
        this.show_labels_control = document.getElementById("show_labels");
        this.show_labels_control.addEventListener("input",  (evt) => {
           this.set_label_visibility();
        });
        this.show_boxes_control = document.getElementById("show_boxes");
        this.show_boxes_control.addEventListener("input",  (evt) => {
           this.set_boxes_visibility();
        });
        this.show_outlines_control = document.getElementById("show_outlines");
        this.show_outlines_control.addEventListener("input",  (evt) => {
           this.set_outlines_visibility();
        });
        this.feature_search_control.addEventListener("click", (evt) => {
           this.search_for(this.feature_name_control.value);
           evt.preventDefault();
           return false;
        });
        this.reset_search_control.addEventListener("click", (evt) => {
           this.reset_search();
           evt.preventDefault();
           return false;
        });
        this.select_time_range_control.addEventListener("change", (evt) => {
           this.set_time_range();
        });
        this.next_time_range_control.addEventListener("click", (evt) => {
            this.next_time_range();
        });
        this.projection_control = document.getElementById("projection");
        this.projection_control.addEventListener("change", (evt) => {
            this.set_projection(this.projection_control.value);
        });
        this.boxes = {}; // populated by load
        this.feature_box_mapping = {};
        this.data_extent = null; // lat/lon box around all the boxes, populated by load
        this.projections = {}; // projection code => definition, populated by load
        this.time_range = null; // set from the box layers in index.json by load

        this.load().then(() => {});
    }

    async load() {
        let [projections, index] = await Promise.all([
            L.Reproject.loadDefinitions(PROJECTIONS_DIR),
            fetch("data/index.json").then(r => r.json())
        ]);
        let boxes = index.boxes || {};
        // menu labels for the layers, e.g. {"visible": "TrueColour"}, also giving their menu order
        this.layer_labels = index.layer_labels || {};
        // menu labels for the time ranges, e.g. {"2014-04": "April 2014"}
        this.time_range_labels = index.time_range_labels || {};
        projections.forEach(def => {
            this.projections[def.code] = def;
        });

        // each box is given as {crs, min_x, min_y, max_x, max_y} in its own coordinate reference
        // system; work out its outline and corners in lat/lon once, here
        this.boxes = {};
        this.data_outline = []; // outline points of all the boxes, for fitting the map to the data
        let extent = {min_lat: 90, max_lat: -90, min_lon: 180, max_lon: -180};
        for(let box_id in boxes) {
            let box = boxes[box_id];
            let to_latlng = this.get_latlng_converter(box.crs);
            if (!to_latlng) {
                console.warn(`box ${box_id}: unknown crs "${box.crs}", box not shown`);
                continue;
            }
            box.corners = [
                to_latlng(box.min_x, box.max_y), // top left
                to_latlng(box.max_x, box.max_y), // top right
                to_latlng(box.max_x, box.min_y), // bottom right
                to_latlng(box.min_x, box.min_y)  // bottom left
            ];
            box.outline = this.box_outline(box, to_latlng);
            // box.features maps each feature (lake) id to {x, y, outline}: its position in the box's crs
            // and the path of its outline geojson file, relative to this page
            box.features = box.features || {};
            box.feature_latlngs = {};
            for (let feature_id in box.features) {
                let position = box.features[feature_id];
                box.feature_latlngs[feature_id] = to_latlng(position.x, position.y);
                this.feature_box_mapping[feature_id] = box_id;
            }
            this.boxes[box_id] = box;
            box.outline.forEach(ll => {
                this.data_outline.push(ll);
                extent.min_lat = Math.min(extent.min_lat, ll.lat);
                extent.max_lat = Math.max(extent.max_lat, ll.lat);
                extent.min_lon = Math.min(extent.min_lon, ll.lng);
                extent.max_lon = Math.max(extent.max_lon, ll.lng);
            });
        }
        this.data_extent = extent;
        this.populate_projections(projections);
        this.populate_plot_menus();

        let projection = this.options.projection || "EPSG:4326";
        try {
            projection = localStorage.getItem(PROJECTION_STORAGE_KEY) || projection;
        } catch (e) { /* storage unavailable */ }
        if (!(projection in this.projections) || !this.projection_covers_data(this.projections[projection])) {
            projection = "EPSG:4326";
        }
        this.projection_control.value = projection;
        this.create_map(projection, null);

        // the imagery is only shown when zoomed in, so say so when the page opens
        if (this.base_layer !== null && this.metres_per_pixel() >= PLOT_MAX_METRES_PER_PIXEL) {
            this.show_zoom_message("Zoom in to view imagery");
        }
    }

    // a message over the map, removed when clicked or when the imagery comes into view
    show_zoom_message(text) {
        let message = L.DomUtil.create("div", "zoom_message", document.getElementById(this.map_id));
        message.textContent = text;
        message.title = "Click to close";
        L.DomEvent.disableClickPropagation(message);
        L.DomEvent.disableScrollPropagation(message);
        message.addEventListener("click", () => this.hide_zoom_message());
        this.zoom_message = message;
    }

    hide_zoom_message() {
        if (this.zoom_message) {
            this.zoom_message.remove();
            this.zoom_message = null;
        }
    }

    // function (x, y) => L.LatLng for coordinates in the given crs (e.g. "EPSG:4326"), using the
    // projection definitions, or null if the crs is not known
    get_latlng_converter(crs) {
        if (!this.latlng_converters) {
            this.latlng_converters = {};
        }
        if (!(crs in this.latlng_converters)) {
            let def = this.projections[crs];
            let converter = null;
            try {
                let projection = proj4(def ? def.proj4 : crs, "WGS84");
                converter = (x, y) => {
                    let [lon, lat] = projection.forward([x, y]);
                    return L.latLng(lat, lon);
                };
            } catch (e) { /* proj4 does not know this crs */ }
            this.latlng_converters[crs] = converter;
        }
        return this.latlng_converters[crs];
    }

    // does a projection's area of use contain all the boxes?
    projection_covers_data(def) {
        let [west, south, east, north] = def.areaOfUse;
        let extent = this.data_extent;
        if (extent.min_lat < south || extent.max_lat > north) {
            return false;
        }
        // compare longitudes as degrees east of the area's western edge, so that areas crossing
        // the antimeridian or written beyond +/-180 (e.g. -30 to 330) are handled
        const east_of_west = (lon) => ((lon - west) % 360 + 360) % 360;
        let width = east - west;
        if (width >= 360) {
            return true;
        }
        if (width < 0) {
            width += 360;
        }
        let min_lon = east_of_west(extent.min_lon), max_lon = east_of_west(extent.max_lon);
        return min_lon <= max_lon && max_lon <= width;
    }

    // fill the plot layer and time range menus with every layer and time range in the boxes' layers
    populate_plot_menus() {
        let layers = new Set(), time_ranges = new Set();
        for (let box_id in this.boxes) {
            let box_layers = this.boxes[box_id].layers || {};
            for (let time_range in box_layers) {
                time_ranges.add(time_range);
                Object.keys(box_layers[time_range]).forEach(layer => layers.add(layer));
            }
        }
        // layers named in layer_labels come first, in that order, then any others alphabetically
        let layer_labels = this.layer_labels;
        let labelled_layers = Object.keys(layer_labels).filter(layer => layers.has(layer));
        layers = labelled_layers.concat([...layers].filter(layer => !(layer in layer_labels)).sort());
        time_ranges = [...time_ranges].sort();

        const layer_label = (layer) => layer_labels[layer]
            || (layer.charAt(0).toUpperCase() + layer.slice(1)).replaceAll("_", " ");
        const time_range_label = (time_range) => this.time_range_labels[time_range] || time_range.replaceAll("_", "-");
        const fill = (control, values, label) => {
            control.innerHTML = "";
            values.forEach(value => {
                let option = document.createElement("option");
                option.value = value;
                option.textContent = label(value);
                control.appendChild(option);
            });
        };
        fill(this.base_layer_control, layers, layer_label);
        fill(this.select_time_range_control, time_ranges, time_range_label);

        this.base_layer = layers.includes(this.options.layer) ? this.options.layer : (layers[0] || null);
        this.time_range = time_ranges.includes(this.options.time_range)
            ? this.options.time_range : (time_ranges[time_ranges.length - 1] || null);
        this.base_layer_control.value = this.base_layer;
        this.select_time_range_control.value = this.time_range;

        // with no plots there is nothing to choose
        let no_plots = (layers.length === 0);
        this.base_layer_control.disabled = no_plots;
        this.select_time_range_control.disabled = no_plots;
        this.next_time_range_control.disabled = no_plots;
    }

    // fill the projection menu, grouped as in the definitions; projections that don't cover the data are disabled
    populate_projections(projections) {
        this.projection_control.innerHTML = "";
        let groups = {};
        projections.forEach(def => {
            this.projections[def.code] = def;
            let group_name = def.group || "Other";
            if (!(group_name in groups)) {
                groups[group_name] = document.createElement("optgroup");
                groups[group_name].label = group_name;
                this.projection_control.appendChild(groups[group_name]);
            }
            let option = document.createElement("option");
            option.value = def.code;
            option.textContent = def.name + " (" + def.code + ")";
            if (!this.projection_covers_data(def)) {
                option.disabled = true;
                option.title = "This projection does not cover all of the data";
            }
            groups[group_name].appendChild(option);
        });
    }

    // switch projection, keeping the same centre and scale
    set_projection(code) {
        try {
            localStorage.setItem(PROJECTION_STORAGE_KEY, code);
        } catch (e) { /* storage unavailable */ }
        let view = null;
        if (this.map) {
            let centre = this.map.getCenter();
            if (!centre.outside) {
                view = {centre: L.latLng(centre.lat, centre.lng), metres_per_pixel: this.metres_per_pixel()};
            }
        }
        this.create_map(code, view);
    }

    // (re)build the Leaflet map in the given projection; Leaflet cannot change a map's projection in place
    // view: {centre, metres_per_pixel} to show, or null to show all of the data
    create_map(code, view) {
        if (this.map) {
            this.map.off();
            this.map.remove();
        }
        this.box_layers = {};
        this.plot_layers = {};
        this.feature_layers = {};
        this.marker_layers = {};

        let def = this.projections[code];
        this.crs = L.Reproject.crsFromDefinition(def);
        // map units per metre (degrees for a latitude/longitude projection)
        this.units_per_metre = /\+proj=longlat\b/.test(def.proj4) ? 1 / 111320 : 1;

        this.map = L.map(this.map_id, {
            zoomSnap: 0.25,
            zoomDelta: 0.25,
            crs: this.crs,
            maxZoom: this.crs.options.resolutions.length - 1
        });

        // OpenStreetMap tiles, reprojected in the browser to the map's projection
        this.base_map_layer = L.tileLayer.reprojected("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
        }).addTo(this.map);

        // boxes go in their own pane, above the plot images, so the plot images do not hide their edges
        this.map.createPane("boxes").style.zIndex = 450;
        for(let box_id in this.boxes) {
            let box = this.boxes[box_id];
            this.box_layers[box_id] = L.polygon(box.outline,
                {color: box.box_colour || "#ff7800", weight: 2, fill:false, pane: "boxes", interactive: false });
            if (this.boxes_visible) {
                this.box_layers[box_id].addTo(this.map);
            }
        }

        this.map.on('moveend', async (e) => {
            await this.view_changed();
        });

        // clicking inside a box that has a url opens the url in a new tab
        this.map.on('click', (e) => {
            let box = this.box_with_url_at(e.containerPoint);
            if (box) {
                window.open(box.url, "_blank", "noopener");
            }
        });
        this.map.on('mousemove', (e) => {
            this.map.getContainer().classList.toggle("box_link", this.box_with_url_at(e.containerPoint) !== null);
        });

        if (view) {
            this.map.setView(view.centre, this.zoom_for_metres_per_pixel(view.metres_per_pixel));
        } else {
            this.reset_search();
        }
    }

    search_for(search_text) {
        if (search_text in this.feature_box_mapping) {
            let box_id = this.feature_box_mapping[search_text];
            let box = this.boxes[box_id];
            this.fit_points(box.outline);
        }
    }

    reset_search() {
        this.fit_points(this.data_outline);
    }

    set_boxes_visibility() {
        this.boxes_visible = this.show_boxes_control.checked;
        for(let box_id in this.box_layers) {
            if (this.boxes_visible) {
                this.box_layers[box_id].addTo(this.map);
            } else {
                this.box_layers[box_id].remove();
            }
        }
    }

    clear_plot_layers() {
        for(let box_id in this.plot_layers) {
            this.map.removeLayer(this.plot_layers[box_id]);
        }
        this.plot_layers = {};
    }

    clear_feature_layers() {
        for(let feature_id in this.feature_layers) {
            this.map.removeLayer(this.feature_layers[feature_id]);
        }
        this.feature_layers = {};
    }

    clear_marker_layers() {
        for(let feature_id in this.marker_layers) {
            this.map.removeLayer(this.marker_layers[feature_id]);
        }
        this.marker_layers = {};
    }

    // lat/lon points around a box's edges, in order, given a function converting the box's (x, y)
    // coordinates to lat/lon; edges can be curved after projection, so each is sampled at several points
    box_outline(box, to_latlng) {
        let points = [];
        const n = 8;
        const x = (f) => box.min_x + f * (box.max_x - box.min_x);
        const y = (f) => box.min_y + f * (box.max_y - box.min_y);
        for (let i = 0; i < n; i++) points.push(to_latlng(x(i / n), box.min_y));     // bottom, left to right
        for (let i = 0; i < n; i++) points.push(to_latlng(box.max_x, y(i / n)));     // right, bottom to top
        for (let i = n; i > 0; i--) points.push(to_latlng(x(i / n), box.max_y));     // top, right to left
        for (let i = n; i > 0; i--) points.push(to_latlng(box.min_x, y(i / n)));     // left, top to bottom
        return points;
    }

    // centre the map on a set of lat/lon points, zoomed in as far as possible with all of them in view
    fit_points(points) {
        let projected = L.bounds(points.map(ll => this.crs.project(ll)));
        let size = this.map.getSize();
        let units_per_pixel = 1.05 * Math.max(
            (projected.max.x - projected.min.x) / size.x,
            (projected.max.y - projected.min.y) / size.y);
        this.map.setView(this.crs.unproject(projected.getCenter()),
            this.zoom_for_metres_per_pixel(units_per_pixel / this.units_per_metre));
    }

    // zoom level (a multiple of the zoom snap) at which a screen pixel is at most this many metres
    zoom_for_metres_per_pixel(metres_per_pixel) {
        let zoom = this.crs.zoom(1 / (metres_per_pixel * this.units_per_metre));
        return Math.max(0, Math.min(this.map.getMaxZoom(), Math.floor(zoom * 4) / 4));
    }

    metres_per_pixel() {
        return 1 / (this.crs.scale(this.map.getZoom()) * this.units_per_metre);
    }

    // the plot for a box at the current time range and layer, from the paths in the box's "layers"
    // attribute (relative to this page); an empty layer if the box has no plot for them
    make_plot_layer(box_id) {
        let box = this.boxes[box_id];
        let layer = L.layerGroup().addTo(this.map);
        let url = ((box.layers || {})[this.time_range] || {})[this.base_layer];
        if (url) {
            layer.addLayer(L.imageOverlay.warped(url, box.corners));
        }
        return layer;
    }

    async view_changed() {
        if (this.metres_per_pixel() < PLOT_MAX_METRES_PER_PIXEL) {
            this.hide_zoom_message();
            for (let box_id in this.boxes) {
                let box = this.boxes[box_id];
                if (box.layers) {
                    if (this.box_intersects_map(box)) {
                        if (!(box_id in this.plot_layers)) {
                            this.plot_layers[box_id] = this.make_plot_layer(box_id);
                            await this.load_features(box);
                        }
                    } else {
                        if (box_id in this.plot_layers) {
                            this.map.removeLayer(this.plot_layers[box_id]);
                            delete this.plot_layers[box_id];
                            await this.unload_features(box);
                        }
                    }
                }
            }
        } else {
            this.clear_plot_layers();
            this.clear_feature_layers();
            this.clear_marker_layers();
        }
    }

    // the first box with a url that contains the given point (in map container pixels), or null
    box_with_url_at(point) {
        if (!this.url_boxes) {
            this.url_boxes = Object.values(this.boxes).filter(box => box.url);
        }
        return this.url_boxes.find(box => this.box_contains_point(box, point)) || null;
    }

    box_contains_point(box, point) {
        // test in screen pixels, as the box outline may be curved on the map's projection
        let pixels = box.outline.map(ll => this.map.latLngToContainerPoint(ll));
        let inside = false;
        for(let i = 0, j = pixels.length - 1; i < pixels.length; j = i++) {
            let a = pixels[i], b = pixels[j];
            if ((a.y > point.y) !== (b.y > point.y) &&
                point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x) {
                inside = !inside;
            }
        }
        return inside;
    }

    box_intersects_map(box) {
        // compare in screen pixels, as lat/lon boxes are not aligned with the map on a polar projection
        let box_pixels = L.bounds(box.outline.map(ll => this.map.project(ll)));
        return this.map.getPixelBounds().intersects(box_pixels);
    }

    set_base_layer() {
        this.base_layer = this.base_layer_control.value;
        this.refresh_base_layer();
    }

    set_time_range() {
        this.time_range = this.select_time_range_control.value;
        this.refresh_base_layer();
        this.set_outlines_visibility();
    }

    refresh_base_layer() {
        for (let box_id in this.plot_layers) {
            this.map.removeLayer(this.plot_layers[box_id]);
            this.plot_layers[box_id] = this.make_plot_layer(box_id);
        }
    }

    // move to the next time range in the menu, going back to the first after the last
    next_time_range() {
        let options = this.select_time_range_control.options;
        if (options.length > 0) {
            this.select_time_range_control.selectedIndex = (this.select_time_range_control.selectedIndex + 1) % options.length;
            this.set_time_range();
        }
    }

    set_label_visibility() {
        this.labels_visible = this.show_labels_control.checked;
        for(let box_id in this.plot_layers) {
            let box = this.boxes[box_id];
            this.unload_features(box);
            this.load_features(box);
        }
    }

    set_outlines_visibility() {
        this.outlines_visible = this.show_outlines_control.checked;
        for(let box_id in this.plot_layers) {
            let box = this.boxes[box_id];
            this.unload_features(box);
            this.load_features(box);
        }
    }

    async load_features(box) {
        if (this.outlines_visible) {
            for (let feature_id in box.features) {
                let outline_url = box.features[feature_id].outline;
                if (!outline_url || feature_id in this.feature_layers) {
                    continue; // no outline file for this feature, or already loaded
                } else {
                    let map = this.map;
                    let r = await fetch(outline_url);
                    let data = await r.json();
                    if (map !== this.map) {
                        return; // the map was rebuilt in another projection meanwhile
                    }
                    if (feature_id in this.feature_layers) {
                        continue; // this outline was loaded meanwhile
                    }
                    let colour = box.features[feature_id].colour || "#0000FF";
                    if (box.feature_colours && box.feature_colours[this.time_range]) {
                        colour = box.feature_colours[this.time_range][feature_id] || colour;
                    }
                    this.feature_layers[feature_id] = L.geoJSON(data, {
                        style: function (feature) {
                            return { color: colour, fillOpacity:0 };
                        }
                    }).addTo(this.map);
                }
            }
        }
        if (this.labels_visible) {
            for (let feature_id in box.feature_latlngs) {
                if (feature_id in this.marker_layers) {

                } else {
                    this.marker_layers[feature_id] = L.circleMarker(box.feature_latlngs[feature_id], {radius: 1}).addTo(this.map)
                        .bindTooltip(feature_id, {
                            permanent: true,
                            className: "marker_label",
                            offset: [0, 0]
                        }).openPopup();
                }
            }
        }
    }

    async unload_features(box) {
        for (let feature_id in box.features) {
            if (feature_id in this.feature_layers) {
                this.map.removeLayer(this.feature_layers[feature_id]);
                delete this.feature_layers[feature_id];
            }
            if (feature_id in this.marker_layers) {
                this.map.removeLayer(this.marker_layers[feature_id]);
                delete this.marker_layers[feature_id];
            }
        }
    }
}