# netcdf_explorer

Tools for generating static HTML and images for visualising array data read from netcdf4 files.

## Screenshots

* `generate_html`: overlay view
  
![image](https://github.com/user-attachments/assets/7da5100e-f15c-4d76-8d07-b920752c5ec2)

* `generate_html`: grid view
  
![image](https://github.com/user-attachments/assets/b6a408dc-54d4-479f-9bd8-0f50b2326c89)

* `bigplot`: static RGB image

![image](https://github.com/user-attachments/assets/48355014-2a7e-4b13-a935-a9844d05cd36)

## Installation

Installation into a miniforge enviromnent is suggested.  See [https://github.com/conda-forge/miniforge](https://github.com/conda-forge/miniforge) for installing miniforge.

```
mamba create -n netcdfexplorer_env python=3.10
mamba activate netcdfexplorer_env
mamba install "numpy>=2.0" pillow netcdf4 xarray matplotlib requests datashader pyproj mako pyyaml
pip install git+https://github.com/niallmcc/netcdf_explorer.git
```

## generate_html

Use `generate_html` to create a static HTML file and images from a netcdf4 file

```
wget https://github.com/niallmcc/netcdf_explorer/raw/main/test/netcdf_explorer_tests/greenland1.nc
wget https://github.com/niallmcc/netcdf_explorer/raw/main/test/netcdf_explorer_tests/example_layers.yaml
mkdir feature_outlines
wget -P feature_outlines https://github.com/niallmcc/netcdf_explorer/raw/main/test/netcdf_explorer_tests/feature_outlines/936.geojson
wget -P feature_outlines https://github.com/niallmcc/netcdf_explorer/raw/main/test/netcdf_explorer_tests/feature_outlines/941.geojson
wget -P feature_outlines https://github.com/niallmcc/netcdf_explorer/raw/main/test/netcdf_explorer_tests/feature_outlines/193.geojson
generate_html --input-path greenland1.nc --title "greenland1" --output-folder output_folder_with_html --config-path example_layers.yaml
```

This will:

* read a dataset from file `greenland1.nc`
* create HTML output with layers defined in the file `example_layers.yaml` (see below) entitled "greenland", with
  lake outlines read from the GeoJSON files in `feature_outlines`
* note - configuration files must be supplied in yaml format (.yml or .yaml)
* write the generated output html, image files and other associated files to folder `output_folder_with_html`

Open the file `output_folder_with_html/index.html` in your browser to explore the generated imagery

### configuration file

You will need to define a YAML file which maps variables in the input dataset to layers in the generated visualisations

See the [configuration file guide](docs/configuration.md) for every setting. This
[commented example configuration file](test/netcdf_explorer_tests/example_layers.yaml) is a good starting point.

### common command line options

| option          | description                                                                                       | example                   |
|-----------------|---------------------------------------------------------------------------------------------------|---------------------------|
 | --title         | specify a title to display at the top of the page                                                 | --title "My Title"        |
 | --input-path    | specify the path of a netcdf4 file containing the input data                                   | --input-path input.nc     |
 | --config-path   | specify the path of a YAML file containing the configuration                                      | --config-path config.yaml | 
 | --output-folder | specify output folder into which index.html and image files are written                           | --output-folder html_out  | 

### other command line options

| option          | description                                                | example                   |
|-----------------|------------------------------------------------------------|---------------------------|
 | --sample-count  | limit the number of cases to display                       | --sample-count 100        |
 | --sample-cases  | specify which cases to display                             | --sample-cases 4 10 12    |
 | --download-data | include a link to download the input data in the generated html | --download-data | 

## generate_geobrowser_html

Use `generate_geobrowser_html` to link together the pages that `generate_html` wrote for several areas, on one map.
Each area is shown as a box on an OpenStreetMap map, showing the area's composites (see `composite_view` in the
[configuration file guide](docs/configuration.md#composite_view)) when the map is zoomed in, with a menu to choose
the month or year. Clicking a box opens its `generate_html` page.

```
generate_html --input-path area1.nc --title "Area 1" --output-folder area1 --config-path config.yaml
generate_html --input-path area2.nc --title "Area 2" --output-folder area2 --config-path config.yaml
generate_geobrowser_html --input-folders area1 area2 --output-folder geobrowser --period monthly --layers REF ST_fine
```

Open `geobrowser/index.html` to explore the areas. The composite images are copied into the geobrowser's output
folder, but each box links to its `generate_html` page by a relative path (here, `../area1/index.html`), so keep the
folders side by side and serve them from a folder that holds them all.

| option          | description                                                                                        | example                    |
|-----------------|----------------------------------------------------------------------------------------------------|----------------------------|
| --input-folders | the output folders of `generate_html` runs whose configuration has a `composite_view`              | --input-folders area1 area2 |
| --output-folder | the folder to write the geobrowser to (default `geobrowser_output`)                                 | --output-folder geobrowser |
| --period        | the composite period to show: `monthly` or `annual`                                                | --period annual            |
| --layers        | the composite layers to show, chosen from a menu; the first is shown initially                     | --layers REF ST_fine       |
| --title         | the page title (default "Geobrowser")                                                              | --title "Greenland lakes"  |
| --projection    | the map projection shown initially (default EPSG:4326); the page has a menu to change it           | --projection EPSG:3413     |

The `geojson` layers that the composite view draws over the chosen layers are shown as outlines. Each GeoJSON file
is one feature, named after its file (for example `936` for `936.geojson`), and can be found with the page's search
box. Features outside an area's box are left out of that box.

## thumbnail

Use `thumbnail` to generate *quicklook* images in png format from potentially large netcdf4 files

```
usage: thumbnail [-h] --input-path INPUT_PATH [INPUT_PATH ...] --input-variable INPUT_VARIABLE [INPUT_VARIABLE ...] [--x X] [--y Y] [--iselector dimension min max] [--vmin VMIN] [--vmax VMAX]
                 [--cmap CMAP] [--background-image-path BACKGROUND_IMAGE_PATH] [--background-image-alpha BACKGROUND_IMAGE_ALPHA] [--plot-width PLOT_WIDTH]

options:
  -h, --help            show this help message and exit
  --input-path INPUT_PATH 
                        path of netcdf input file
  --output-path OUTPUT_PATH
                        path of output png file
  --input-variable INPUT_VARIABLE
                        name of variable to plot.
  --x X                 name of x coord
  --y Y                 name of y coord
  --iselector dimension min max
                        provide a dimension selector
  --vmin VMIN           minimum input variable value to use in colour scale
  --vmax VMAX           maximum input variable value to use in colour scale
  --cmap CMAP           colour scale to use, should be the name of a matplotlib color map
  --background-image-path BACKGROUND_IMAGE_PATH
                        optional - path to a background image onto which the plot is overlaid
  --background-image-alpha BACKGROUND_IMAGE_ALPHA
                        optional - alpha transparency for the background image
  --plot-width PLOT_WIDTH
                        Width of the main image plot, in pixels
```

Example usage: plot sea surface temperatures

```
thumbnail --input-variable sst --input-path 20251215_regridded_sst.nc --x lon --y lat --cmap turbo --vmin 270 --vmax 315 --plot-width 1024 --output-path plot.png
```

## bigplot

Use `bigplot` to generate potentially large image files as png or pdf files, which may be annotated with titles and legends.

```
usage: bigplot [-h] --input-path INPUT_PATH [INPUT_PATH ...] --input-variable INPUT_VARIABLE [INPUT_VARIABLE ...] [--x X] [--y Y] [--selector coordinate min max] [--iselector dimension min max] [--flip]
               [--vmin VMIN] [--vmax VMAX] [--vformat VFORMAT] [--cmap CMAP] [--legend-width LEGEND_WIDTH] [--legend-height LEGEND_HEIGHT] [--title TITLE] [--title-height TITLE_HEIGHT]
               [--attrs ATTRS [ATTRS ...]] [--attr-height ATTR_HEIGHT] [--font-path FONT_PATH] [--output-path OUTPUT_PATH] [--output-filetype OUTPUT_FILETYPE] [--plot-width PLOT_WIDTH] [--border BORDER]
```

Example usage - plot a single variable:

```
bigplot --input-path data.nc --input-variable myvar --title "MyVAR plot" --cmap viridis --vmin 0 --vmax 100 --output-path plot.png
```

Example usage - true colour plot of red, green and blue bands

```
bigplot --input-path 20250129124009-NCEO-L1C-Landsat9-v2.0-fv01.0.nc --input-variable B4 B3 B2 --output-path test.png --title "Iceland Scene" --attrs acquisition_time platform
```

### Notes:

## General Command Line Options:

| option           | description                                                                                                            | example                                        |
|------------------|------------------------------------------------------------------------------------------------------------------------|------------------------------------------------|
| --input-path     | path to netcdf input file                                                                                              | --input-path test_data.nc                      |
| --input-variable | name of variable(s) to plot. Supply either one variable or three variables (red,green,blue)                            | --input-variable V3                            |
| --x              | name of x dimension if not "x"                                                                                         | --x lon                                        |
| --y              | name of y dimension if not "y"                                                                                         | --y lat                                        |                                                                      
| --selector       | provide a coordinate selector in the format <coordinate> <min> <max>                                                   | --selector lat 40 41 --selector lon 20 21      |
| --iselector      | provide a dimension selector in the format <dimension> <min> <max>                                                     | --iselector x 3000 4000 -iselector y 2500 3500 |
| --flip           | whether to flip the image upside down                                                                                  |                                                | 
| --title          | Set a title for the plot                                                                                               | --title "My Plot"                              |
| --title-height   | Set the height of title text in pixels                                                                                 | --title-height 40                              |
| --attrs          | Specify one or more attributes to display under the title                                                              | --attrs platform sensor                        |
| --attr-height    | Height of attribute text                                                                                               | --attr-height 20                               |
| --font-path      | Path to a true-type (.ttf) font to use (defaults to Roboto)                                                            | --font-path myfont.ttf                         |
| --output-path    | Path to an output png or pdf file                                                                                      | --output-path output.pdf                       | 
| --plot-width     | Width of the main image plot, in pixels                                                                                | --plot-width 500                               |

## Command Line Options for plotting continuous data from a single variable

| option           | description                                                                                                            | example                                        |
|------------------|------------------------------------------------------------------------------------------------------------------------|------------------------------------------------|
| --vmin           | minimum input variable value to use in colour scale                                                                    | --vmin 0                                       |
| --vmax           | maximum input variable value to use in colour scale                                                                    | --vmax 1                                       |
| --vformat        | format to use when printing values                                                                                     | --vformat "%0.1f"                              |
| --cmap           | colour scale to use, should be the name of a matplotlib color map                                                      | --cmap viridis                                 |
| --legend-width   | set the width of the legend in pixels                                                                                  | --legend-width 300                             |
| --legend-height  | set the height of the legend in pixels                                                                                 | --legend-height 50                             |                         

## Command Line Options for plotting discrete data from a single variable

| option          | description                                                                                                            | example                                        |
|-----------------|------------------------------------------------------------------------------------------------------------------------|------------------------------------------------|
| --cchart <PATH> | path to a JSON format {<value>:<colour>} colour chart mapping nominal values to colours, overrides --cmap if specified | --cchart colour_map.json                       |


The format of the JSON `cchart` file is explained by the following example which maps value 0 to "red", 1 to "green" and 2 to "blue:

```json
{
  "0": "#FF0000",
  "1": "#00FF00",
  "2": "#0000FF"
}
```

## Command Line Options for plotting RGB data from three variables

| option          | description                                           | example     |
|-----------------|-------------------------------------------------------|-------------|
| --gamma <GAMMA> | coefficient to use for gamma correction in rgb plots  | --gamma 0.4 |

The `--vmin` and `--vmax` options are also used in RGB plots.

If three variables are supplied to the `--input-variable` option to provide the R, G and B colours, the options `--cmap`, `--cchart`, `--vformat`, `--legend-width`, and `--legend-height` options are ignored 


## Acknowledgements

This repo incorporates code from:

| Project   | License              | GitHub                                                                             |
|-----------|----------------------|------------------------------------------------------------------------------------|
| leafletjs | BSD 2-Clause License | [https://leafletjs.com/](https://leafletjs.com/)                                   |
| babylonJS | Apache V2 License    | [https://github.com/BabylonJS/Babylon.js](https://github.com/BabylonJS/Babylon.js) |
| proj4js   | MIT License          | [https://github.com/proj4js/proj4js](https://github.com/proj4js/proj4js)           |
| Proj4Leaflet | BSD 2-Clause License | [https://github.com/kartena/Proj4Leaflet](https://github.com/kartena/Proj4Leaflet) |
| dygraphs  | MIT License          | [https://github.com/danvk/dygraphs](https://github.com/danvk/dygraphs)             |






