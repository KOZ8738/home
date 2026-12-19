# Unit tests for polaris_cam_motion_import.py's parts that need no Blender.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.
#
#   python -B tools/polaris-cam/blender/test_polaris_cam_motion_import.py
#
# The script imports bpy and mathutils; outside Blender they are stood in for while it is
# imported (its operator class and properties need them to exist, nothing more), and taken
# away again after.

import contextlib
import io
import os
import sys
import types
import unittest

sys.dont_write_bytecode = True  # no __pycache__ beside the script
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))


def _import_without_blender():
    try:
        import bpy  # noqa: F401  (inside Blender: the real one)
        import polaris_cam_motion_import

        return polaris_cam_motion_import
    except ImportError:
        pass
    bpy = types.ModuleType("bpy")
    bpy.types = types.SimpleNamespace(Operator=object)
    props = types.ModuleType("bpy.props")
    for name in ("BoolProperty", "EnumProperty", "FloatProperty", "IntProperty", "StringProperty"):
        setattr(props, name, lambda **kwargs: None)
    bpy.props = props
    mathutils = types.ModuleType("mathutils")
    mathutils.Matrix = mathutils.Vector = object
    stand_ins = {"bpy": bpy, "bpy.props": props, "mathutils": mathutils}
    sys.modules.update(stand_ins)
    try:
        import polaris_cam_motion_import

        return polaris_cam_motion_import
    finally:
        for name in stand_ins:
            del sys.modules[name]


M = _import_without_blender()


class Device:
    def __init__(self, kind, name, use):
        self.type, self.name, self.use = kind, name, use


class CyclesPreferences:
    """Cycles' add-on preferences as far as cycles_gpu() uses them: per backend, the devices
    get_devices_for_type() lists (a backend's GPUs and then the CPU)."""

    def __init__(self, current="NONE", devices=None, missing=()):
        self.devices_by_type = devices or {}
        self.missing = set(missing)  # backends this Blender has not got: setting them is a TypeError
        self._current = current
        self.cpu = Device("CPU", "the CPU", False)

    @property
    def compute_device_type(self):
        return self._current

    @compute_device_type.setter
    def compute_device_type(self, value):
        if value in self.missing:
            raise TypeError("enum \"%s\" not found" % value)
        self._current = value

    def get_devices_for_type(self, kind):
        gpus = self.devices_by_type.get(kind, [])
        return gpus + [self.cpu] if gpus else []


def preferences(cycles=None):
    addons = {} if cycles is None else {"cycles": types.SimpleNamespace(preferences=cycles)}
    return types.SimpleNamespace(addons=addons)


class Gpu(unittest.TestCase):
    """cycles_gpu(): the GPU Cycles' preferences use, else the first backend with a device."""

    def test_the_users_own_choice_kept(self):
        cuda = Device("CUDA", "RTX", True)
        cycles = CyclesPreferences("CUDA", {"CUDA": [cuda], "OPTIX": [Device("OPTIX", "RTX", False)]})
        self.assertEqual(M.cycles_gpu(preferences(cycles)), ("CUDA", ["RTX"], False))
        self.assertEqual(cycles.compute_device_type, "CUDA")  # not switched to OptiX

    def test_none_set_up_the_first_found(self):
        optix = Device("OPTIX", "NVIDIA GeForce RTX 5060 Ti", False)
        cycles = CyclesPreferences("NONE", {"OPTIX": [optix], "CUDA": [Device("CUDA", "NVIDIA GeForce RTX 5060 Ti", False)]})
        self.assertEqual(M.cycles_gpu(preferences(cycles)), ("OPTIX", ["NVIDIA GeForce RTX 5060 Ti"], True))
        self.assertEqual(cycles.compute_device_type, "OPTIX")
        self.assertTrue(optix.use)
        self.assertFalse(cycles.cpu.use)  # the CPU left as it was

    def test_backend_chosen_but_no_device_on(self):
        # CUDA chosen in the preferences, its device turned off: as if none were set up.
        hip = Device("HIP", "Radeon", False)
        cycles = CyclesPreferences("CUDA", {"CUDA": [Device("CUDA", "old", False)], "HIP": [hip]}, missing={"OPTIX"})
        backend, names, changed = M.cycles_gpu(preferences(cycles))
        self.assertEqual((backend, names, changed), ("CUDA", ["old"], True))  # CUDA comes before HIP; its device turned on

    def test_missing_backends_passed_over(self):
        metal = Device("METAL", "Apple M3", False)
        cycles = CyclesPreferences("NONE", {"METAL": [metal]}, missing={"OPTIX", "CUDA", "HIP", "ONEAPI"})
        self.assertEqual(M.cycles_gpu(preferences(cycles)), ("METAL", ["Apple M3"], True))

    def test_no_gpu(self):
        cycles = CyclesPreferences("NONE", {})
        self.assertEqual(M.cycles_gpu(preferences(cycles)), (None, [], False))
        self.assertEqual(cycles.compute_device_type, "NONE")  # nothing changed
        self.assertEqual(M.cycles_gpu(preferences(None)), (None, [], False))  # no Cycles at all


class Ground(unittest.TestCase):
    def test_grid(self):
        vertices, quads = M.ground_grid(500.0, 10.0)
        self.assertEqual((len(vertices), len(quads)), (51 * 51, 50 * 50))
        xs, ys, zs = zip(*vertices)
        self.assertEqual((min(xs), max(xs), min(ys), max(ys)), (-250.0, 250.0, -250.0, 250.0))
        self.assertEqual(set(zs), {0.0})
        for quad in (quads[0], quads[-1]):  # counter-clockwise seen from above: facing up
            (ax, ay, _), (bx, by, _), (cx, cy, _) = (vertices[i] for i in quad[:3])
            self.assertGreater((bx - ax) * (cy - ay) - (by - ay) * (cx - ax), 0)
        self.assertEqual(len(M.ground_grid(1.0, 10.0)[1]), 1)  # never no cell at all

    def test_size_covers_the_take(self):
        # The camera stays within some 12 m of the reference point; the shadows a few metres
        # from it. The plane reaches far past them.
        self.assertGreaterEqual(M.GROUND_SIZE / 2, 100.0)


class CommandLine(unittest.TestCase):
    def test_defaults(self):
        a = M.parse_arguments(["take.json"])
        self.assertEqual(a.take, "take.json")
        self.assertFalse(a.no_cycles or a.cpu or a.no_shadow_catcher)

    def test_opting_out(self):
        a = M.parse_arguments(["take.json", "--no-cycles", "--cpu", "--no-shadow-catcher", "--ground", "4.6"])
        self.assertTrue(a.no_cycles and a.cpu and a.no_shadow_catcher)
        self.assertEqual(a.ground, 4.6)
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            M.parse_arguments(["take.json", "--engine", "eevee"])


if __name__ == "__main__":
    unittest.main()
