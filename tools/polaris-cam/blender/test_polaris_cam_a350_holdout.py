# Unit tests for polaris_cam_a350_holdout.py's parts that need no Blender (and no aircraft).
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.
#
#   python -B tools/polaris-cam/blender/test_polaris_cam_a350_holdout.py
#
# Every package file here is made up in a temporary folder: no MSFS model is read.

import json
import math
import os
import shutil
import struct
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True  # no __pycache__ beside the script
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import numpy as np  # noqa: E402

import polaris_cam_a350_holdout as H  # noqa: E402


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


def gltf_file(folder, name, gltf, blob):
    """A .gltf and its .bin in folder; returns the .gltf's path."""
    gltf = dict(gltf, buffers=[{"byteLength": len(blob), "uri": name + ".bin"}])
    with open(os.path.join(folder, name + ".bin"), "wb") as f:
        f.write(blob)
    path = os.path.join(folder, name + ".gltf")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(gltf, f)
    return path


class Blob:
    """A .bin being written: each add() is a bufferView and an accessor."""

    def __init__(self):
        self.data = bytearray()
        self.views = []
        self.accessors = []

    def add(self, fmt, rows, type_, component, normalized=False, stride=None):
        while len(self.data) % 4:
            self.data += b"\0"
        offset = len(self.data)
        for row in rows:
            self.data += struct.pack("<" + fmt, *row)
            if stride:
                self.data += b"\0" * (stride - struct.calcsize("<" + fmt))
        view = {"buffer": 0, "byteOffset": offset, "byteLength": len(self.data) - offset}
        if stride:
            view["byteStride"] = stride
        self.views.append(view)
        accessor = {"bufferView": len(self.views) - 1, "componentType": component, "count": len(rows), "type": type_}
        if normalized:
            accessor["normalized"] = True
        if type_ == "VEC3" and component == 5126:
            accessor["min"] = [min(r[i] for r in rows) for i in range(3)]
            accessor["max"] = [max(r[i] for r in rows) for i in range(3)]
        self.accessors.append(accessor)
        return len(self.accessors) - 1


def column_major(m):
    return [m[r][c] for c in range(4) for r in range(4)]


def translation(x, y, z):
    m = [row[:] for row in H.IDENTITY]
    m[0][3], m[1][3], m[2][3] = x, y, z
    return m


class Cfg(unittest.TestCase):
    def test_sections_keys_comments_and_quotes(self):
        text = '[Models]\nexterior = "A350.xml" ; the outside\n// a whole comment\n[SIM_ATTACHMENT.0]\nAttach_To_Model = Exterior\nalias = "a;b"\n'
        sections = H.parse_cfg(text)
        self.assertEqual([name for name, _ in sections], ["MODELS", "SIM_ATTACHMENT.0"])
        self.assertEqual(sections[0][1]["exterior"], "A350.xml")
        self.assertEqual(sections[1][1]["attach_to_model"], "Exterior")
        self.assertEqual(sections[1][1]["alias"], "a;b")

    def test_last_value_wins(self):
        sections = H.parse_cfg("[WEIGHT_AND_BALANCE]\nreference_datum_position = 1,2,3\n") + H.parse_cfg("[weight_and_balance]\nreference_datum_position = 0,0,0\n")
        self.assertEqual(H.cfg_value(sections, "weight_and_balance", "REFERENCE_DATUM_POSITION"), "0,0,0")
        self.assertEqual(H.cfg_value(sections, "NOPE", "x", "d"), "d")


