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


class Preferences:
    """bpy.context.preferences as far as cycles_gpu() and use_cycles() use them: the add-ons and
    the "preferences changed" flag, each value it is set to recorded."""

    def __init__(self, cycles=None, dirty=False):
        self.addons = {} if cycles is None else {"cycles": types.SimpleNamespace(preferences=cycles)}
        self._dirty = dirty
        self.dirty_set = []

    @property
    def is_dirty(self):
        return self._dirty

    @is_dirty.setter
    def is_dirty(self, value):
        self.dirty_set.append(value)
        self._dirty = value


def preferences(cycles=None, dirty=False):
    return Preferences(cycles, dirty)


def context(user):
    """bpy.context as far as use_cycles() uses it: a scene on EEVEE, Blender's Cycles defaults."""
    cycles = types.SimpleNamespace(device="CPU", samples=4096, use_adaptive_sampling=True, adaptive_threshold=0.01,
                                   denoiser="OPENIMAGEDENOISE", use_denoising=False, denoising_use_gpu=False)
    render = types.SimpleNamespace(engine="BLENDER_EEVEE", use_persistent_data=False)
    return types.SimpleNamespace(scene=types.SimpleNamespace(render=render, cycles=cycles), preferences=user)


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


class Cycles(unittest.TestCase):
    """use_cycles(): Blender's preferences marked changed when, and only when, the GPU was set in
    them (Blender 5.2.1 does not mark them itself; unmarked, quitting would not save them)."""

    def test_gpu_set_preferences_marked_changed(self):
        optix = Device("OPTIX", "NVIDIA GeForce RTX 5060 Ti", False)
        user = preferences(CyclesPreferences("NONE", {"OPTIX": [optix]}))
        c = context(user)
        notes, warnings = M.use_cycles(c)
        self.assertEqual((c.scene.render.engine, c.scene.cycles.device, c.scene.cycles.denoising_use_gpu), ("CYCLES", "GPU", True))
        self.assertTrue(optix.use)
        self.assertTrue(user.is_dirty)
        self.assertEqual(user.dirty_set, [True])
        self.assertIn("marked changed", notes[0])
        self.assertEqual(warnings, [])

    def test_own_choice_preferences_untouched(self):
        for dirty in (False, True):
            user = preferences(CyclesPreferences("CUDA", {"CUDA": [Device("CUDA", "RTX", True)]}), dirty)
            c = context(user)
            notes, _ = M.use_cycles(c)
            self.assertEqual(c.scene.cycles.device, "GPU")
            self.assertEqual((user.is_dirty, user.dirty_set), (dirty, []))  # neither set nor cleared
            self.assertNotIn("marked changed", notes[0])

    def test_cpu_preferences_untouched(self):
        # --cpu with a GPU there, and no GPU at all: the preferences are not looked at, or not changed.
        for gpu, cycles in ((False, CyclesPreferences("NONE", {"OPTIX": [Device("OPTIX", "RTX", False)]})),
                            (True, CyclesPreferences("NONE", {}))):
            user = preferences(cycles)
            c = context(user)
            M.use_cycles(c, gpu)
            self.assertEqual((c.scene.render.engine, c.scene.cycles.device), ("CYCLES", "CPU"))
            self.assertEqual(cycles.compute_device_type, "NONE")
            self.assertEqual((user.is_dirty, user.dirty_set), (False, []))


class Group:
    def __init__(self, name, users=0, kind="CompositorNodeTree"):
        self.name, self.users, self.bl_idname = name, users, kind


class Groups:
    """bpy.data.node_groups as far as drop_old_composites() uses it."""

    def __init__(self, *groups):
        self.groups = list(groups)

    def __iter__(self):
        return iter(self.groups)

    def get(self, name):
        return next((g for g in self.groups if g.name == name), None)

    def remove(self, group):
        self.groups.remove(group)


