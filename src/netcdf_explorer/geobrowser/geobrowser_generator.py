# MIT License
#
# Copyright (c) 2026 University of Reading
#
# Permission is hereby granted, free of charge, to any person obtaining a copy
# of this software and associated documentation files (the "Software"), to deal
# in the Software without restriction, including without limitation the rights
# to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
# copies of the Software, and to permit persons to whom the Software is
# furnished to do so, subject to the following conditions:
#
# The above copyright notice and this permission notice shall be included in all
# copies or substantial portions of the Software.
#
# THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
# IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
# FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
# AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
# LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
# OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
# SOFTWARE.

"""Build a geobrowser page: a map linking together the pages that generate_html wrote for several areas.

Each generate_html output folder becomes a box on the map, showing its composite images for one period (monthly or
annual) and one or more layers, and the outlines of the geojson layers drawn over them. Clicking a box opens its
generate_html page.
"""

import datetime
import html
import json
import logging
import os
import shutil
import warnings

import pyproj

from netcdf_explorer.api.config_error import ConfigError

STATIC_FOLDER = os.path.join(os.path.dirname(__file__), "static")
PROJECTIONS_FOLDER = os.path.join(STATIC_FOLDER, "lib", "leaflet_reproject", "projections")
PERIODS = ("monthly", "annual")


def period_label(period_key):
    """Return the label for a composite period: "March 2013" for 2013-03, or the year for an annual period."""
    if len(period_key) == 7:
        return datetime.datetime.strptime(period_key, "%Y-%m").strftime("%B %Y")
    return period_key


def url_path(path):
    """Return a relative file path as a URL path."""
    return path.replace(os.sep, "/")


def iter_positions(geometry):
    """Yield every position (longitude, latitude, ...) in a GeoJSON geometry."""
    if not geometry:
        return
    if geometry.get("type") == "GeometryCollection":
        for member in geometry.get("geometries", []):
            yield from iter_positions(member)
        return

    def walk(coordinates):
        if coordinates and isinstance(coordinates[0], (int, float)):
            yield coordinates
        else:
            for item in coordinates or []:
                yield from walk(item)

    yield from walk(geometry.get("coordinates"))


def geojson_extent(path, transformer):
    """Return (x_min, y_min, x_max, y_max), the box around the features in a GeoJSON file after projecting them
    with transformer from longitude and latitude, or None if it has no positions."""
    with open(path) as f:
        data = json.load(f)
    if data.get("type") == "FeatureCollection":
        geometries = [feature.get("geometry") for feature in data.get("features", [])]
    elif data.get("type") == "Feature":
        geometries = [data.get("geometry")]
    else:
        geometries = [data]
    positions = [position for geometry in geometries for position in iter_positions(geometry)]
    if not positions:
        return None
    (xs, ys) = transformer.transform([position[0] for position in positions],
                                     [position[1] for position in positions])
    return (min(xs), min(ys), max(xs), max(ys))