class Package(unittest.TestCase):
    """A made-up package laid out the way MSFS 2024's modular aircraft are."""

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="polaris_a350_test_")
        sim = os.path.join(self.root, "SimObjects")
        self.aircraft = os.path.join(sim, "Airplanes", "Jet")
        preset = os.path.join(self.aircraft, "presets", "vendor", "Jet_Default")
        write(os.path.join(preset, "model", "model.cfg"), "[models]\nexterior = Jet.xml\n")
        write(os.path.join(preset, "model", "Jet.xml"), '<ModelInfo><LODS><LOD minSize="0" ModelFile="..\\..\\..\\..\\common\\model\\Helper.gltf"/></LODS></ModelInfo>')
        write(os.path.join(preset, "config", "attached_objects.cfg"),
              "[SIM_ATTACHMENT.0]\nattachment_root = SimObjects\\Parts\\Body\nattachment_file = model\\Body.xml\nattach_to_model = Exterior\n"
              "[SIM_ATTACHMENT.1]\nattachment_root = SimObjects\\Parts\\Shadows\nattachment_file = model\\CastShadows.xml\nattach_to_model = Exterior\n"
              "[SIM_ATTACHMENT.2]\nattachment_root = SimObjects\\Parts\\Gone\n;attachment_file = model\\Gone.xml\nattach_to_model = Exterior\n")
        write(os.path.join(preset, "config", "flight_model.cfg"),
              "[CONTACT_POINTS]\nstatic_cg_height = 10\n"
              'point.0 = Name:"Nosewheel"#Properties:1,50,0,-10,1000,0,1.5,75,1,1.25,0.25,22,22,0,0,0,1\n'
              'point.1 = Name:"Left_main_gear"#Properties:1,-10,-12,-11,1500,1,2,0,1.5,1.3,0.4,22,22,2,0,0,2\n'
              'point.2 = Name:"Tail"#Properties:2,-60,0,0,1500,0,0,0,0,0,0,0,0,0,0,0,0\n')
        write(os.path.join(self.aircraft, "common", "config", "flight_model.cfg"), "[WEIGHT_AND_BALANCE]\nreference_datum_position = 1.5, -2, 3\n")
        write(os.path.join(self.aircraft, "common", "model", "Helper.gltf"), "{}")
        body = os.path.join(sim, "Parts", "Body")
        write(os.path.join(body, "model", "Body.xml"),
              '<ModelInfo><LODS><LOD minSize="10" ModelFile="Body_LOD01.gltf"/><LOD minSize="80" ModelFile="Body_LOD00.gltf"/></LODS></ModelInfo>')
        write(os.path.join(body, "config", "attached_objects.cfg"),
              "[SIM_ATTACHMENT.0]\nattachment_root = SimObjects\\Parts\\Wing\nattachment_file = model\\Wing.xml\nattach_to_model = Exterior\nattach_to_node = WING_ROOT\n")
        write(os.path.join(sim, "Parts", "Wing", "model", "Wing.xml"), '<ModelInfo><LODS><LOD minSize="0" ModelFile="Wing_LOD00.gltf"/></LODS></ModelInfo>')
        write(os.path.join(sim, "Parts", "Shadows", "model", "CastShadows.xml"), '<ModelInfo><LODS><LOD minSize="0" ModelFile="S.gltf"/></LODS></ModelInfo>')

    def tearDown(self):
        shutil.rmtree(self.root)

    def test_find_path_ignores_case_and_follows_dots(self):
        found = H.find_path(self.aircraft, "PRESETS", "Vendor", "jet_default", "Model", "..", "CONFIG", "flight_model.cfg")
        self.assertTrue(os.path.isfile(found), found)

    def test_lod_models_most_detailed_first(self):
        xml = os.path.join(self.root, "SimObjects", "Parts", "Body", "model", "Body.xml")
        self.assertEqual([os.path.basename(p) for p in H.lod_models(xml)], ["Body_LOD00.gltf", "Body_LOD01.gltf"])

    def test_resolve_exterior(self):
        parts, skipped = H.resolve_exterior(self.aircraft, "jet_default")
        self.assertEqual([p.name for p in parts], ["exterior", "Body", "Wing"])
        self.assertEqual(os.path.basename(parts[0].gltf), "Helper.gltf")
        self.assertEqual(os.path.basename(parts[1].gltf), "Body_LOD00.gltf")
        self.assertIs(parts[1].parent, parts[0])
        self.assertIsNone(parts[1].node)
        self.assertIs(parts[2].parent, parts[1])
        self.assertEqual(parts[2].node, "WING_ROOT")
        reasons = sorted(why for _, _, why in skipped)
        self.assertEqual(reasons, ["no attachment_file (commented out)", "shadow caster only"])
        parts, _ = H.resolve_exterior(self.aircraft, "Jet_Default", lod=1)
        self.assertEqual(os.path.basename(parts[1].gltf), "Body_LOD01.gltf")

    def test_datum_and_contact_points(self):
        self.assertEqual(H.reference_datum(self.aircraft, "Jet_Default"), (1.5, -2.0, 3.0))
        points = H.contact_points(self.aircraft, "Jet_Default")
        self.assertEqual(sorted(points), ["Left_main_gear", "Nosewheel"])  # class 1 only
        self.assertEqual(points["Left_main_gear"]["right"], -12.0)
        self.assertEqual(points["Left_main_gear"]["static_compression"], 1.5)
        self.assertEqual(points["Nosewheel"]["max_static_ratio"], 1.25)


