# MIT License
#
# Copyright (c) 2023-2024 University of Reading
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

import glob
import json
import math
import numbers
import os
import shutil
import warnings
import requests

from PIL import Image
from matplotlib import cm
import numpy as np
import pyproj
import xarray as xr

from .data_encoder import DataEncoder

from .colours import colours_to_rgb, ColoursToRGB
from .config_error import ConfigError, require

# the periods and aggregation functions a composite can use
COMPOSITE_PERIODS = ("monthly", "annual")
COMPOSITE_FUNCTIONS = {"min": np.nanmin, "max": np.nanmax, "mean": np.nanmean}


def get_period_key(period, timestamp):
    """Return the period a case's timestamp (YYYY-MM-DDTHH:MM:SS) falls in: YYYY-MM for monthly, YYYY for annual."""
    return timestamp[:7] if period == "monthly" else timestamp[:4]


class CompositeColumn:
    """A column of the composite view, with an image for each period (each month of each year, or each year).

    For a single or rgb layer, the period's cases are combined into one image, using an aggregation function
    applied to each pixel, optionally using only the pixels where a filter variable is true. A wms layer has no
    function, and shows the map of the period's first case.
    """

    def __init__(self, layer, function=None, filter_variable=None):
        self.layer = layer
        self.function = function
        self.filter_variable = filter_variable

    def check(self, ds):
        """Return an error message if the filter variable is not in ds or has other dimensions."""
        if self.filter_variable:
            return self.layer.check_band(ds, self.filter_variable)
        return None

    def build(self, datasets, path):
        """Write the composite image of the cases in datasets."""
        self.layer.build_composite(datasets, path, self.function, self.filter_variable)

    def describe(self):
        """Return a short description, for example "mean, where CLEAR", or None for a layer with no function."""
        if self.function is None:
            return None
        description = self.function
        if self.filter_variable:
            description += f", where {self.filter_variable}"
        return description


def aggregate_cases(arrays, function):
    """Combine a list of 2D arrays, one per case, into one using an aggregation function on each pixel.

    NaN values are skipped, and a pixel that is NaN in every case is NaN in the result.
    """
    stack = np.stack(arrays)
    with warnings.catch_warnings():
        # all-NaN pixels warn, then give NaN, which is what is wanted
        warnings.simplefilter("ignore", category=RuntimeWarning)
        return COMPOSITE_FUNCTIONS[function](stack, axis=0)


def save_image(arr,vmin,vmax,path,cmap_name="coolwarm"):
    if not hasattr(cm,cmap_name):
        raise ValueError("Unknown colour map: " + cmap_name)
    cmap_fn = getattr(cm,cmap_name)
    im = Image.fromarray(np.uint8((255*cmap_fn((arr-vmin)/(vmax-vmin)))))
    im.save(path)

def save_image_falsecolour(data_red, data_green, data_blue, path, min_value=None, max_value=None, low_percentile=None,
                           high_percentile=None, red_gamma=0.5, green_gamma=0.5, blue_gamma=0.5,
                           missing_transparent=False):
    """Save a false colour image. Missing (NaN) values are black, or if missing_transparent is True, pixels
    missing in any channel are transparent."""
    alist = []

    combined = np.concatenate((data_red,data_green,data_blue))
    low_val = 0
    high_val = 1
    if min_value is not None or max_value is not None:
        if min_value is not None:
            low_val = min_value
        if max_value is not None:
            high_val = max_value
    elif low_percentile is not None or high_percentile is not None:
        if low_percentile is None:
            low_percentile = 0
        if high_percentile is None:
            high_percentile = 100
        low_val, high_val = np.nanpercentile(combined, [low_percentile, high_percentile])
    for (arr,gamma) in [(data_red,red_gamma),(data_green,green_gamma),(data_blue,blue_gamma)]:
        v = np.clip(arr, low_val, high_val)
        v = (v - low_val) / (high_val - low_val)
        v = np.where(np.isnan(v), np.nan, np.power(np.where(np.isnan(v),0,v), gamma))
        # convert to pixel values
        v = v * 255
        v = np.where(np.isnan(v),0, v)
        alist.append(v.astype(np.uint8))
    if missing_transparent:
        missing = np.isnan(data_red) | np.isnan(data_green) | np.isnan(data_blue)
        alist.append(np.where(missing, 0, 255).astype(np.uint8))
    arr = np.stack(alist,axis=-1)
    im = Image.fromarray(arr)
    im.save(path)

def save_image_mask(arr, path, r, g, b):
    alist = []
    a = np.zeros(arr.shape)
    alist.append((a + r).astype(np.uint8))
    alist.append((a + g).astype(np.uint8))
    alist.append((a + b).astype(np.uint8))
    alist.append(np.where(arr>0,255,0).astype(np.uint8))
    rgba_arr = np.stack(alist, axis=-1)
    im = Image.fromarray(rgba_arr)
    im.save(path)