class GeoBrowserGenerator:

    def __init__(self, input_folders, output_folder, period, layers, title="Geobrowser", projection=None):
        """Check the inputs, raising ConfigError if they cannot be used.

        Arguments:
            input_folders: the output folders of generate_html, each holding a composites.json file
            output_folder: the folder to write the geobrowser page to
            period: the composite period to show, monthly or annual
            layers: the names of the composite layers to show, the first shown initially
            title: the page title
            projection: the code of the map projection shown initially, for example EPSG:3413
        """
        self.logger = logging.getLogger("generate_geobrowser_html")
        self.output_folder = output_folder
        self.title = title
        self.period = period
        self.layers = list(dict.fromkeys(layers))
        self.projection = projection

        if period not in PERIODS:
            raise ConfigError(f"unknown period '{period}', should be one of: {', '.join(PERIODS)}")
        if not self.layers:
            raise ConfigError("at least one layer should be given")

        self.projection_codes = self.read_projection_codes()
        if projection is not None and projection not in self.projection_codes:
            raise ConfigError(f"unknown projection '{projection}', should be one of: "
                              f"{', '.join(sorted(self.projection_codes))}")

        # (box id, folder, composites read from its composites.json)
        self.inputs = []
        box_ids = set()
        for folder in input_folders:
            composites_path = os.path.join(folder, "composites.json")
            if not os.path.isfile(composites_path):
                raise ConfigError(f"{folder} has no composites.json. Run generate_html with a composite_view "
                                  f"section to write it there.")
            with open(composites_path) as f:
                composites = json.load(f)
            box_id = os.path.basename(os.path.normpath(folder))
            suffix = 2
            while box_id in box_ids:
                box_id = os.path.basename(os.path.normpath(folder)) + f"_{suffix}"
                suffix += 1
            box_ids.add(box_id)
            self.inputs.append((box_id, folder, composites))

        if not any(period in composites["periods"] for (_, _, composites) in self.inputs):
            raise ConfigError(f"none of the input folders has {period} composites")
        for layer_name in self.layers:
            if not any(layer_name in composites["layers"] for (_, _, composites) in self.inputs):
                raise ConfigError(f"none of the input folders has a composite layer '{layer_name}'")

    @staticmethod
    def read_projection_codes():
        """Return the codes of the projections the page knows, for example EPSG:3413."""
        with open(os.path.join(PROJECTIONS_FOLDER, "index.json")) as f:
            filenames = json.load(f)
        codes = set()
        for filename in filenames:
            with open(os.path.join(PROJECTIONS_FOLDER, filename)) as f:
                codes.add(json.load(f)["code"])
        return codes

    def get_box_crs(self, folder, crs):
        """Return the crs of a box as the page needs it: the code of a projection it knows, or a proj4 string."""
        if crs is None:
            # without a crs, generate_html's x and y coordinates are longitude and latitude
            return "EPSG:4326"
        try:
            parsed = pyproj.CRS.from_user_input(crs)
        except pyproj.exceptions.CRSError as ex:
            raise ConfigError(f"{folder} has an unknown crs '{crs}': {ex}") from ex
        authority = parsed.to_authority()
        if authority and ":".join(authority) in self.projection_codes:
            return ":".join(authority)
        with warnings.catch_warnings():
            # proj4 strings can describe fewer projections than other formats, which pyproj warns about, but the
            # page's projection library (proj4js) only reads proj4 strings
            warnings.simplefilter("ignore", category=UserWarning)
            return parsed.to_proj4().replace(" +type=crs", "")

    def run(self):
        """Write the page, its libraries, and the images and outlines it shows, to the output folder."""
        os.makedirs(self.output_folder, exist_ok=True)
        shutil.copytree(STATIC_FOLDER, self.output_folder, dirs_exist_ok=True)
        for folder in ["data", "plots"]:
            os.makedirs(os.path.join(self.output_folder, folder), exist_ok=True)

        index = {"layer_labels": {}, "time_range_labels": {}, "boxes": {}}
        for (box_id, folder, composites) in self.inputs:
            index["boxes"][box_id] = self.build_box(box_id, folder, composites, index)

        with open(os.path.join(self.output_folder, "data", "index.json"), "w") as f:
            json.dump(index, f, indent=4)

        options = {"layer": self.layers[0]}
        if self.projection:
            options["projection"] = self.projection
        with open(os.path.join(self.output_folder, "index.js"), "w") as f:
            f.write('window.addEventListener("load", (evt) => {\n'
                    f'    let browser = new GeoBrowser("map", {json.dumps(options)});\n'
                    '});\n')

        index_html_path = os.path.join(self.output_folder, "index.html")
        with open(index_html_path) as f:
            page = f.read()
        with open(index_html_path, "w") as f:
            f.write(page.replace("<title>Geobrowser</title>", f"<title>{html.escape(self.title)}</title>"))
        self.logger.info(f"writing {index_html_path}")

    def build_box(self, box_id, folder, composites, index):
        """Copy a box's images and outlines to the output folder, returning its entry in index.json, and adding
        its layer and time range labels to index."""
        crs = self.get_box_crs(folder, composites.get("crs"))
        (x_min, y_min, x_max, y_max) = composites["bounds"]
        box = {
            "crs": crs,
            "min_x": x_min, "min_y": y_min, "max_x": x_max, "max_y": y_max,
            "url": url_path(os.path.relpath(os.path.join(folder, "index.html"), self.output_folder)),
            "features": {},
            "layers": {}
        }

        if self.period not in composites["periods"]:
            self.logger.warning(f"{folder} has no {self.period} composites, so its box shows no images")
        outline_layers = []
        for layer_name in self.layers:
            layer = composites["layers"].get(layer_name)
            if layer is None:
                self.logger.warning(f"{folder} has no composite layer '{layer_name}'")
                continue
            if layer_name not in index["layer_labels"]:
                label = layer["label"]
                if layer.get("description"):
                    label += f" ({layer['description']})"
                index["layer_labels"][layer_name] = label
            for (period_key, src) in layer["images"].get(self.period, {}).items():
                image_src = os.path.join("plots", box_id, period_key, layer_name + ".png")
                os.makedirs(os.path.dirname(os.path.join(self.output_folder, image_src)), exist_ok=True)
                shutil.copyfile(os.path.join(folder, src), os.path.join(self.output_folder, image_src))
                box["layers"].setdefault(period_key, {})[layer_name] = url_path(image_src)
                index["time_range_labels"][period_key] = period_label(period_key)
            outline_layers += [name for name in layer.get("outlines", []) if name not in outline_layers]

        # the outlines of the geojson layers drawn over any of the layers shown, as features named after their files.
        # Features outside the box are left out
        transformer = pyproj.Transformer.from_crs("EPSG:4326", crs, always_xy=True)
        for outline_layer in outline_layers:
            outlines = composites["outlines"][outline_layer]
            for (feature_id, src) in outlines["features"].items():
                source_path = os.path.join(folder, src)
                extent = geojson_extent(source_path, transformer)
                if extent is None:
                    self.logger.warning(f"{source_path} has no features, so is left out")
                    continue
                (feature_x_min, feature_y_min, feature_x_max, feature_y_max) = extent
                if feature_x_max < x_min or feature_x_min > x_max or feature_y_max < y_min or feature_y_min > y_max:
                    continue
                outline_src = os.path.join("data", "feature_outlines", box_id, feature_id + ".geojson")
                os.makedirs(os.path.dirname(os.path.join(self.output_folder, outline_src)), exist_ok=True)
                shutil.copyfile(source_path, os.path.join(self.output_folder, outline_src))
                feature = {"x": (feature_x_min + feature_x_max) / 2, "y": (feature_y_min + feature_y_max) / 2,
                           "outline": url_path(outline_src)}
                if outlines.get("colour"):
                    feature["colour"] = outlines["colour"]
                box["features"][feature_id] = feature
        return box