class Axes(unittest.TestCase):
    def test_gltf_to_body(self):
        m = np.array(H.GLTF_TO_BODY)
        # glTF +X is the aircraft's left, +Z its nose, +Y up; the body frame is right, forward, up.
        np.testing.assert_allclose(m @ [1, 0, 0, 1], [-1, 0, 0, 1])
        np.testing.assert_allclose(m @ [0, 0, 1, 1], [0, 1, 0, 1])
        np.testing.assert_allclose(m @ [0, 1, 0, 1], [0, 0, 1, 1])
        self.assertAlmostEqual(np.linalg.det(m[:3, :3]), 1.0)  # a rotation, not a mirror

    def test_datum_matrix(self):
        m = np.array(H.datum_matrix((10.0, 0.0, 0.0)))  # the datum 10 ft ahead of the model origin
        np.testing.assert_allclose(m @ [0, 0, 0, 1], [0, -10 * H.FEET, 0, 1])
        np.testing.assert_allclose(np.array(H.datum_matrix((0, 0, 0))), np.eye(4))

    def test_importer_axes_round_trip(self):
        np.testing.assert_allclose(np.array(H.GLTF_TO_BLENDER) @ np.array(H.BLENDER_TO_GLTF), np.eye(4))
        np.testing.assert_allclose(np.array(H.GLTF_TO_BLENDER) @ [1, 2, 3, 1], [1, -3, 2, 1])


class Transforms(unittest.TestCase):
    def test_quaternion_and_world(self):
        q = (0.0, math.sin(math.pi / 4), 0.0, math.cos(math.pi / 4))  # 90 degrees about Y
        doc = {"nodes": [{"children": [1], "translation": [1, 0, 0], "rotation": list(q)}, {"translation": [0, 0, 2]}]}
        world = np.array(H.world_matrices(doc)[1])
        np.testing.assert_allclose(world @ [0, 0, 0, 1], [3, 0, 0, 1], atol=1e-9)
        posed = np.array(H.world_matrices(doc, {1: {"translation": (0, 0, 4)}})[1])
        np.testing.assert_allclose(posed @ [0, 0, 0, 1], [5, 0, 0, 1], atol=1e-9)

    def test_matrix_node(self):
        doc = {"nodes": [{"matrix": column_major(translation(1, 2, 3))}]}
        np.testing.assert_allclose(np.array(H.world_matrices(doc)[0]), np.array(translation(1, 2, 3)))

    def test_sample(self):
        self.assertEqual(H.sample([0, 1], [(0, 0, 0), (2, 4, 6)], 0.5, "translation"), (1, 2, 3))
        self.assertEqual(H.sample([0, 1], [(0, 0, 0), (2, 4, 6)], 5, "translation"), (2, 4, 6))
        self.assertEqual(H.sample([0, 1], [(0, 0, 0), (2, 4, 6)], 0.5, "translation", "STEP"), (0, 0, 0))
        # CUBICSPLINE: in-tangent, value, out-tangent per key; the values are used.
        self.assertEqual(H.sample([0, 1], [(9,), (0,), (9,), (9,), (4,), (9,)], 0.25, "weights", "CUBICSPLINE"), (1.0,))
        half = H.sample([0, 1], [(0, 0, 0, 1), (0, 0, 1, 0)], 0.5, "rotation")  # 0 -> 180 degrees about Z
        np.testing.assert_allclose(half, (0, 0, math.sqrt(0.5), math.sqrt(0.5)), atol=1e-9)

    def test_slerp_takes_the_short_way(self):
        out = H._slerp((0, 0, 0, 1), (0, 0, 0, -1), 0.5)  # the same rotation, sign flipped
        np.testing.assert_allclose(out, (0, 0, 0, 1), atol=1e-9)

    def test_solve_gear_key(self):
        lowest = lambda k: 1.0 - k / 100.0  # noqa: E731  (falls as the key rises)
        k, low, clamped = H.solve_gear_key(lowest, -0.6, 100, 200)
        self.assertAlmostEqual(k, 160, places=3)
        self.assertFalse(clamped)
        k, low, clamped = H.solve_gear_key(lowest, -5, 100, 200)
        self.assertEqual(k, 200)
        self.assertTrue(clamped)