def save_image_discrete(arr,path,values):
    lookup = {}
    for (k,v) in values.items():
        (label,colour) = v
        if not isinstance(k,str):
            k = int(k)
        lookup[k] = ColoursToRGB.lookup(colour)+[255]

    def get_rgba(value):
        if isinstance(value,str):
            key = value
        else:
            key = int(value) if not math.isnan(value) else -1
        if key not in lookup:
            # values not in any class are left transparent
            return np.array([0,0,0,0])
        else:
            return np.array(lookup[key])

    im = Image.fromarray(np.uint8((np.vectorize(get_rgba,signature='()->(n)')(arr))),mode="RGBA")
    im.save(path)

class LayerCommon:
    """Settings shared by every layer and layer group: name, label, group and which views it appears in."""

    def __init__(self, converter, layer_name, layer_label):
        self.converter = converter
        self.layer_name = layer_name
        self.layer_label = layer_label
        self.group = None
        self.case_wise = False
        self.grid_view = False
        self.overlay_view = False

    def set_group(self, group):
        self.group = group

    def get_group(self):
        return self.group

    def set_case_wise(self, is_case_wise):
        self.case_wise = is_case_wise

    def get_case_wise(self):
        return self.case_wise

    def set_grid_view(self, grid_view):
        self.grid_view = grid_view

    def get_grid_view(self):
        return self.grid_view

    def set_overlay_view(self, overlay_view):
        self.overlay_view = overlay_view

    def get_overlay_view(self):
        return self.overlay_view

    def save_data(self):
        return False

    def has_image(self):
        """Return True if the layer is drawn from image files, or False if the page draws it some other way."""
        return True

    def get_sublayers(self):
        return None


class LayerGroup(LayerCommon):

    def __init__(self, layer, converter, layer_name, layer_label, sublayers):
        super().__init__(converter, layer_name, layer_label)
        self.layer = layer
        self.sublayers = sublayers

    def has_legend(self):
        return self.sublayers[0].has_legend()

    def build_legend(self, path):
        return self.sublayers[0].build_legend(path)

    def check(self, ds):
        remove_layers = []
        for layer in self.sublayers:
            err = layer.check(ds)
            if err:
                self.converter.logger.warning(f"Unable to add layer {layer.layer_name}: {err}")
                remove_layers.append(layer)

        for layer in remove_layers:
            self.sublayers.remove(layer)

        if len(self.sublayers) == 0:
            return "No valid layers in this group"

    def build(self,ds,path):
        for layer in self.sublayers:
            layer.build(ds,path)

    def get_layers(self):
        return self.sublayers

    def get_sublayers(self):
        return self.sublayers