class Composite(unittest.TestCase):
    """drop_old_composites(): imports one after another leave one compositor group, not a pile
    of unused ones (Blender 5)."""

    def test_imported_again(self):
        first = Group(M.COMPOSITE)  # the first import's, the scene's no more
        new = Group(M.COMPOSITE + ".001", users=1)  # named so by Blender: the first's name was taken
        groups = Groups(first, new)
        M.drop_old_composites(groups, new, first)
        self.assertEqual(groups.groups, [new])
        self.assertEqual(new.name, M.COMPOSITE)

    def test_earlier_imports_unused_dropped(self):
        # What imports before this left: none of them the scene's, nothing uses them.
        new = Group(M.COMPOSITE + ".003", users=1)
        groups = Groups(Group(M.COMPOSITE), Group(M.COMPOSITE + ".001"), Group(M.COMPOSITE + ".002"), new)
        M.drop_old_composites(groups, new, None)
        self.assertEqual(groups.groups, [new])
        self.assertEqual(new.name, M.COMPOSITE)

    def test_the_scenes_own_unused_dropped(self):
        # The compositor the scene had before the import: replaced, as Blender 4's nodes are cleared.
        own = Group("Compositor Nodes")
        new = Group(M.COMPOSITE, users=1)
        groups = Groups(own, new)
        M.drop_old_composites(groups, new, own)
        self.assertEqual(groups.groups, [new])

    def test_used_or_not_ours_kept(self):
        shared = Group("Compositor Nodes", users=1)  # the scene's before, another scene's too
        other_scene = Group(M.COMPOSITE, users=1)
        faked = Group(M.COMPOSITE + ".001", users=1)  # a fake user
        others = [Group("Their other compositor"), Group(M.COMPOSITE + " backup"), Group(M.COMPOSITE + ".004", kind="GeometryNodeTree")]
        new = Group(M.COMPOSITE + ".002", users=1)
        kept = [shared, other_scene, faked] + others + [new]
        groups = Groups(*kept)
        M.drop_old_composites(groups, new, shared)
        self.assertEqual(groups.groups, kept)
        self.assertEqual(new.name, M.COMPOSITE + ".002")  # the name is taken: left as Blender named it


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


class FixedTake(unittest.TestCase):
    """定點錄影 (path=fixed, Polaris Cam 0.3.15): the .json says path.kind "fixed" and
    every .csv line is the one pose. The importer keys every line as it is and reads
    nothing of the path, so the camera stands still for the take's length."""

    ROW = "%d,move,1.25,-18,2.5,-15,-3,0,0.85\n"

    def _write(self, folder, frames=24, fps=12):
        import json

        info = {
            "format": "polaris-cam-motion",
            "csv": "take-fixed.csv",
            "mp4": "take-fixed.mp4",
            "fps": fps,
            "width": 1920,
            "height": 1080,
            "view": {"width": 2560, "height": 1440, "crop": [320, 180, 1920, 1080]},
            "fov": {"axis": "vertical"},
            "path": {"lead": 0, "steps": frames, "tail": 0, "kind": "fixed",
                     "fixed": {"from": "start", "seconds": frames / fps, "pictures": frames, "pace": "real-time"}},
        }
        with open(os.path.join(folder, "take-fixed.json"), "w", encoding="utf-8") as f:
            json.dump(info, f)
        with open(os.path.join(folder, "take-fixed.csv"), "w", encoding="utf-8", newline="") as f:
            f.write("frame,phase,x_m,y_m,z_m,heading_deg,pitch_deg,bank_deg,fov_rad\n")
            for n in range(frames):
                f.write(self.ROW % n)
        return os.path.join(folder, "take-fixed.json")

    def test_read_as_any_take(self):
        import tempfile

        with tempfile.TemporaryDirectory() as folder:
            take = M.Take(self._write(folder))
        self.assertEqual((take.fps, take.width, take.height, len(take.rows)), (12, 1920, 1080, 24))
        self.assertEqual([int(r["frame"]) for r in take.rows], list(range(24)))
        poses = {tuple(r[k] for k in ("x_m", "y_m", "z_m", "heading_deg", "pitch_deg", "bank_deg", "fov_rad")) for r in take.rows}
        self.assertEqual(len(poses), 1)  # one place, one look, one lens: keyed alike on every frame
        self.assertEqual({r["phase"] for r in take.rows}, {"move"})  # one marker on the timeline
        # One fov, so one lens for the whole take (not keyed): the .mp4's width at 0.85 rad up and down.
        lens = M.lens_mm(0.85, "vertical", take)
        self.assertAlmostEqual(lens, 18.0 / (M.math.tan(0.425) * 2560 / 1440 * 1920 / 2560), places=9)

    def test_the_path_is_not_read(self):
        import inspect

        # Whatever kind the take's path is, the camera is its lines: no branch on it.
        self.assertNotIn('"path"', inspect.getsource(M.import_take))
        self.assertNotIn('"kind"', inspect.getsource(M.import_take))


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