class Skins(unittest.TestCase):
    def test_near_fraction(self):
        anchor = np.unique(H._voxel_keys(np.array([[0.0, 0.0, 0.0], [10.0, 0.0, 0.0]]), H.SPACE_VOXEL))
        points = np.array([[0.1, 0.1, 0.1], [0.5, 0.0, 0.0], [5.0, 0.0, 0.0], [10.2, 0.0, -0.2]])
        self.assertAlmostEqual(H.near_fraction(points, anchor), 0.75)
        self.assertEqual(H.near_fraction(points, np.zeros(0, dtype=np.int64)), 0.0)

    def test_choose_space(self):
        own, model, far = ("node", None, 1.0, 1.0), ("model", None, 0.5, 1.0), ("far", None, 0.2, 0.0)
        self.assertIs(H.choose_space([own, model, far]), model)  # far is off the static meshes
        self.assertIs(H.choose_space([("node", None, 0.6, 1.0), model]), model)
        self.assertEqual(H.choose_space([("node", None, 0.54, 1.0), model])[0], "node")  # within 5 cm: the node's own
        # On the static meshes but far worse at the joints than the nearest: the nearest.
        self.assertIs(H.choose_space([("node", None, 9.0, 0.0), ("on", None, 8.0, 1.0), far]), far)
        # Much nearer the static meshes: up to twice + 1 m at the joints is taken (a wing's fuel
        # jettison nozzle); a little nearer: only up to twice (its droop nose device).
        self.assertEqual(H.choose_space([("node", None, 9.0, 0.0), ("on", None, 5.4, 1.0), ("x", None, 2.3, 0.3)])[0], "on")
        self.assertEqual(H.choose_space([("node", None, 2.3, 0.0), ("on", None, 5.4, 0.36)])[0], "node")
        # Nothing near any static mesh: by the joints alone.
        self.assertIs(H.choose_space([("node", None, 4.0, 0.0), ("x", None, 1.0, 0.1)])[0], "x")