class LayerBase(LayerCommon):

    def __init__(self, layer, converter, layer_name, layer_label, selectors=None):
        super().__init__(converter, layer_name, layer_label)
        self.selectors = selectors if selectors is not None else {}
        self.flipud = False
        self.fliplr = False
        # a layer may set its own x and y dimensions and coordinates (see LayerFactory.check_layer_dimensions);
        # the case dimension and the time coordinate always come from the top-level configuration
        self.case_dimension = converter.case_dimension
        self.x_dimension = layer.get("dimensions",{}).get("x",converter.x_dimension)
        self.y_dimension = layer.get("dimensions",{}).get("y",converter.y_dimension)
        self.time_coordinate = converter.time_coordinate
        self.x_coordinate = layer.get("coordinates",{}).get("x",converter.x_coordinate)
        self.y_coordinate = layer.get("coordinates",{}).get("y",converter.y_coordinate)

    def get_coords(self, ds, coordinate_name):
        """Return this layer's coordinate variable, taken from the first case if it varies from case to case."""
        coords = ds[coordinate_name]
        if self.case_dimension in coords.dims:
            return coords.isel(**{self.case_dimension: 0}).squeeze()
        return coords

    def check(self, ds):
        for variable in [self.x_coordinate, self.y_coordinate, self.time_coordinate]:
            if variable and variable not in ds:
                return f"No variable {variable}"
        xc = self.get_coords(ds, self.x_coordinate)
        yc = self.get_coords(ds, self.y_coordinate)
        if len(xc.shape) != 1:
            return f"x_coordinate {self.x_coordinate} must be 1-dimensional"
        if len(yc.shape) != 1:
            return f"y_coordinate {self.y_coordinate} must be 1-dimensional"

        if float(xc.data[0]) > float(xc.data[-1]):
            self.fliplr = True
        if float(yc.data[0]) < float(yc.data[-1]):
            self.flipud = True

    def get_composite_data(self, datasets, band_name, function, filter_variable):
        """Return the composite of a variable over the cases in datasets, as a 2D array.

        Pixels where the filter variable (if any) is false (or missing) in a case are left out of that case.
        """
        arrays = []
        for ds in datasets:
            arr = self.get_data(ds[band_name]).astype(float)
            if filter_variable:
                keep = self.get_data(ds[filter_variable], skip_missing_selectors=True)
                if np.issubdtype(keep.dtype, np.floating):
                    keep = np.where(np.isnan(keep), 0, keep)
                arr = np.where(keep != 0, arr, np.nan)
            arrays.append(arr)
        return aggregate_cases(arrays, function)

    def coordinates_vary_by_case(self, ds):
        """Return True if the layer's x or y coordinates, and so its map area, change from case to case."""
        return bool(self.case_dimension) and (self.case_dimension in ds[self.x_coordinate].dims
                                              or self.case_dimension in ds[self.y_coordinate].dims)

    def get_bounds(self, ds):
        """Return ((x_min, y_min), (x_max, y_max)), the map area the layer covers, out to the outer pixel edges."""
        xc = self.get_coords(ds, self.x_coordinate)
        yc = self.get_coords(ds, self.y_coordinate)

        spacing_x = abs(float(xc[0]) - float(xc[1]))
        spacing_y = abs(float(yc[0]) - float(yc[1]))

        x_min = float(xc.min()) - spacing_x/2
        x_max = float(xc.max()) + spacing_x/2
        y_min = float(yc.min()) - spacing_y/2
        y_max = float(yc.max()) + spacing_y/2
        return ((x_min,y_min),(x_max,y_max))

    def check_band(self, ds, band_name):
        """Return an error message if band_name is not in ds, otherwise record whether it varies from case to case."""
        if band_name not in ds:
            return f"No variable {band_name}"
        # apart from the case dimension, selected dimensions and any of length 1 (which get_data removes),
        # the variable can only have the layer's x and y dimensions
        dims = ds[band_name].dims
        other_dims = [dim for dim in dims if dim != self.case_dimension and dim not in self.selectors
                      and ds.sizes[dim] > 1 and dim not in (self.x_dimension, self.y_dimension)]
        if other_dims:
            return (f"Variable {band_name} has dimensions ({', '.join(dims)}) but the layer's x and y dimensions "
                    f"are {self.x_dimension} and {self.y_dimension}")
        if self.case_dimension and self.case_dimension in ds[band_name].dims:
            self.set_case_wise(True)
        return None

    def get_data(self, da, skip_missing_selectors=False):
        """Return a variable's data as a 2D array, the right way up for its image.

        If skip_missing_selectors is True, selectors for dimensions the variable does not have are ignored, for
        a variable that is used alongside the layer's own, such as a composite's filter variable.
        """
        selectors = self.selectors
        if skip_missing_selectors:
            selectors = {dim: index for (dim, index) in selectors.items() if dim in da.dims}
        if selectors:
            da = da.isel(**selectors)
        da = da.squeeze()
        ndims = len(da.dims)

        # data that varies along only x or y is repeated along the other dimension to make an image
        if ndims == 1:
            shape = (self.converter.data_height, self.converter.data_width)
            if da.dims[0] == self.y_dimension:
                da = xr.DataArray(
                    np.broadcast_to(da.data[None].T, shape),
                    dims=(self.y_dimension, self.x_dimension))
            elif da.dims[0] == self.x_dimension:
                da = xr.DataArray(
                    np.broadcast_to(da.data, shape), dims=(self.y_dimension, self.x_dimension))
            ndims = len(da.dims)
        if ndims != 2:
            raise Exception(f"Data for layer {self.layer_name} is not 2D")

        x_index = da.dims.index(self.x_dimension)
        y_index = da.dims.index(self.y_dimension)
        arr = da.data
        if y_index > x_index:
            arr = np.transpose(arr)
        if self.flipud:
            arr = np.flipud(arr)
        if self.fliplr:
            arr = np.fliplr(arr)
        return arr

