#!/usr/bin/env python
"""Write a colour scale PNG for each matplotlib colormap, named <colormap>.png."""

import argparse
import os

import matplotlib
import matplotlib.pyplot as plt
import numpy as np


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output_folder", help="folder to write the PNGs to")
    parser.add_argument("--width", type=int, default=256, help="width of each image in pixels")
    parser.add_argument("--height", type=int, default=20, help="height of each image in pixels")
    parser.add_argument("--vertical", action="store_true", help="draw the scale from bottom to top")
    parser.add_argument("--reversed", action="store_true", help="also write the reversed (_r) colormaps")
    args = parser.parse_args()

    os.makedirs(args.output_folder, exist_ok=True)

    if args.vertical:
        gradient = np.tile(np.linspace(1, 0, args.height)[:, None], (1, args.width))
    else:
        gradient = np.tile(np.linspace(0, 1, args.width), (args.height, 1))

    names = sorted(name for name in matplotlib.colormaps if args.reversed or not name.endswith("_r"))
    for name in names:
        plt.imsave(os.path.join(args.output_folder, name + ".png"), gradient, cmap=name, vmin=0, vmax=1)
    print(f"Wrote {len(names)} colour scales to {args.output_folder}")


if __name__ == "__main__":
    main()