class Prepare(unittest.TestCase):
    """A small MSFS-flavoured glTF: what prepare_gltf() keeps, drops and mends."""

    def setUp(self):
        self.folder = tempfile.mkdtemp(prefix="polaris_a350_gltf_")
        b = Blob()
        square = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)]
        far = [(x + 5, y, z) for x, y, z in square]  # already in the model's space, its node at x = 5
        pos = b.add("3f", square, "VEC3", 5126, stride=16)  # interleaved, as MSFS does
        pos_far = b.add("3f", far, "VEC3", 5126)
        normal = b.add("4b", [(0, 0, 127, 0)] * 4, "VEC4", 5120, normalized=True)
        uv = b.add("2h", [(0, 0)] * 4, "VEC2", 5122)
        idx = b.add("H", [(0,), (1,), (2,), (0,), (2,), (3,)], "SCALAR", 5123)
        joints = b.add("4B", [(0, 0, 0, 0)] * 4, "VEC4", 5121)
        weights_one = b.add("f", [(1.0,)] * 4, "SCALAR", 5126)
        ibm = b.add("16f", [column_major(H.mat_mul([[1.0 if i == j else 0.0 for j in range(4)] for i in range(4)], translation(-5, 0, 0)))], "MAT4", 5126)
        # the joint (node 3) and the skinned node (node 4) both at x = 5: IBM = inv(joint) * node = identity... made
        # instead as MSFS writes it for a node-space mesh: inv(W joint) * W node.
        ibm_identity = b.add("16f", [column_major(H.IDENTITY)], "MAT4", 5126)
        times = b.add("f", [(0.0,), (100 / H.KEY_FPS,)], "SCALAR", 5126)
        moves = b.add("3f", [(0, 0, 0), (0, 10, 0)], "VEC3", 5126)
        self.doc = {
            "asset": {"version": "2.0", "generator": "test", "extensions": {"ASOBO_asset_optimized": {}}},
            "extensionsUsed": ["ASOBO_unique_id", "MSFT_texture_dds"],
            "extensionsRequired": ["MSFT_texture_dds"],
            "scene": 0, "scenes": [{"nodes": [0, 1, 2, 3, 4, 5]}],
            "nodes": [
                {"name": "BODY", "mesh": 0, "extensions": {"ASOBO_unique_id": {"id": "BODY"}}},
                {"name": "GSE_CHOCK_LEFT", "mesh": 0},
                {"name": "HITBOX_DOOR", "mesh": 1},
                {"name": "BONE", "translation": [5, 0, 0]},
                {"name": "MODEL_SPACE_SKINNED", "mesh": 2, "skin": 0, "translation": [5, 0, 0]},
                {"name": "MOVER", "mesh": 0},
            ],
            "meshes": [
                {"primitives": [{"attributes": {"POSITION": pos, "NORMAL": normal, "TEXCOORD_0": uv}, "indices": idx, "material": 0}]},
                {"primitives": [{"attributes": {"POSITION": pos}, "indices": idx, "material": 1}]},
                {"primitives": [{"attributes": {"POSITION": pos_far, "JOINTS_0": joints, "WEIGHTS_0": weights_one}, "indices": idx}]},
            ],
            "skins": [{"joints": [3], "inverseBindMatrices": ibm_identity}],
            "materials": [
                {"name": "paint", "extensions": {"ASOBO_material_detail_map": {}}},
                {"name": "click", "extensions": {"ASOBO_material_invisible": {}}},
            ],
            "textures": [{"source": 0, "extensions": {"MSFT_texture_dds": {"source": 0}}}],
            "images": [{"uri": "paint.dds"}],
            "animations": [{"name": "mover", "channels": [{"sampler": 0, "target": {"node": 5, "path": "translation"}}],
                            "samplers": [{"input": times, "output": moves}]}],
            "bufferViews": b.views, "accessors": b.accessors,
        }
        del ibm
        self.path = gltf_file(self.folder, "Part", self.doc, bytes(b.data))
        self.gltf = H.Gltf(self.path)

    def tearDown(self):
        self.gltf.close()
        shutil.rmtree(self.folder)

    def test_reading(self):
        np.testing.assert_allclose(self.gltf.array(0)[2], [1, 1, 0])  # through the stride
        self.assertAlmostEqual(self.gltf.accessor(2)[0][2], 1.0)  # normalized byte
        self.assertEqual(H.find_node(self.gltf.json, "BODY"), 0)

    def test_animation_pose(self):
        overrides, used = H.animation_pose(self.gltf, {"MOVER": 50})
        self.assertEqual(used, {"mover": 50})
        np.testing.assert_allclose(overrides[5]["translation"], (0, 5, 0))

    def test_skipped_nodes(self):
        skipped = H.skipped_nodes(self.gltf.json)
        self.assertEqual(sorted(skipped), [1, 2])
        self.assertEqual(sorted(H.skipped_nodes(self.gltf.json, chocks=True)), [2])

    def test_skipped_names(self):
        names = ["SKEL_PITOT_COVERS", "A35K_ENG_COVER_L", "A350_EXT_ENG_TR_Pins_Left", "NWS_Disconnect_PIN",
                 "GEAR_L_RETRACTION_ACTUATOR_PIN", "A350_EXT_Light_Tail_LED_Strobe_Cover_BLEND",
                 "A350_NLG_Intph_Panel_Apu_Shut_Off_Cover", "WING_Light_Snow", "Tire_BLURRED"]
        skipped = H.skipped_nodes({"nodes": [{"name": n} for n in names]})
        self.assertEqual(sorted(names[i] for i in skipped),
                         sorted(["SKEL_PITOT_COVERS", "A35K_ENG_COVER_L", "A350_EXT_ENG_TR_Pins_Left",
                                 "NWS_Disconnect_PIN", "WING_Light_Snow", "Tire_BLURRED"]))

    def test_skin_space_found(self):
        spaces = H.skin_spaces(self.gltf)
        self.assertEqual(list(spaces), [4])
        self.assertEqual(spaces[4]["space"], "model")  # glTF's reading would put it at x = 10..11
        inverse = H.inverse_binds(self.gltf, 4, spaces)[0]
        np.testing.assert_allclose(inverse, np.array(translation(-5, 0, 0)))
        points = H.mesh_points(self.gltf, {}, H.IDENTITY)
        skinned = next(p for node, _, _, p in points if node == 4)
        np.testing.assert_allclose(skinned[:, 0].min(), 5.0)

    def test_prepare(self):
        prepared, report = H.prepare_gltf(self.gltf, {5: {"translation": (0, 3, 0)}})
        self.assertNotIn("extensionsRequired", prepared)
        self.assertNotIn("extensionsUsed", prepared)
        self.assertEqual(report["extensions_required"], ["MSFT_texture_dds"])
        self.assertIn("ASOBO_material_invisible", report["extensions"])
        self.assertIn("ASOBO_unique_id", report["extensions"])
        for key in ("materials", "textures", "images", "animations"):
            self.assertNotIn(key, prepared)
        self.assertNotIn("extensions", json.dumps(prepared))
        # Only positions (and the skin's) are left, the packed ones counted.
        self.assertEqual(sorted(prepared["meshes"][0]["primitives"][0]["attributes"]), ["POSITION"])
        self.assertEqual(report["attributes_dropped"], {"NORMAL VEC4/BYTE": 1, "TEXCOORD_0 VEC2/SHORT": 1})
        # The click shape's primitive is gone, the chock's mesh too (no --chocks), the node posed.
        self.assertEqual(report["invisible_primitives"], 1)
        self.assertNotIn("mesh", prepared["nodes"][1])
        self.assertNotIn("mesh", prepared["nodes"][2])
        self.assertEqual(prepared["nodes"][5]["translation"], [0, 3, 0])
        # The buffer stays where it is; the widened weights and new inverse binds ride in a data: buffer.
        self.assertTrue(prepared["buffers"][0]["uri"].endswith("Part.bin"))
        self.assertTrue(os.path.isabs(prepared["buffers"][0]["uri"].replace("/", os.sep)) or ":" in prepared["buffers"][0]["uri"])
        self.assertTrue(prepared["buffers"][1]["uri"].startswith("data:application/octet-stream;base64,"))
        self.assertEqual(report["weights_widened"], 1)
        weights = prepared["accessors"][prepared["meshes"][2]["primitives"][0]["attributes"]["WEIGHTS_0"]]
        self.assertEqual((weights["type"], weights["componentType"]), ("VEC4", 5126))
        skin = prepared["skins"][prepared["nodes"][4]["skin"]]
        self.assertEqual(skin["joints"], [3])
        self.assertEqual(prepared["accessors"][skin["inverseBindMatrices"]]["type"], "MAT4")
        self.assertEqual(report["skin_spaces"]["MODEL_SPACE_SKINNED"]["space"], "model")
        # What is left is a glTF a reader takes: every accessor in range of its view.
        import base64
        extra = base64.b64decode(prepared["buffers"][1]["uri"].split(",", 1)[1])
        for a in prepared["accessors"]:
            view = prepared["bufferViews"][a["bufferView"]]
            size = H.WIDTH[a["type"]] * struct.calcsize(H.COMPONENTS[a["componentType"]])
            stride = view.get("byteStride", size)
            self.assertLessEqual(a.get("byteOffset", 0) + stride * (a["count"] - 1) + size, view["byteLength"])
            if view["buffer"] == 1:
                self.assertLessEqual(view["byteOffset"] + view["byteLength"], len(extra))