class LayerRGB(LayerBase):

    def __init__(self, layer, converter, layer_name, layer_label, selectors, red_variable, green_variable,
                 blue_variable, red_gamma=0.5, green_gamma=0.5, blue_gamma=0.5, min_value=None, max_value=None,
                 low_percentile=None, high_percentile=None):
        super().__init__(layer, converter, layer_name, layer_label, selectors)
        self.red_variable = red_variable
        self.green_variable = green_variable
        self.blue_variable = blue_variable
        self.red_gamma = red_gamma
        self.green_gamma = green_gamma
        self.blue_gamma = blue_gamma
        self.min_value = min_value
        self.max_value = max_value
        self.low_percentile = low_percentile
        self.high_percentile = high_percentile

    def has_legend(self):
        return False

    def check(self, ds):
        err = super().check(ds)
        if err:
            return err
        for variable in [self.red_variable, self.green_variable, self.blue_variable]:
            err = self.check_band(ds, variable)
            if err:
                return err
        return None

    def build(self,ds,path):
        red = self.get_data(ds[self.red_variable])
        green = self.get_data(ds[self.green_variable])
        blue = self.get_data(ds[self.blue_variable])
        save_image_falsecolour(red, green, blue, path, red_gamma=self.red_gamma,
                               green_gamma=self.green_gamma, blue_gamma=self.blue_gamma,
                               min_value=self.min_value, max_value=self.max_value,
                               low_percentile=self.low_percentile, high_percentile=self.high_percentile)

    def build_composite(self, datasets, path, function, filter_variable):
        """Write the composite image of the cases in datasets, combining each channel separately."""
        (red, green, blue) = [self.get_composite_data(datasets, variable, function, filter_variable)
                              for variable in (self.red_variable, self.green_variable, self.blue_variable)]
        # pixels with no values in the period are transparent, as they are for a single layer's composite
        save_image_falsecolour(red, green, blue, path, red_gamma=self.red_gamma,
                               green_gamma=self.green_gamma, blue_gamma=self.blue_gamma,
                               min_value=self.min_value, max_value=self.max_value,
                               low_percentile=self.low_percentile, high_percentile=self.high_percentile,
                               missing_transparent=True)


class LayerSingleBand(LayerBase):

    def __init__(self, layer, converter, layer_name, layer_label, selectors, band_name, vmin, vmax, cmap_name, data):
        super().__init__(layer, converter, layer_name, layer_label, selectors)
        self.band_name = band_name
        self.vmin = vmin
        self.vmax = vmax
        self.cmap_name = cmap_name
        self.data = data

    def get_cmap(self):
        return self.cmap_name

    def check(self, ds):
        err = super().check(ds)
        if err:
            return err
        return self.check_band(ds, self.band_name)

    def build(self,ds,path):
        save_image(self.get_data(ds[self.band_name]), self.vmin, self.vmax, path, self.cmap_name)

    def build_composite(self, datasets, path, function, filter_variable):
        """Write the composite image of the cases in datasets. Pixels with no values are transparent."""
        save_image(self.get_composite_data(datasets, self.band_name, function, filter_variable),
                   self.vmin, self.vmax, path, self.cmap_name)

    def has_legend(self):
        return True

    def build_legend(self, path):
        legend_width, legend_height = 200, 20
        a = np.zeros(shape=(legend_height,legend_width))
        for i in range(0,legend_width):
            a[:,i] = self.vmin + (i/legend_width) * (self.vmax-self.vmin)
        save_image(a, self.vmin, self.vmax, path, self.cmap_name)

    def save_data(self):
        return self.data is not None

    def build_data(self,ds,path):
        de = DataEncoder()
        de.encode(self.get_data(ds[self.band_name]), path)
        return self.data

class LayerWMS(LayerBase):

    def __init__(self, layer, converter, layer_name, layer_label, wms_url, scale):
        super().__init__(layer, converter, layer_name, layer_label)
        self.wms_url = wms_url
        self.cache = {}
        self.failed = set()
        self.scale = scale

    def check(self, ds):
        err = super().check(ds)
        if err:
            return err
        self.set_case_wise(self.coordinates_vary_by_case(ds))

    def has_legend(self):
        return False

    def build(self,ds,path):
        if os.path.exists(path):
            os.remove(path)
        image_width, image_height = self.converter.get_image_dimensions(ds)
        image_width *= self.scale
        image_height *= self.scale

        ((x_min, y_min), (x_max, y_max)) = self.get_bounds(ds)

        url = self.wms_url.replace("{WIDTH}",str(image_width)).replace("{HEIGHT}",str(image_height)) \
            .replace("{YMIN}",str(y_min)).replace("{YMAX}",str(y_max)) \
            .replace("{XMIN}",str(x_min)).replace("{XMAX}", str(x_max))

        if url in self.cache:
            shutil.copyfile(self.cache[url],path)
        elif url in self.failed:
            pass
        else:
            r = requests.get(url, stream=True)
            if r.status_code == 200:
                with open(path, 'wb') as f:
                    r.raw.decode_content = True
                    shutil.copyfileobj(r.raw, f)
                self.cache[url] = path
            else:
                self.failed.add(url)

    def build_composite(self, datasets, path, function, filter_variable):
        """Write the map of the first case in datasets: a WMS image is not combined over the cases, but its map
        area is the same for every case in a composite."""
        self.build(datasets[0], path)

class LayerMask(LayerBase):

    def __init__(self, layer, converter, layer_name, layer_label, selectors, band_name, r, g, b):
        super().__init__(layer, converter, layer_name, layer_label, selectors)
        self.band_name = band_name
        self.r = r
        self.g = g
        self.b = b

    def has_legend(self):
        return False

    def check(self, ds):
        err = super().check(ds)
        if err:
            return err
        return self.check_band(ds, self.band_name)

    def build(self,ds,path):
        save_image_mask(self.get_data(ds[self.band_name].astype(int)), path, self.r, self.g, self.b)

