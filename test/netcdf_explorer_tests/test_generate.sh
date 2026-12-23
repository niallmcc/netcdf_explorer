#!/bin/bash

python -m netcdf_explorer.cli.generate_html \
    --input-path  greenland1.nc \
    --title "Greenland1 Basic" \
    --output-folder test_output_html1_basic \
    --config-path example_layers_basic.yaml \
    --download-data

python -m netcdf_explorer.cli.generate_html \
    --input-path  greenland1.nc \
    --title Greenland1 \
    --output-folder test_output_html1 \
    --config-path example_layers.yaml \
    --download-data

python -m netcdf_explorer.cli.generate_html \
    --input-path  greenland2.nc \
    --title Greenland2 \
    --output-folder test_output_html2 \
    --config-path example_layers.yaml \
    --download-data

python -m netcdf_explorer.cli.generate_geobrowser_html \
    --input-folders test_output_html1 test_output_html2 \
    --output-folder test_geobrowser_html \
    --period monthly \
    --layers REF \
    --title Greenland