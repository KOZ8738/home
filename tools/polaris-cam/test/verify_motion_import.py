# Polaris Cam: the Blender import of a motion-control take against the take's own pictures.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.
#
# For a take recorded from the self-test's stand-in for the simulator
# (polaris-cam-selftest --serve ... --motion): the stand-in draws three white
# discs on the wall 40 m ahead of the aircraft's reference point, at known
# places. This imports the take with blender/polaris_cam_motion_import.py and,
# for each picture given, looks where the imported camera puts those places
# and where the discs are in the picture. They have to be the same to the
# pixel: then the camera Blender renders from is the one the picture was drawn
# from (place, angles, roll and lens), frame for frame.
#
#   blender --background --python verify_motion_import.py -- take.json 0=first.bmp 75=middle.bmp ...
#
# The .bmp files: polaris-cam-selftest --dump-picture take.mp4 <n> <out.bmp>.

import os
import sys

import bpy
import numpy as np
from bpy_extras.object_utils import world_to_camera_view
from mathutils import Vector

# X, Z on the wall at Y = 40, and the radius, in metres (test/motion_selftest.cpp).
DISCS = ((-8.0, 4.0, 0.6), (6.0, 9.0, 0.9), (4.0, 1.0, 1.2))
WALL_Y = 40.0
TOLERANCE_PX = 1.0


def load_importer():
    import importlib.util

    sys.dont_write_bytecode = True  # no __pycache__ beside the importer
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "blender", "polaris_cam_motion_import.py")
    spec = importlib.util.spec_from_file_location("polaris_cam_motion_import", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def picture(path):
    image = bpy.data.images.load(path)
    image.colorspace_settings.name = "Non-Color"
    width, height = image.size
    pixels = np.empty(width * height * 4, dtype=np.float32)
    image.pixels.foreach_get(pixels)
    # Rows from the top, as the picture is seen.
    return pixels.reshape(height, width, 4)[::-1, :, 0]


def main(arguments):
    take_path = arguments[0]
    importer = load_importer()
    # Only the camera is checked, nothing rendered: the render engine, Cycles' GPU preferences and
    # the film are left as they are (no Cycles, no shadow catcher).
    result = importer.import_take(bpy.context, take_path, add_cube=False, composite=False, cycles=False, shadow_catcher=False)
    for line in result.warnings:
        print("WARNING:", line)
    scene = bpy.context.scene
    camera = result.camera
    width, height = scene.render.resolution_x, scene.render.resolution_y
    failures = 0
    worst = 0.0
    for pair in arguments[1:]:
        index, path = pair.split("=", 1)
        scene.frame_set(scene.frame_start + int(index))
        bpy.context.view_layer.update()
        grey = picture(path)
        if grey.shape != (height, width):
            print("FAIL  picture %s is %dx%d, the scene %dx%d" % (index, grey.shape[1], grey.shape[0], width, height))
            failures += 1
            continue
        for x, z, radius in DISCS:
            place = Vector((x, WALL_Y, z))
            seen = world_to_camera_view(scene, camera, place)
            if seen.z <= 0:
                print("FAIL  picture %s: the disc at %.0f, %.0f is behind the imported camera" % (index, x, z))
                failures += 1
                continue
            px, py = seen.x * width, (1.0 - seen.y) * height
            # The disc's size in the picture, from a point on its rim.
            rim = world_to_camera_view(scene, camera, place + Vector((radius, 0.0, 0.0)))
            reach = max(4.0, abs(rim.x - seen.x) * width * 1.4)
            x0, x1 = int(max(0, px - reach)), int(min(width, px + reach + 1))
            y0, y1 = int(max(0, py - reach)), int(min(height, py + reach + 1))
            if x0 <= 2 or y0 <= 2 or x1 >= width - 2 or y1 >= height - 2 or x1 <= x0 or y1 <= y0:
                print("      picture %s: the disc at %.0f, %.0f is at the picture's edge or outside it; not compared" % (index, x, z))
                continue
            window = grey[y0:y1, x0:x1]
            ys, xs = np.nonzero(window > 0.94)
            if len(xs) < 12:
                print("FAIL  picture %s: no disc where the imported camera puts the one at %.0f, %.0f (%.1f, %.1f)" % (index, x, z, px, py))
                failures += 1
                continue
            found_x, found_y = x0 + xs.mean() + 0.5, y0 + ys.mean() + 0.5
            off = float(np.hypot(found_x - px, found_y - py))
            worst = max(worst, off)
            ok = off <= TOLERANCE_PX
            failures += 0 if ok else 1
            print(
                "%s  picture %s: the disc at %.0f, %.0f is at %.2f, %.2f in the video; Blender's camera puts it at %.2f, %.2f (%.2f px off)"
                % ("PASS" if ok else "FAIL", index, x, z, found_x, found_y, px, py, off)
            )
    print("lens %.3f mm, worst %.2f px" % (camera.data.lens, worst))
    print("FAILED" if failures else "all passed")
    return 1 if failures else 0


if __name__ == "__main__":
    code = main(sys.argv[sys.argv.index("--") + 1 :])
    sys.stdout.flush()
    os._exit(code)