class LayerDiscrete(LayerBase):

    def __init__(self, layer, converter, layer_name, layer_label, selectors, band_name, values, data):
        super().__init__(layer, converter, layer_name, layer_label, selectors)
        self.band_name = band_name
        self.values = values
        self.data = data

    def check(self, ds):
        err = super().check(ds)
        if err:
            return err
        for (_label, color) in self.values.values():
            if ColoursToRGB.lookup(color) is None:
                return f"Invalid colour {color}"
        return self.check_band(ds, self.band_name)

    def build(self,ds,path):
        save_image_discrete(self.get_data(ds[self.band_name]), path, self.values)

    def has_legend(self):
        return False

    def save_data(self):
        return self.data is not None

    def build_data(self,ds,path):
        arr = self.get_data(ds[self.band_name])
        labels = [label for (label, _colour) in self.values.values()]
        if arr.dtype.kind in "OSU":
            # the data file holds numbers, so string values are saved as the position of their class in values,
            # and values not in any class are saved as missing
            positions = {str(value): position for (position, value) in enumerate(self.values)}

            def get_position(value):
                if isinstance(value, bytes):
                    value = value.decode()
                return positions.get(str(value), np.nan)

            arr = np.vectorize(get_position, otypes=[np.float32])(arr)
            classes = {str(position): label for (position, label) in enumerate(labels)}
        else:
            classes = {str(value): label for (value, label) in zip(self.values, labels)}
        DataEncoder().encode(arr, path)
        # the page shows each value as its class label, where the value belongs to a class
        options = {"fixed": 0, **self.data}
        options["classes"] = classes
        return options

class LayerStaticImage(LayerBase):

    def __init__(self, layer, converter, layer_name, layer_label, selectors, image_path):
        super().__init__(layer, converter, layer_name, layer_label, selectors)
        self.image_path = image_path

    def has_legend(self):
        return False

    def check(self, ds):
        return None

    def build(self,ds,path):
        shutil.copyfile(self.image_path, path)

# the GeoJSON geometry types, other than GeometryCollection
GEOJSON_GEOMETRY_TYPES = ("Point", "MultiPoint", "LineString", "MultiLineString", "Polygon", "MultiPolygon")


def read_geojson_features(layer_name, path):
    """Read a GeoJSON file, returning its features as a list of GeoJSON Feature objects.

    The file can hold a FeatureCollection, a single Feature or a bare geometry.

    Raises:
        ConfigError: if the file cannot be read or does not hold GeoJSON
    """
    try:
        with open(path) as f:
            content = json.load(f)
    except OSError as ex:
        raise ConfigError(f"layer '{layer_name}' cannot read GeoJSON file '{path}': {ex.strerror}") from ex
    except ValueError as ex:
        raise ConfigError(f"layer '{layer_name}' GeoJSON file '{path}' is not valid JSON: {ex}") from ex

    content_type = content.get("type") if isinstance(content, dict) else None
    if content_type == "FeatureCollection" and isinstance(content.get("features"), list):
        return content["features"]
    if content_type == "Feature":
        return [content]
    if content_type in GEOJSON_GEOMETRY_TYPES or content_type == "GeometryCollection":
        return [{"type": "Feature", "geometry": content, "properties": {}}]
    raise ConfigError(f"layer '{layer_name}' file '{path}' is not GeoJSON, it should hold a FeatureCollection, "
                      f"a Feature or a geometry")


def transform_geometry(geometry, transform_position):
    """Return a copy of a GeoJSON geometry with transform_position applied to each [x, y, ...] position."""
    if geometry is None:
        return None

    def transform_coordinates(coordinates):
        if len(coordinates) > 0 and isinstance(coordinates[0], numbers.Number):
            return transform_position(coordinates)
        return [transform_coordinates(c) for c in coordinates]

    transformed = dict(geometry)
    if geometry.get("type") == "GeometryCollection":
        transformed["geometries"] = [transform_geometry(g, transform_position) for g in geometry["geometries"]]
    else:
        transformed["coordinates"] = transform_coordinates(geometry["coordinates"])
    return transformed


