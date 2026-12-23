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

"""Build a geobrowser page, linking together the pages that generate_html wrote for several areas on one map."""

import argparse
import logging
import os
import sys

from netcdf_explorer.api.config_error import ConfigError
from netcdf_explorer.geobrowser.geobrowser_generator import GeoBrowserGenerator, PERIODS


def main():
    parser = argparse.ArgumentParser(description="Build a map linking together the pages that generate_html wrote "
                                                 "for several areas, showing their composites")
    parser.add_argument("--input-folders", nargs="+", required=True,
                        help="the output folders of generate_html runs that have a composite_view")
    parser.add_argument("--output-folder", default="geobrowser_output", help="folder to write the geobrowser to")
    parser.add_argument("--period", required=True, choices=PERIODS, help="the composite period to show")
    parser.add_argument("--layers", nargs="+", required=True,
                        help="the composite layers to show, chosen from a menu on the page; the first is shown "
                             "initially")
    parser.add_argument("--title", default="Geobrowser", help="the page title")
    parser.add_argument("--projection", default=None,
                        help="the map projection shown initially, for example EPSG:3413 (default EPSG:4326)")
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO)
    logger = logging.getLogger("generate_geobrowser_html")

    try:
        g = GeoBrowserGenerator([os.path.abspath(folder) for folder in args.input_folders],
                                os.path.abspath(args.output_folder), args.period, args.layers, title=args.title,
                                projection=args.projection)
        g.run()
    except ConfigError as ex:
        logger.error(str(ex))
        sys.exit(1)


if __name__ == '__main__':
    main()
