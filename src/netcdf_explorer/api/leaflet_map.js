

class LeafletMap {

    constructor(element_id, data_height, data_width, mouseover_callback, zoom_event_callback) {

        this.mouseover_callback = mouseover_callback;
        this.zoom_event_callback = zoom_event_callback;
        this.opacities = {};
        // layer_name => [[slope, intercept] for red, green and blue], which adjust the layer's image as
        // value * slope + intercept, with values from 0 to 1
        this.rgb_adjustments = {};
        // layer_name => the id of the SVG filter applying its rgb adjustment
        this.rgb_filter_ids = {};

        this.min_lat = -1;
        this.max_lat = 1;
        this.min_lon = -(data_width/data_height);
        this.max_lon = (data_width/data_height);

        // Initialize the map.
        const mapOptions = {
            minZoom: 9,
            maxZoom: 20,
            zoomSnap: 0.5,
            zoomDelta: 0.5,
            wheelPxPerZoomLevel: 500,
            center: [1,-1*this.max_lon],
            zoom: 9,
            bounds: [
                [this.min_lat,this.min_lon],
                [this.max_lat,this.max_lon]
            ]
        };

        this.map = L.map(element_id, mapOptions);

        this.map.on('mousemove', async (e) => {
            let lat = e.latlng.lat;
            let lon = e.latlng.lng;

            if (lat >= this.min_lat && lat <= this.max_lat && lon >= this.min_lon && lon <= this.max_lon) {
                await this.mouseover_callback((lat+this.max_lat)/(this.max_lat-this.min_lat),(lon+this.max_lon)/(this.max_lon-this.min_lon));
            } else {
                await this.mouseover_callback(null, null);
            }
        });

        this.map.on('mouseout', async (e) => {
            await this.mouseover_callback(null, null);
        });

        this.map.on('zoom', async (e) => {
            this.zoom_event_callback(this.map.getZoom()-8);
        });

        this.layers = {};
    }

    clear_layers() {
        for(let layer_name in this.layers) {
            this.map.removeLayer(this.layers[layer_name]);
        }
        this.layers = {};
    }

    add_image_layer(layer_name, url) {
        console.log("Add image layer: "+layer_name+" => " + url);
        if (!(layer_name in this.opacities)) {
            this.opacities[layer_name] = 1.0;
        }
        if (layer_name in this.layers) {
            this.layers[layer_name].setUrl(url);
        } else {
            var corner1 = L.latLng(this.min_lat, this.min_lon);
            var corner2 = L.latLng(this.max_lat, this.max_lon);
            let bounds = L.latLngBounds(corner1, corner2);
            this.layers[layer_name] = L.imageOverlay(url, bounds, {opacity: this.opacities[layer_name]}).addTo(this.map);
            this.apply_rgb_levels(layer_name);
        }
    }

    set_layer_rgb_adjustment(layer_name, adjustments) {
        // adjust the red, green and blue of a layer's image as it is shown, from [[slope, intercept], ...]
        this.rgb_adjustments[layer_name] = adjustments;
        // layer names can hold characters (such as spaces or brackets) that would break the filter's CSS url(),
        // so each filter gets an id made from a counter instead
        if (!(layer_name in this.rgb_filter_ids)) {
            this.rgb_filter_ids[layer_name] = "rgb_levels_filter_" + Object.keys(this.rgb_filter_ids).length;
        }
        let filter_id = this.rgb_filter_ids[layer_name];
        let filter = document.getElementById(filter_id);
        if (!filter) {
            const svg_ns = "http://www.w3.org/2000/svg";
            let svg = document.createElementNS(svg_ns, "svg");
            svg.setAttribute("width", "0");
            svg.setAttribute("height", "0");
            svg.style.position = "absolute";
            filter = document.createElementNS(svg_ns, "filter");
            filter.setAttribute("id", filter_id);
            // work on the image's own pixel values, not the browser's linear version of them
            filter.setAttribute("color-interpolation-filters", "sRGB");
            let transfer = document.createElementNS(svg_ns, "feComponentTransfer");
            ["feFuncR", "feFuncG", "feFuncB"].forEach((func_name) => {
                let func = document.createElementNS(svg_ns, func_name);
                func.setAttribute("type", "linear");
                transfer.appendChild(func);
            });
            filter.appendChild(transfer);
            svg.appendChild(filter);
            document.body.appendChild(svg);
        }
        let funcs = filter.querySelectorAll("feFuncR, feFuncG, feFuncB");
        for (let i = 0; i < 3; i++) {
            funcs[i].setAttribute("slope", String(adjustments[i][0]));
            funcs[i].setAttribute("intercept", String(adjustments[i][1]));
        }
        this.apply_rgb_levels(layer_name);
    }

    apply_rgb_levels(layer_name) {
        if (layer_name in this.layers && layer_name in this.rgb_adjustments) {
            let element = this.layers[layer_name].getElement();
            if (element) {
                element.style.filter = "url(#" + this.rgb_filter_ids[layer_name] + ")";
            }
        }
    }

    set_layer_opacity(layer_name, opacity) {
        console.log("Set layer opacity: "+layer_name+" => " + opacity);
        this.opacities[layer_name] = opacity;
        if (layer_name in this.layers) {
            this.layers[layer_name].setOpacity(opacity);
        }
    }
}