def geojson_to_svg(features, bounds, width, height, style):
    """Return an SVG document drawing GeoJSON features over a map area, width by height pixels.

    The features' coordinates are in the map's x and y coordinates, and bounds is ((x_min, y_min), (x_max, y_max)),
    the area the image covers. The style holds the settings of a geojson layer, with colours as #RRGGBB or None.
    Stroke widths and point radii are in pixels of the image. Features outside the area are clipped.
    """
    ((x_min, y_min), (x_max, y_max)) = bounds

    def to_pixels(position):
        px = (position[0] - x_min) / (x_max - x_min) * width
        py = (y_max - position[1]) / (y_max - y_min) * height
        return f"{px:.2f} {py:.2f}"

    def path_data(lines, closed):
        return " ".join("M" + " L".join(to_pixels(p) for p in line) + (" Z" if closed else "")
                        for line in lines if len(line) > 0)

    stroke = style["stroke_colour"] if style["stroke_colour"] is not None and style["stroke_width"] > 0 else "none"
    stroke_attrs = (f'stroke="{stroke}" stroke-width="{style["stroke_width"]}" '
                    f'stroke-opacity="{style["stroke_opacity"]}" stroke-linejoin="round" stroke-linecap="round"')
    fill = style["fill_colour"] if style["fill_colour"] is not None else "none"
    fill_attrs = f'fill="{fill}" fill-opacity="{style["fill_opacity"]}"'

    elements = []

    def add_geometry(geometry):
        if geometry is None:
            return
        geometry_type = geometry.get("type")
        coordinates = geometry.get("coordinates")
        if geometry_type == "GeometryCollection":
            for member in geometry.get("geometries", []):
                add_geometry(member)
        elif geometry_type in ("Point", "MultiPoint"):
            for position in ([coordinates] if geometry_type == "Point" else coordinates):
                (cx, cy) = to_pixels(position).split(" ")
                elements.append(f'<circle cx="{cx}" cy="{cy}" r="{style["point_radius"]}" '
                                f'{stroke_attrs} {fill_attrs}/>')
        elif geometry_type in ("LineString", "MultiLineString"):
            lines = [coordinates] if geometry_type == "LineString" else coordinates
            # lines are never filled
            elements.append(f'<path d="{path_data(lines, False)}" {stroke_attrs} fill="none"/>')
        elif geometry_type in ("Polygon", "MultiPolygon"):
            polygons = [coordinates] if geometry_type == "Polygon" else coordinates
            rings = [ring for polygon in polygons for ring in polygon]
            # evenodd leaves holes (inner rings) unfilled
            elements.append(f'<path d="{path_data(rings, True)}" fill-rule="evenodd" {stroke_attrs} {fill_attrs}/>')

    for feature in features:
        add_geometry(feature.get("geometry"))

    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" '
            f'viewBox="0 0 {width} {height}">\n' + "\n".join(elements) + "\n</svg>\n")


class LayerGeoJSON(LayerBase):
    """Features read from one or more GeoJSON files, which the page draws as vectors in the overlay view.

    The features are projected from longitude and latitude into the data's x and y coordinates when the layer
    is created, and written to a single GeoJSON file by build. The page places them using each case's map area.
    """

    def __init__(self, layer, converter, layer_name, layer_label, files, style, grid_overlay_layers):
        super().__init__(layer, converter, layer_name, layer_label)
        # the names of the layers this layer is drawn over in the grid view
        self.grid_overlay_layers = grid_overlay_layers
        # relative paths are read from the folder holding the configuration file. A path with wildcards (* ? [...],
        # or ** for any number of folders) stands for the files it matches, in name order
        self.files = []
        for path in files:
            full_path = os.path.join(converter.config_folder, path)
            if any(character in path for character in "*?["):
                matches = sorted(match for match in glob.glob(full_path, recursive=True) if os.path.isfile(match))
                if not matches:
                    raise ConfigError(f"layer '{layer_name}' setting 'files' has '{path}', which matches no files")
                self.files += matches
            else:
                self.files.append(full_path)
        # a file can be matched more than once, but is only read once
        self.files = list(dict.fromkeys(self.files))
        self.style = style
        self.features = []
        for path in self.files:
            self.features += read_geojson_features(layer_name, path)
        if converter.crs:
            # GeoJSON coordinates are longitude and latitude (RFC 7946)
            try:
                transformer = pyproj.Transformer.from_crs("EPSG:4326", converter.crs, always_xy=True)
            except pyproj.exceptions.CRSError as ex:
                raise ConfigError(f"layer '{layer_name}' cannot project its features to crs '{converter.crs}': "
                                  f"{ex}") from ex

            def transform_position(position):
                (x, y) = transformer.transform(position[0], position[1])
                return [x, y] + list(position[2:])

            self.features = [dict(feature, geometry=transform_geometry(feature.get("geometry"), transform_position))
                             for feature in self.features]

    def has_image(self):
        return False

    def has_legend(self):
        return False

    def check(self, ds):
        err = super().check(ds)
        if err:
            return err
        self.set_case_wise(self.coordinates_vary_by_case(ds))

    def build(self, ds, path):
        """Write the layer's features, in the data's x and y coordinates, as a GeoJSON FeatureCollection."""
        with open(path, "w") as f:
            json.dump({"type": "FeatureCollection", "features": self.features}, f)

    def build_grid_svg(self, ds, path, width, height):
        """Write an SVG image of the layer's features over the map area of ds, width by height pixels, to draw
        over other layers' images in the grid view."""
        with open(path, "w") as f:
            f.write(geojson_to_svg(self.features, self.get_bounds(ds), width, height, self.style))