class Slices(unittest.TestCase):
    """Two primitives sharing one vertex and one index accessor, each drawing its slice
    (extras.ASOBO_primitive), as MSFS's optimised glTF does."""

    def setUp(self):
        self.folder = tempfile.mkdtemp(prefix="polaris_a350_slices_")
        b = Blob()
        low = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)]
        high = [(x, y, 2) for x, y, _ in low]
        pos = b.add("3f", low + high, "VEC3", 5126, stride=16)
        idx = b.add("H", [(0,), (1,), (2,), (0,), (2,), (3,)] * 2, "SCALAR", 5123)  # each slice's own 0..3
        first = {"PrimitiveCount": 2, "VertexCount": 4, "VertexType": "VTX"}
        second = {"BaseVertexIndex": 4, "StartIndex": 6, "PrimitiveCount": 2, "VertexCount": 4, "VertexType": "VTX"}
        doc = {
            "asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": [0]}], "nodes": [{"name": "SKIN", "mesh": 0}],
            "meshes": [{"primitives": [
                {"attributes": {"POSITION": pos}, "indices": idx, "extras": {"ASOBO_primitive": first}},
                {"attributes": {"POSITION": pos}, "indices": idx, "extras": {"ASOBO_primitive": second}},
                {"attributes": {"POSITION": pos}, "indices": idx, "extras": {"ASOBO_primitive": dict(second, VertexCount=9)}},
            ]}],
            "bufferViews": b.views, "accessors": b.accessors,
        }
        self.gltf = H.Gltf(gltf_file(self.folder, "Sliced", doc, bytes(b.data)))

    def tearDown(self):
        self.gltf.close()
        shutil.rmtree(self.folder)

    def test_range(self):
        primitives = self.gltf.json["meshes"][0]["primitives"]
        self.assertEqual(H.primitive_range(self.gltf.json, primitives[0]), (0, 4, 0, 6))
        self.assertEqual(H.primitive_range(self.gltf.json, primitives[1]), (4, 4, 6, 6))
        self.assertEqual(H.primitive_range(self.gltf.json, primitives[2]), (0, 8, 0, 12))  # past the end: the whole
        np.testing.assert_allclose(H.primitive_attribute(self.gltf, primitives[1], "POSITION")[:, 2], 2.0)
        self.assertEqual(H.primitive_indices(self.gltf, primitives[1]).tolist(), [0, 1, 2, 0, 2, 3])

    def test_points_and_prepare(self):
        points = [p for _, _, _, p in H.mesh_points(self.gltf, {}, H.IDENTITY)]
        self.assertEqual(sorted(float(p[:, 2].mean()) for p in points[:2]), [0.0, 2.0])  # not the low one twice
        prepared, report = H.prepare_gltf(self.gltf)
        self.assertEqual(report["primitive_slices"], 2)
        path = os.path.join(self.folder, "prepared.gltf")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(prepared, f)
        out = H.Gltf(path)
        try:
            second = out.json["meshes"][0]["primitives"][1]
            self.assertEqual(out.json["accessors"][second["attributes"]["POSITION"]]["count"], 4)
            np.testing.assert_allclose(out.array(second["attributes"]["POSITION"])[:, 2], 2.0)
            self.assertEqual(out.json["accessors"][second["attributes"]["POSITION"]]["min"], [0.0, 0.0, 2.0])
            self.assertEqual(out.array(second["indices"]).ravel().tolist(), [0, 1, 2, 0, 2, 3])
            # The first slice keeps its accessors' start; the whole one is left as it was.
            first = out.json["meshes"][0]["primitives"][0]
            np.testing.assert_allclose(out.array(first["attributes"]["POSITION"])[:, 2], 0.0)
            self.assertEqual(out.json["meshes"][0]["primitives"][2]["attributes"]["POSITION"], 0)
        finally:
            out.close()


if __name__ == "__main__":
    unittest.main()