class LayerFactory:

    @staticmethod
    def check_layer_dimensions(layer_name, layer):
        """Raise ConfigError for per-layer dimension or coordinate settings that are not supported.

        A layer may set its own x and y dimensions and x and y coordinates, for a variable whose dimensions
        or coordinates are named differently, or which is stored in a different orientation. The case dimension
        and the time coordinate can only be set at the top level, because they decide how the data is split
        into cases.
        """
        for (setting, example, top_level_only) in [("dimensions", "{x: xx, y: yy}", "case dimension"),
                                                   ("coordinates", "{x: lon, y: lat}", "time coordinate")]:
            values = layer.get(setting, {})
            if not isinstance(values, dict):
                raise ConfigError(f"layer '{layer_name}' setting '{setting}' should be a mapping, "
                                  f"for example {example}")
            for key in values:
                if key not in ("x", "y"):
                    raise ConfigError(f"layer '{layer_name}' cannot set {setting} '{key}', a layer can only set its "
                                      f"x and y {setting} (the {top_level_only} can only be set at the top level)")

    @staticmethod
    def create(converter, layer_name, layer, in_layer_group=False):
        """Create a layer (or layer group) from its configuration settings.

        Raises:
            ConfigError: if the settings are not valid
        """
        if not isinstance(layer, dict):
            raise ConfigError(f"layer '{layer_name}' should be a mapping of settings, got {type(layer).__name__}")
        layer_type = require(layer, "type", "layer", layer_name)
        LayerFactory.check_layer_dimensions(layer_name, layer)
        if layer_type not in LayerFactory.CREATORS:
            raise ConfigError(f"layer '{layer_name}' has unknown type '{layer_type}', should be one of: "
                              + ", ".join(LayerFactory.CREATORS))
        layer_label = layer.get("label", layer_name)
        selectors = layer.get("selectors", {})
        creator = LayerFactory.CREATORS[layer_type]
        created_layer = creator(converter, layer_name, layer_label, selectors, layer, in_layer_group)
        if not in_layer_group:
            # layers that are not drawn from images, such as geojson layers, are only shown in the overlay view
            created_layer.set_grid_view(layer.get("grid_view", True) if created_layer.has_image() else False)
            created_layer.set_overlay_view(layer.get("overlay_view", True))
        return created_layer

    # each of the following creates one type of layer from its settings:
    # (converter, layer_name, layer_label, selectors, layer, in_layer_group) -> layer

    @staticmethod
    def create_single(converter, layer_name, layer_label, selectors, layer, in_layer_group):
        layer_band = layer.get("band", layer_name)
        vmin = require(layer, "min_value", "layer", layer_name)
        vmax = require(layer, "max_value", "layer", layer_name)
        cmap = layer.get("cmap", "coolwarm")
        if not hasattr(cm, cmap):
            raise ConfigError(f"layer '{layer_name}' has unknown cmap '{cmap}', "
                              f"should be the name of a matplotlib colour map")
        data = layer.get("data", None)
        return LayerSingleBand(layer, converter, layer_name, layer_label, selectors, layer_band, vmin, vmax,
                               cmap, data)

    @staticmethod
    def create_mask(converter, layer_name, layer_label, selectors, layer, in_layer_group):
        layer_band = layer.get("band", layer_name)
        if "colour" in layer:
            colour = layer["colour"]
            if colour not in colours_to_rgb:
                raise ConfigError(f"layer '{layer_name}' has unknown colour '{colour}'")
            rgb = colours_to_rgb[colour]
            (r, g, b) = (rgb["r"], rgb["g"], rgb["b"])
        else:
            (r, g, b) = (layer.get("r",0), layer.get("g",0), layer.get("b",0))
        return LayerMask(layer, converter, layer_name, layer_label, selectors, layer_band, r, g, b)

    @staticmethod
    def create_rgb(converter, layer_name, layer_label, selectors, layer, in_layer_group):
        return LayerRGB(layer, converter, layer_name, layer_label, selectors,
                        red_variable=require(layer, "red_band", "layer", layer_name),
                        green_variable=require(layer, "green_band", "layer", layer_name),
                        blue_variable=require(layer, "blue_band", "layer", layer_name),
                        red_gamma=layer.get("red_gamma",0.5), green_gamma=layer.get("green_gamma",0.5),
                        blue_gamma=layer.get("blue_gamma",0.5),
                        min_value=layer.get("min_value"), max_value=layer.get("max_value"),
                        low_percentile=layer.get("low_percentile"), high_percentile=layer.get("high_percentile"))

    @staticmethod
    def create_discrete(converter, layer_name, layer_label, selectors, layer, in_layer_group):
        layer_band = layer.get("band", layer_name)
        values = require(layer, "values", "layer", layer_name)
        data = layer.get("data", None)
        return LayerDiscrete(layer, converter, layer_name, layer_label, selectors, layer_band, values, data)

    @staticmethod
    def create_wms(converter, layer_name, layer_label, selectors, layer, in_layer_group):
        url = require(layer, "url", "layer", layer_name)
        return LayerWMS(layer, converter, layer_name, layer_label, url, layer.get("scale", 1))

    @staticmethod
    def create_static_image(converter, layer_name, layer_label, selectors, layer, in_layer_group):
        image_path = require(layer, "image_path", "layer", layer_name)
        return LayerStaticImage(layer, converter, layer_name, layer_label, selectors, image_path)

    @staticmethod
    def create_geojson(converter, layer_name, layer_label, selectors, layer, in_layer_group):
        if in_layer_group:
            raise ConfigError(f"geojson layer '{layer_name}' cannot be in a layer group")
        if layer.get("grid_view", False):
            raise ConfigError(f"geojson layer '{layer_name}' cannot set grid_view, use grid_overlay_layers "
                              f"to draw it over other layers in the grid view")
        files = require(layer, "files", "layer", layer_name)
        if isinstance(files, str):
            files = [files]
        if not isinstance(files, list) or len(files) == 0 or not all(isinstance(f, str) for f in files):
            raise ConfigError(f"layer '{layer_name}' setting 'files' should be a file path or a list of file paths")

        def colour_setting(setting, default):
            colour = layer.get(setting, default)
            if colour is None or colour == "none":
                return None
            rgb = ColoursToRGB.lookup(colour) if isinstance(colour, str) else None
            if rgb is None:
                raise ConfigError(f"layer '{layer_name}' has unknown {setting} '{colour}', "
                                  f"should be a colour name, #RRGGBB or none")
            return ColoursToRGB.to_hex(rgb)

        def number_setting(setting, default, max_value=None):
            value = layer.get(setting, default)
            if (not isinstance(value, numbers.Number) or isinstance(value, bool) or value < 0
                    or (max_value is not None and value > max_value)):
                limit = f"between 0 and {max_value}" if max_value is not None else "0 or more"
                raise ConfigError(f"layer '{layer_name}' setting '{setting}' should be a number {limit}, "
                                  f"got '{value}'")
            return value

        style = {
            "stroke_colour": colour_setting("stroke_colour", "black"),
            "stroke_width": number_setting("stroke_width", 2),
            "stroke_opacity": number_setting("stroke_opacity", 1, max_value=1),
            "fill_colour": colour_setting("fill_colour", None),
            "fill_opacity": number_setting("fill_opacity", 0.2, max_value=1),
            "point_radius": number_setting("point_radius", 4),
        }
        grid_overlay_layers = layer.get("grid_overlay_layers", [])
        if isinstance(grid_overlay_layers, str):
            grid_overlay_layers = [grid_overlay_layers]
        if not isinstance(grid_overlay_layers, list) or not all(isinstance(n, str) for n in grid_overlay_layers):
            raise ConfigError(f"layer '{layer_name}' setting 'grid_overlay_layers' should be a layer name "
                              f"or a list of layer names")
        return LayerGeoJSON(layer, converter, layer_name, layer_label, files, style, grid_overlay_layers)

    @staticmethod
    def create_layer_group(converter, layer_name, layer_label, selectors, layer, in_layer_group):
        if in_layer_group:
            raise ConfigError(f"layer group '{layer_name}' cannot be nested inside another layer group")
        sublayers = []
        for (sublayer_name, sublayer) in layer.get("layers",{}).items():
            sublayers.append(LayerFactory.create(converter,layer_name+"_"+sublayer_name,sublayer,in_layer_group=True))
        if len(sublayers) == 0:
            raise ConfigError(f"layer group '{layer_name}' should contain at least one layer")
        created_layer = LayerGroup(layer, converter, layer_name, layer_label, sublayers)
        for sublayer in sublayers:
            sublayer.set_group(created_layer)
        return created_layer


# the function that creates each type of layer, keyed by the layer's "type" setting
LayerFactory.CREATORS = {
    "single": LayerFactory.create_single,
    "mask": LayerFactory.create_mask,
    "rgb": LayerFactory.create_rgb,
    "discrete": LayerFactory.create_discrete,
    "wms": LayerFactory.create_wms,
    "static_image": LayerFactory.create_static_image,
    "geojson": LayerFactory.create_geojson,
    "layer_group": LayerFactory.create_layer_group,
}
