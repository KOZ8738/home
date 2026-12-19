# Unit tests for polaris_cam_a350_holdout.py's parts that need no Blender (and no aircraft).
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.
#
#   python -B tools/polaris-cam/blender/test_polaris_cam_a350_holdout.py
#
# Every package file here is made up in a temporary folder: no MSFS model is read.

import base64
import contextlib
import io
import json
import math
import os
import shutil
import struct
import sys
import tempfile
import unittest
import urllib.parse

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
        # Their roles by their names; no point for the right main gear.
        self.assertEqual(points["Nosewheel"]["role"], "nose")
        self.assertEqual(points["Left_main_gear"]["role"], "left")
        self.assertIsNone(H.gear_contact(points, "right"))

    def flight_models(self, common, preset):
        for folder, text in ((os.path.join(self.aircraft, "common", "config"), common),
                             (os.path.join(self.aircraft, "presets", "vendor", "Jet_Default", "config"), preset)):
            path = os.path.join(folder, "flight_model.cfg")
            if text is not None:
                write(path, text)
            elif os.path.exists(path):
                os.remove(path)

    def test_contact_points_common_then_preset(self):
        self.flight_models(
            "[CONTACT_POINTS]\nstatic_cg_height = 12\n"
            'point.0 = Name:"Nose"#Properties:1,40,0,-9,1000,0,1.5,75,1,1.25,0.25,22,22,0,0,0,1\n'
            'point.1 = Name:"Left"#Properties:1,-5,-10,-10,1500,1,2,0,1.5,1.3,0.4,22,22,2,0,0,2\n'
            'point.2 = Name:"Right"#Properties:1,-5,10,-10,1500,1,2,0,1.5,1.3,0.4,22,22,3,0,0,2\n',
            # The preset's point.1 over common's; its points 0 and 2 are common's.
            "[CONTACT_POINTS]\n"
            'point.1 = Name:"Left_main_gear"#Properties:1,-6,-11,-10.5,1500,1,2,0,1.6,1.3,0.4,22,22,2,0,0,2\n')
        points = H.contact_points(self.aircraft, "Jet_Default")
        self.assertEqual(sorted(points), ["Left_main_gear", "Nose", "Right"])
        self.assertEqual(points["Left_main_gear"]["right"], -11.0)
        self.assertEqual(points["Left_main_gear"]["static_compression"], 1.6)
        self.assertEqual({side: H.gear_contact(points, side)["key"] for side in H.GEAR_SIDES},
                         {"nose": "point.0", "left": "point.1", "right": "point.2"})
        self.assertEqual(H.static_cg_height(self.aircraft, "Jet_Default"), 12.0)  # common's: the preset has none

    def test_contact_points_without_names(self):
        # The older form: no Name:, the points' places say which gear is which (the nose the most
        # forward, the mains the outermost each side; the centre gear none of them).
        self.flight_models(
            "[CONTACT_POINTS]\n"
            "point.0 = 1, -4, 10.5, -10, 1500, 1, 2, 0, 1.5, 1.3, 0.4, 22, 22, 3, 0, 0, 2\n"
            "point.1 = 1, 42, 0, -9, 1000, 0, 1.5, 75, 1, 1.25, 0.25, 22, 22, 0, 0, 0, 1\n"
            "point.2 = 1, -4, -10.5, -10, 1500, 1, 2, 0, 1.5, 1.3, 0.4, 22, 22, 2, 0, 0, 2\n"
            "point.3 = 1, -8, 0, -10, 1500, 1, 2, 0, 1.5, 1.3, 0.4, 22, 22, 4, 0, 0, 2\n"
            "point.4 = 2, -60, 0, 0, 1500, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0\n"
            "point.5 = 1, -4, 5, -10, 1500, 1, 2, 0, 1.5, 1.3, 0.4, 22, 22, 5, 0, 0, 2\n",
            "[CONTACT_POINTS]\nstatic_cg_height = 15 ; the preset's\n")
        points = H.contact_points(self.aircraft, "Jet_Default")
        self.assertEqual(sorted(points), ["point.0", "point.1", "point.2", "point.3", "point.5"])  # class 1 only
        self.assertEqual({side: H.gear_contact(points, side)["key"] for side in H.GEAR_SIDES},
                         {"nose": "point.1", "left": "point.2", "right": "point.0"})
        self.assertNotIn("role", points["point.3"])  # the centre gear
        self.assertNotIn("role", points["point.5"])  # an inner one
        self.assertEqual(H.static_cg_height(self.aircraft, "Jet_Default"), 15.0)  # the preset's over common's
        self.flight_models(None, None)
        self.assertEqual(H.contact_points(self.aircraft, "Jet_Default"), {})
        self.assertIsNone(H.static_cg_height(self.aircraft, "Jet_Default"))  # build_holdout() warns, gear extended

    def test_exterior_without_lods(self):
        write(os.path.join(self.aircraft, "presets", "vendor", "Jet_Default", "model", "Jet.xml"), "<ModelInfo><LODS/></ModelInfo>")
        with self.assertRaisesRegex(ValueError, r"Jet\.xml.*no <LODS>/<LOD"):
            H.resolve_exterior(self.aircraft, "Jet_Default")

    def test_attachment_on_a_node_and_what_it_plays(self):
        # As the A350 V2's Part_Exterior_A350_Attachments (its refuel panel's switches, hung on the
        # fuselage's AP_A35K_FUEL_PANEL): a part like any other, its compiled behaviours read.
        sim = os.path.join(self.root, "SimObjects")
        write(os.path.join(sim, "Parts", "Body", "config", "attached_objects.cfg"),
              "[SIM_ATTACHMENT.0]\nattachment_root = SimObjects\\Parts\\Wing\nattachment_file = model\\Wing.xml\nattach_to_model = Exterior\nattach_to_node = WING_ROOT\n"
              "[SIM_ATTACHMENT.1]\nattachment_root = SimObjects\\Parts\\Part_Exterior_Jet_Attachments\nattachment_file = model/Fuel_Panel.xml\n"
              "attach_to_model = exterior\nattach_to_node = AP_FUEL_PANEL\nattach_to_model_minsize = 1\nalways_execute_associate_js = 1\n"
              "always_execute_model_behavior = 1\nalias = Jet_Fuel_Panel\n")
        panel = os.path.join(sim, "Parts", "Part_Exterior_Jet_Attachments", "model")
        write(os.path.join(panel, "Fuel_Panel.xml"),
              '<ModelInfo><LODS><LOD minSize="1.1" ModelFile="Fuel_Panel_LOD00.gltf"/><LOD minSize="1" ModelFile="../../LODFriend.gltf"/></LODS>'
              '<Behaviors Compiled="True" Version="1" Revision="2"><IncludeBase RelativeFile="Fuel_Panel.behavior.xml"/></Behaviors></ModelInfo>')
        write(os.path.join(panel, "Fuel_Panel.behavior.xml"),
              '<ModelBehaviors Compiled="True"><Animation OwnerID="1" Name="FUEL_PANEL_L" Length="100"><Parameter>'
              '<Code StringID="1"/></Parameter></Animation><Strings Count="1"><1>(L:X) 100 *</1></Strings></ModelBehaviors>')
        parts, _ = H.resolve_exterior(self.aircraft, "Jet_Default")
        panel_part = parts[-1]
        self.assertEqual((panel_part.name, panel_part.parent.name, panel_part.node), ("Fuel_Panel", "Body", "AP_FUEL_PANEL"))
        self.assertEqual(os.path.basename(panel_part.gltf), "Fuel_Panel_LOD00.gltf")
        self.assertEqual(panel_part.played, {"fuel_panel_l"})
        self.assertIsNone(parts[1].played)  # Body.xml has no behaviours: not known


class Behaviors(unittest.TestCase):
    """behavior_animations(): which animations MSFS plays, from compiled behaviours only."""

    def setUp(self):
        self.folder = tempfile.mkdtemp(prefix="polaris_a350_behavior_")

    def tearDown(self):
        shutil.rmtree(self.folder)

    def model(self, behaviors, files=None):
        for name, text in (files or {}).items():
            write(os.path.join(self.folder, name), text)
        path = os.path.join(self.folder, "Model.xml")
        write(path, '<?xml version="1.0" encoding="utf-8"?>\n<ModelInfo><LODS><LOD minSize="0" ModelFile="M.gltf"/></LODS>%s</ModelInfo>' % behaviors)
        return H.behavior_animations(path)

    # As the A350 V2's: node names as element names (some starting with a digit), the code as
    # <Strings> named by their numbers; neither is XML.
    COMPILED = ('<?xml version="1.0" encoding="utf-8"?>\n<ModelBehaviors Compiled="True" Version="2" Revision="1">\n'
                '<Components Count="1"><Component ID="GEAR_L"><Animations Count="2"/><PartIDs Count="1"><900_DOOR_HANDLE/></PartIDs>'
                '</Component></Components>\n<Animations Count="2">\n'
                '<Animation OwnerID="1" Name="GEAR_1_DEPLOY" Guid="{60CE3700}" Length="100.000000" Autoplay="True" Type="Sim">'
                '<Parameter><Code StringID="7091530237880561797"/></Parameter></Animation>\n'
                '<Animation OwnerID="1" Name="GEAR_1_COMPRESSION" Length="100.000000"><Parameter><Code StringID="693391646846727608"/></Parameter></Animation>\n'
                '<!-- <Animation OwnerID="1" Name="COMMENTED_OUT" Length="1"/> -->\n</Animations>\n'
                '<Strings Count="2"><7091530237880561797>(L:INI_GEAR1_POSITION, Number) 2 *</7091530237880561797>'
                '<693391646846727608>(A:CONTACT POINT COMPRESSION:1, percent)</693391646846727608></Strings>\n</ModelBehaviors>')

    def test_compiled(self):
        self.assertEqual(self.model('<Behaviors Compiled="True"><IncludeBase RelativeFile="Gear.behavior.xml"/></Behaviors>', {"Gear.behavior.xml": self.COMPILED}),
                         {"gear_1_deploy", "gear_1_compression"})
        # Included from an included file, from its own folder.
        self.assertEqual(self.model('<Behaviors Compiled="True"><Include RelativeFile="sub/Top.behavior.xml"/></Behaviors>', {
            "sub/Top.behavior.xml": '<ModelBehaviors Compiled="True"><IncludeBase RelativeFile="Gear.behavior.xml"/>'
                                    '<Animation Name="Rudder" Length="100"/></ModelBehaviors>',
            "sub/Gear.behavior.xml": self.COMPILED}), {"rudder", "gear_1_deploy", "gear_1_compression"})

    def test_not_known(self):
        include = '<Behaviors Compiled="True"><IncludeBase RelativeFile="B.behavior.xml"/></Behaviors>'
        self.assertIsNone(self.model(""))  # no behaviours
        self.assertIsNone(self.model(include))  # the file is not there
        self.assertIsNone(self.model('<Behaviors><IncludeBase RelativeFile="B.behavior.xml"/></Behaviors>', {"B.behavior.xml": self.COMPILED}))
        self.assertIsNone(self.model(include, {"B.behavior.xml": self.COMPILED.replace('Compiled="True" ', "")}))  # not compiled
        self.assertIsNone(self.model(include, {"B.behavior.xml": '<ModelBehaviors Compiled="True"><UseTemplate Name="ASOBO_GEAR"/>'
                                                                 '<Animation Name="A" Length="1"/></ModelBehaviors>'}))  # a template
        self.assertIsNone(self.model('<Behaviors Compiled="True"><Include ModelBehaviorFile="Asobo\\Common.xml"/></Behaviors>'))
        self.assertIsNone(self.model(include, {"B.behavior.xml": '<ModelBehaviors Compiled="True"><Animations Count="0"/></ModelBehaviors>'}))

    def test_posed_animations(self):
        names = ["Gear_1", "GEAR_1_DEPLOY", "GEAR_1_COMPRESSION", "Brake_Fans", "Gear_0"]
        self.assertEqual(H.posed_animations(names, {"gear_1_deploy", "gear_1_compression", "brake_fans", "elsewhere"}),
                         {"gear_1_deploy", "gear_1_compression", "brake_fans"})
        # Not known: all, but the single clip where the two that replaced it are there too.
        self.assertEqual(H.posed_animations(names, None), {"gear_1_deploy", "gear_1_compression", "brake_fans", "gear_0"})
        self.assertEqual(H.posed_animations(["Gear_1", "GEAR_1_DEPLOY"], None), {"gear_1", "gear_1_deploy"})

    def test_gear_clip_keys(self):
        # The A350 V2's codes: Gear_1 (L:INI_GEAR1_POSITION) (A:CONTACT POINT COMPRESSION:1, percent)
        # 2 / + 2 * over 200; Gear_1_Deploy (L:INI_GEAR1_POSITION) 2 * and Gear_1_Compression the
        # compression, each over 100.
        self.assertEqual(H.gear_clip_keys("Gear_1", 162.5), {"gear_1": 162.5, "gear_1_deploy": "100%", "gear_1_compression": "62.5%"})
        self.assertEqual(H.gear_clip_keys("gear_2", 40), {"gear_2": 40.0, "gear_2_deploy": "40%", "gear_2_compression": "0%"})
        self.assertEqual(H.gear_clip_keys("gear_0", 250)["gear_0_compression"], "100%")
        keys = {"gear_1": (162.5, "ground: ..."), "gear_1_compression": ("10%", "given (--pose Gear_1_Compression=10%)")}
        H.with_gear_clips(keys)
        self.assertEqual(keys["gear_1_deploy"], ("100%", "as gear_1 = 162.5"))
        self.assertEqual(keys["gear_1_compression"][0], "10%")  # one already there kept
        self.assertNotIn("gear_0_deploy", keys)  # no key for the nose gear: nothing made up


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

    def test_datum_warnings(self):
        self.assertEqual(H.datum_warnings((0.0, 0.0, 0.0)), [])  # the A350's: checked
        warnings = H.datum_warnings((10.0, 0.0, -1.5))
        self.assertEqual(len(warnings), 1)
        self.assertIn("10, 0, -1.5", warnings[0])
        self.assertIn("sign", warnings[0])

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
        # No tyres (no lowest point): an error, not a key half way.
        with self.assertRaises(ValueError):
            H.solve_gear_key(lambda k: float("nan"), -0.6, 100, 200)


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
        np.testing.assert_array_equal(self.gltf.array(2, 1, 2), self.gltf.array(2)[1:3])  # a slice of it, normalized too
        self.assertEqual(H.find_node(self.gltf.json, "BODY"), 0)

    def test_animation_pose(self):
        overrides, used = H.animation_pose(self.gltf, {"MOVER": 50})
        self.assertEqual(used, {"mover": 50})
        np.testing.assert_allclose(overrides[5]["translation"], (0, 5, 0))
        # Past the clip's end: its end.
        np.testing.assert_allclose(H.animation_pose(self.gltf, {"mover": 250})[0][5]["translation"], (0, 10, 0))

    def test_animation_pose_share_of_the_clip(self):
        # As MSFS reads a behaviour's code over the animation's Length: "N%" of this clip (100 keys long).
        overrides, used = H.animation_pose(self.gltf, {"mover": "25%"})
        self.assertEqual(used, {"mover": "25%"})
        np.testing.assert_allclose(overrides[5]["translation"], (0, 2.5, 0), atol=1e-6)
        np.testing.assert_allclose(H.animation_pose(self.gltf, {"mover": "100%"})[0][5]["translation"], (0, 10, 0))
        np.testing.assert_allclose(H.animation_pose(self.gltf, {"mover": "0%"})[0][5]["translation"], (0, 0, 0))
        self.assertEqual((H.clip_share("50%"), H.clip_share(" 12.5 % "), H.clip_share(50.0)), (0.5, 0.125, None))

    def test_animation_pose_only_what_is_played(self):
        # A clip no behaviour plays is left as exported, whatever key it is given.
        self.assertEqual(H.animation_pose(self.gltf, {"mover": 50}, played={"something_else"}), ({}, {}))
        self.assertEqual(H.animation_pose(self.gltf, {"mover": 50}, played={"mover"})[1], {"mover": 50})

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
        extra = base64.b64decode(prepared["buffers"][1]["uri"].split(",", 1)[1])
        for a in prepared["accessors"]:
            view = prepared["bufferViews"][a["bufferView"]]
            size = H.WIDTH[a["type"]] * struct.calcsize(H.COMPONENTS[a["componentType"]])
            stride = view.get("byteStride", size)
            self.assertLessEqual(a.get("byteOffset", 0) + stride * (a["count"] - 1) + size, view["byteLength"])
            if view["buffer"] == 1:
                self.assertLessEqual(view["byteOffset"] + view["byteLength"], len(extra))

    def test_no_propeller_no_fan_disc(self):
        # No material is a Propeller one: nothing added, every node and mesh as it was.
        prepared, report = H.prepare_gltf(self.gltf, {5: {"translation": (0, 3, 0)}})
        self.assertEqual(H.propeller_materials(self.gltf.json), set())
        self.assertEqual((report["fan_discs"], report["fan_disc_problems"]), ([], []))
        self.assertEqual([n.get("name") for n in prepared["nodes"]], [n["name"] for n in self.doc["nodes"]])
        self.assertEqual(len(prepared["meshes"]), len(self.doc["meshes"]))
        self.assertFalse(any("children" in n for n in prepared["nodes"]))
        self.assertFalse([name for _, name, _, _ in H.mesh_points(self.gltf, {}, H.IDENTITY) if "fan disc" in name])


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

    def test_slice_problems(self):
        primitives = self.gltf.json["meshes"][0]["primitives"]
        self.assertEqual(H.primitive_slice(self.gltf.json, primitives[1]), ((4, 4, 6, 6), None))
        whole, problem = H.primitive_slice(self.gltf.json, primitives[2])
        self.assertEqual(whole, (0, 8, 0, 12))
        self.assertIn("vertices 4 .. 13 past the accessor's 8", problem)
        bad = dict(primitives[1], extras={"ASOBO_primitive": {"BaseVertexIndex": "x", "PrimitiveCount": 2}})
        self.assertIn("not numbers", H.primitive_slice(self.gltf.json, bad)[1])
        far = dict(primitives[1], extras={"ASOBO_primitive": {"StartIndex": 9, "PrimitiveCount": 2, "VertexCount": 4}})
        self.assertIn("indices 9 .. 15 past the accessor's 12", H.primitive_slice(self.gltf.json, far)[1])
        plain = {"attributes": {"POSITION": 0}, "indices": 1}  # no slice at all: the whole, nothing wrong
        self.assertEqual(H.primitive_slice(self.gltf.json, plain), ((0, 8, 0, 12), None))

    def test_slice_fallback_warned(self):
        _, report = H.prepare_gltf(self.gltf)
        self.assertEqual(len(report["slice_fallbacks"]), 1)
        self.assertIn("primitive 2", report["slice_fallbacks"][0])
        warnings = H.prepare_warnings("Sliced", report)
        self.assertEqual(len(warnings), 1)
        self.assertIn("Sliced: 1 primitive(s)", warnings[0])
        self.assertIn("read whole", warnings[0])
        self.assertEqual(H.prepare_warnings("Sliced", dict(report, slice_fallbacks=[])), [])

    def test_array_slice_reads_only_the_slice(self):
        # The same values as the whole accessor sliced, through its stride, for every slice.
        position, indices = 0, 1
        whole = self.gltf.array(position)
        for first, count in ((0, 8), (0, 4), (4, 4), (3, 2), (7, 1), (8, 0)):
            np.testing.assert_array_equal(self.gltf.array(position, first, count), whole[first:first + count])
        np.testing.assert_array_equal(self.gltf.array(indices, 6, 6), self.gltf.array(indices)[6:12])
        np.testing.assert_array_equal(self.gltf.array(position, 5), whole[5:])
        for first, count in ((-1, 2), (7, 2), (0, 9)):
            with self.assertRaises(ValueError):
                self.gltf.array(position, first, count)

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


FAN_NODES = ("ENGINE", "SKEL_ROT", "A35K_EXT_ENG_Spinner", "A35K_EXT_ENG_Spinner_LOW", "PROP_BLURRED", "NACELLE")


def fan_gltf(folder, name, x=0.0, radius=1.5, code="Propeller", skinned=False):
    """An engine as the A350's: its fan's blades a mesh whose material's code is code
    (extras.ASOBO_material_code), with a _LOW twin (another such material, the same blades) and a
    spinning-blur stand-in (left out by its name); a nacelle ring (a plain material) and a panel
    coded Windshield (neither a Propeller one). The engine node is at (x, 1, 2); the fan hangs
    under SKEL_ROT, turned 180 degrees about X as the A350's (its blades' +Z aft). Eight blades,
    each a quad from 0.4 m to radius out: the root from 0.5 (its leading edge) to 0 (its trailing
    edge, the rearmost) ahead of the engine node, the tip from 0.45 to 0.25; and the spinner's nose,
    0.7 ahead, 0.05 round. So the fan's axis is glTF Z through (x, 1), its tips' trailing edge at z 2.25."""
    b = Blob()
    blades = []
    for k in range(8):
        turn = 2 * math.pi * k / 8 + 0.3
        c, s = math.cos(turn), math.sin(turn)
        blades += [(0.4 * c, 0.4 * s, -0.5), (0.4 * c, 0.4 * s, 0.0), (radius * c, radius * s, -0.25), (radius * c, radius * s, -0.45)]
    nose = [(0.05, 0.0, -0.7), (0.0, 0.05, -0.7), (-0.05, 0.0, -0.7), (0.0, -0.05, -0.7)]
    pos = b.add("3f", blades + nose, "VEC3", 5126)
    idx = b.add("H", [(i,) for k in range(9) for i in (4 * k, 4 * k + 1, 4 * k + 2, 4 * k, 4 * k + 2, 4 * k + 3)], "SCALAR", 5123)
    turn = [2 * math.pi * k / 16 for k in range(16)]
    ring = b.add("3f", [(2.0 * math.cos(t), 2.0 * math.sin(t), z) for t in turn for z in (-1.0, 1.0)], "VEC3", 5126)
    ring_idx = b.add("H", [(i % 32,) for k in range(16) for i in (2 * k, 2 * k + 1, 2 * k + 3, 2 * k, 2 * k + 3, 2 * k + 2)], "SCALAR", 5123)
    nodes = [
        {"name": FAN_NODES[0], "translation": [x, 1, 2], "children": [1, 5]},
        {"name": FAN_NODES[1], "rotation": [1, 0, 0, 0], "children": [2, 3, 4]},
        {"name": FAN_NODES[2], "mesh": 0},
        {"name": FAN_NODES[3], "mesh": 1},
        {"name": FAN_NODES[4], "mesh": 0},
        {"name": FAN_NODES[5], "mesh": 2},
    ]
    doc = {
        "asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": [0]}], "nodes": nodes,
        "meshes": [
            {"primitives": [{"attributes": {"POSITION": pos}, "indices": idx, "material": 0}]},
            {"primitives": [{"attributes": {"POSITION": pos}, "indices": idx, "material": 2}]},
            {"primitives": [{"attributes": {"POSITION": ring}, "indices": ring_idx, "material": 1},
                            {"attributes": {"POSITION": pos}, "indices": idx, "material": 3}]},
        ],
        "materials": [
            {"name": "A35K_Blades", "extensions": {"ASOBO_material_emissive": {}}, "extras": {"ASOBO_material_code": code}},
            {"name": "Nacelle_Paint"},
            {"name": "A35K_Blades_DARK", "extensions": {"ASOBO_material_shadow_options": {"noCastShadow": True}},
             "extras": {"ASOBO_material_code": code}},
            {"name": "Glass", "extras": {"ASOBO_material_code": "Windshield"}},
        ],
        "bufferViews": b.views, "accessors": b.accessors,
    }
    if skinned:
        nodes[2]["skin"] = 0
        doc["skins"] = [{"joints": [1]}]
    return gltf_file(folder, name, doc, bytes(b.data))


class FanDiscs(unittest.TestCase):
    """fan_discs(): a solid disc in each fan whose blades MSFS draws spinning (a Propeller material),
    nothing anywhere else; prepare_gltf() and mesh_points() give Blender and the importer check the same."""

    def setUp(self):
        self.folder = tempfile.mkdtemp(prefix="polaris_a350_fan_")
        self.gltfs = {side: H.Gltf(fan_gltf(self.folder, "A350_Engine_RR_" + side, x)) for side, x in (("L", 0.02), ("R", -0.02))}

    def tearDown(self):
        for g in self.gltfs.values():
            g.close()
        shutil.rmtree(self.folder)

    def other(self, name, **kwargs):
        self.gltfs[name] = H.Gltf(fan_gltf(self.folder, name, **kwargs))  # closed in tearDown(), before its folder goes
        return self.gltfs[name]

    def ring(self, points, centre, axis=(0.0, 0.0, 1.0)):
        """The rim's distances from centre and along axis from it."""
        off = np.asarray(points)[1:] - np.asarray(centre)
        along = off @ np.asarray(axis)
        return np.linalg.norm(off - np.outer(along, axis), axis=1), along

    def test_propeller_materials(self):
        self.assertEqual(H.propeller_materials(self.gltfs["L"].json), {0, 2})  # not the nacelle's, not the glass (Windshield)
        doc = {"materials": [{"extras": {"ASOBO_material_code": " PROPELLER "}}, {"extras": {"ASOBO_material_code": 7}}, {}, {"extras": None}]}
        self.assertEqual(H.propeller_materials(doc), {0})

    def test_one_disc_in_each_engine(self):
        for side, x in (("L", 0.02), ("R", -0.02)):
            g = self.gltfs[side]
            discs, problems = H.fan_discs(g)
            self.assertEqual(problems, [])
            self.assertEqual(len(discs), 1, side)  # the fan and its _LOW twin are one fan; the blur stand-in is left out
            disc = discs[0]
            self.assertEqual((disc["node"], disc["name"]), (2, "A35K_EXT_ENG_Spinner"))
            self.assertEqual(disc["same_fan"], ["A35K_EXT_ENG_Spinner_LOW"])
            # On the fan's axis, in the plane of its tips' trailing edge (not the roots', 0.25 m further aft,
            # nor the spinner's nose ahead), towards the nose.
            np.testing.assert_allclose(disc["centre"], (x, 1.0, 2.25), atol=1e-9)
            np.testing.assert_allclose(disc["axis"], (0.0, 0.0, 1.0), atol=1e-9)
            self.assertEqual(disc["radius"], H.FAN_DISC_RADIUS)
            self.assertAlmostEqual(disc["blades"], 1.5, places=6)
            # Its centre and FAN_DISC_SEGMENTS rim points at 1.50 m, in that plane, in the model once the node's world is applied.
            self.assertEqual(np.shape(disc["local"]), (1 + H.FAN_DISC_SEGMENTS, 3))
            m = np.array(g.rest_world()[2])
            model = disc["local"] @ m[:3, :3].T + m[:3, 3]
            np.testing.assert_allclose(model[0], (x, 1.0, 2.25), atol=1e-9)
            reach, along = self.ring(model, model[0])
            np.testing.assert_allclose(reach, 1.50, atol=1e-9)
            np.testing.assert_allclose(along, 0.0, atol=1e-9)
            # FAN_DISC_SEGMENTS triangles from the centre round the rim, no gap, each facing aft.
            triangles = np.asarray(disc["triangles"])
            self.assertEqual(triangles.shape, (H.FAN_DISC_SEGMENTS, 3))
            self.assertTrue((triangles[:, 0] == 0).all())
            self.assertEqual(sorted(triangles[:, 2].tolist()), list(range(1, 1 + H.FAN_DISC_SEGMENTS)))
            normals = np.cross(model[triangles[:, 1]] - model[triangles[:, 0]], model[triangles[:, 2]] - model[triangles[:, 0]])
            self.assertTrue((normals[:, 2] < 0).all())
            area = 0.5 * np.linalg.norm(normals, axis=1).sum()
            self.assertAlmostEqual(area, H.FAN_DISC_SEGMENTS / 2 * 1.5 ** 2 * math.sin(2 * math.pi / H.FAN_DISC_SEGMENTS), places=9)
            self.assertGreater(area, 0.999 * math.pi * 1.5 ** 2)

    def test_left_and_right_in_the_aircraft(self):
        # Each engine's model put in the reference point's axes (right, forward, up), as build_holdout() does.
        for side, x, offset in (("L", 0.02, -10.0), ("R", -0.02, 10.0)):
            place = H.mat_mul(translation(offset, 3.0, -2.0), H.GLTF_TO_BODY)
            points = H.mesh_points(self.gltfs[side], {}, place)
            discs = [(node, p) for node, name, material, p in points if name == "Polaris fan disc (A35K_EXT_ENG_Spinner)"]
            self.assertEqual(len(discs), 1, side)
            node, disc = discs[0]
            self.assertEqual(node, 2)
            np.testing.assert_allclose(disc[0], (-x + offset, 2.25 + 3.0, 1.0 - 2.0), atol=1e-9)  # glTF (x, y, z) is (-x, z, y)
            self.assertEqual(disc[0][0] < 0, side == "L")  # the left engine's on the left, the right's on the right
            reach, along = self.ring(disc, disc[0], (0.0, 1.0, 0.0))
            np.testing.assert_allclose(reach, 1.50, atol=1e-9)
            np.testing.assert_allclose(along, 0.0, atol=1e-9)
            # Nothing else is a disc: the nacelle and the glass are as they were.
            self.assertEqual(sorted({name for _, name, _, _ in points}), ["A35K_EXT_ENG_Spinner", "A35K_EXT_ENG_Spinner_LOW", "NACELLE",
                                                                         "Polaris fan disc (A35K_EXT_ENG_Spinner)"])

    def test_prepare_hangs_the_disc_on_the_fan(self):
        g = self.gltfs["L"]
        # Posed: the engine 0.5 m up, the fan turned 40 degrees about its axis (as N1 turns it).
        spun = (math.cos(math.radians(20)), -math.sin(math.radians(20)), 0.0, 0.0)  # 180 about X, then 40 about Z
        overrides = {0: {"translation": (0.02, 1.5, 2.0)}, 1: {"rotation": spun}}
        prepared, report = H.prepare_gltf(g, overrides)
        self.assertEqual(len(prepared["nodes"]), len(FAN_NODES) + 1)  # one disc, the only node added
        self.assertEqual(len(prepared["meshes"]), 4)
        disc_node = len(FAN_NODES)
        self.assertEqual(prepared["nodes"][disc_node]["name"], "Polaris fan disc (A35K_EXT_ENG_Spinner)")
        self.assertEqual(prepared["nodes"][2]["children"], [disc_node])
        for i in (0, 1):
            self.assertNotIn(disc_node, prepared["nodes"][i]["children"])
        for i in (3, 4, 5):
            self.assertNotIn("children", prepared["nodes"][i])  # the twin, the blur stand-in, the nacelle: nothing
        self.assertNotIn("mesh", prepared["nodes"][4])  # the blur stand-in left out as before
        self.assertEqual(report["fan_discs"], [{"node": "A35K_EXT_ENG_Spinner", "radius": 1.5, "blades": 1.5, "centre": [0.02, 1.0, 2.25],
                                                "axis": [0.0, 0.0, 1.0], "faces": H.FAN_DISC_SEGMENTS, "same_fan": ["A35K_EXT_ENG_Spinner_LOW"]}])
        self.assertEqual(report["fan_disc_problems"], [])
        self.assertEqual(H.prepare_warnings("A350_Engine_RR_L", report), [])
        # Read back as a glTF reader does: the disc's vertices from the data: buffer, posed with its fan.
        path = os.path.join(self.folder, "prepared.gltf")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(prepared, f)
        out = H.Gltf(path)
        try:
            primitive = out.json["meshes"][prepared["nodes"][disc_node]["mesh"]]["primitives"][0]
            local = out.array(primitive["attributes"]["POSITION"])
            self.assertEqual(len(local), 1 + H.FAN_DISC_SEGMENTS)
            position = out.json["accessors"][primitive["attributes"]["POSITION"]]
            np.testing.assert_allclose(position["min"], local.min(axis=0))
            np.testing.assert_allclose(position["max"], local.max(axis=0))
            self.assertEqual(len(out.array(primitive["indices"])), 3 * H.FAN_DISC_SEGMENTS)
            m = np.array(H.world_matrices(out.json)[disc_node])
            model = local @ m[:3, :3].T + m[:3, 3]
        finally:
            out.close()
        np.testing.assert_allclose(model[0], (0.02, 1.5, 2.25), atol=1e-6)  # up with the engine; the turn about its axis moves it not
        reach, along = self.ring(model, model[0])
        np.testing.assert_allclose(reach, 1.50, atol=1e-6)
        np.testing.assert_allclose(along, 0.0, atol=1e-6)
        # The script's own reading (the importer check's) is the same disc, point for point.
        expected = next(p for _, name, _, p in H.mesh_points(g, overrides, H.IDENTITY) if "fan disc" in name)
        np.testing.assert_allclose(model, expected, atol=1e-5)

    def test_no_propeller_material_no_disc(self):
        g = self.other("Engine_Windshield", code="Windshield")
        self.assertEqual(H.fan_discs(g), ([], []))
        prepared, report = H.prepare_gltf(g)
        self.assertEqual([n["name"] for n in prepared["nodes"]], list(FAN_NODES))
        self.assertEqual(len(prepared["meshes"]), 3)
        self.assertEqual(report["fan_discs"], [])

    def test_skinned_fan_warned(self):
        # The fan itself skinned: no disc on it (its space a guess), said so; its twin's disc the fan's.
        g = self.other("Engine_Skinned", skinned=True)
        discs, problems = H.fan_discs(g)
        self.assertEqual([(d["node"], d["same_fan"]) for d in discs], [(3, [])])
        self.assertEqual(len(problems), 1)
        self.assertIn("A35K_EXT_ENG_Spinner: a skinned mesh with a Propeller material", problems[0])
        _, report = H.prepare_gltf(g)
        self.assertEqual(H.prepare_warnings("Engine_Skinned", report), ["Engine_Skinned: " + problems[0]])

    def test_disc_never_past_the_blades(self):
        # A smaller propeller: its blades' own reach. A larger fan: FAN_DISC_RADIUS, warned of.
        small = H.fan_discs(self.other("Prop_Small", radius=0.9))
        self.assertEqual(small[1], [])
        self.assertAlmostEqual(small[0][0]["radius"], 0.9, places=6)
        g = self.other("Fan_Large", radius=2.0)
        discs, problems = H.fan_discs(g)
        self.assertEqual(discs[0]["radius"], H.FAN_DISC_RADIUS)
        np.testing.assert_allclose(self.ring(discs[0]["local"], discs[0]["local"][0])[0], 1.5, atol=1e-9)  # the node turns, scales not
        self.assertEqual(len(problems), 1)
        self.assertIn("its blades reach 2.000 m from their axis, past the fan disc's 1.50 m", problems[0])
        _, report = H.prepare_gltf(g)
        self.assertEqual(len(report["fan_discs"]), 1)
        self.assertIn("Fan_Large: A35K_EXT_ENG_Spinner: its blades reach", H.prepare_warnings("Fan_Large", report)[0])


def gear_gltf(folder, name, animation, tyre=(-3.0, -2.0), tyre_node="TIRE"):
    """A gear part: a strut node with a box under it, the box named tyre_node; animation moves the
    strut up 2 m over keys 0 .. 200 (1 m from extended, 100, to compressed, 200): the tyre's
    lowest point (body frame: glTF's Y is up) is tyre[0] - 1 + key / 100."""
    b = Blob()
    lo, hi = tyre
    box = [(-0.5, lo, -0.5), (0.5, lo, -0.5), (0.5, hi, 0.5), (-0.5, hi, 0.5)]
    pos = b.add("3f", box, "VEC3", 5126)
    idx = b.add("H", [(0,), (1,), (2,), (0,), (2,), (3,)], "SCALAR", 5123)
    times = b.add("f", [(0.0,), (200 / H.KEY_FPS,)], "SCALAR", 5126)
    moves = b.add("3f", [(0, -1, 0), (0, 1, 0)], "VEC3", 5126)
    doc = {
        "asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": [0]}],
        "nodes": [{"name": "STRUT", "children": [1]}, {"name": tyre_node, "mesh": 0}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": pos}, "indices": idx}]}],
        "animations": [{"name": animation, "channels": [{"sampler": 0, "target": {"node": 0, "path": "translation"}}],
                        "samplers": [{"input": times, "output": moves}]}],
        "bufferViews": b.views, "accessors": b.accessors,
    }
    return gltf_file(folder, name, doc, bytes(b.data))


class Gear(unittest.TestCase):
    """ground_plane_keys(): each gear on the ground, or warned of."""

    def setUp(self):
        self.folder = tempfile.mkdtemp(prefix="polaris_a350_gear_")
        self.nose = H.Part("Gear_Nose", gear_gltf(self.folder, "Gear_Nose", "Gear_0"))
        self.left = H.Part("Gear_Main_L", gear_gltf(self.folder, "Gear_Main_L", "Gear_1", tyre=(-6.0, -5.0)))  # 3 m too low
        self.right = H.Part("Gear_Main_R", gear_gltf(self.folder, "Gear_Main_R", "Gear_2", tyre_node="STRUT_COVER"))  # no tyres
        self.parts = [self.nose, self.left, self.right]
        self.gltfs = {p: H.Gltf(p.gltf) for p in self.parts}
        self.place = {p: H.GLTF_TO_BODY for p in self.parts}

    def tearDown(self):
        for g in self.gltfs.values():
            g.close()
        shutil.rmtree(self.folder)

    def keys(self, height, mode="ground", contacts=None, parts=None):
        return H.ground_plane_keys(parts or self.parts, self.gltfs, self.place, (0.0, 0.0, 1.0), height, mode, contacts)

    def test_ground(self):
        keys, warnings = self.keys(-2.5)
        key, note = keys["gear_0"]
        self.assertAlmostEqual(key, 150.0, places=3)  # -3 - 1 + 150 / 100 = -2.5
        self.assertIn("ground: lowest tyre point 0.0000 m", note)
        self.assertNotIn("clamped", note)
        self.assertFalse([w for w in warnings if w.startswith("gear_0")])

    def test_out_of_travel_clamped_and_warned(self):
        keys, warnings = self.keys(-2.5)
        key, note = keys["gear_1"]
        self.assertEqual(key, 200.0)  # the nearer end: compressed, its tyres still 2.5 m below the ground
        self.assertIn("clamped", note)
        warned = [w for w in warnings if w.startswith("gear_1")]
        self.assertEqual(len(warned), 1)
        self.assertIn("out of its travel", warned[0])

    def test_no_tyres_warned_not_half_way(self):
        keys, warnings = self.keys(-2.5)
        self.assertEqual(keys["gear_2"][0], H.GEAR_EXTENDED_KEY)  # extended, not some key half way
        warned = [w for w in warnings if w.startswith("gear_2")]
        self.assertEqual(len(warned), 1)
        self.assertIn("no tyres", warned[0])
        self.assertIn("left extended", warned[0])
        # With a contact point for it: MSFS's own formula instead.
        point = {"key": "point.2", "role": "right", "forward": -5.0, "right": 10.0,
                 "up": (-2.5 - 0.5 * 1.25 * H.FEET) / H.FEET,  # half its travel (1.25 ft) below the ground at -2.5 m
                 "wheel_radius": 2.0, "static_compression": 1.0, "max_static_ratio": 1.25}
        keys, warnings = self.keys(-2.5, contacts={"Right": point})
        self.assertAlmostEqual(keys["gear_2"][0], 150.0, places=6)
        self.assertIn("MSFS's formula", [w for w in warnings if w.startswith("gear_2")][0])

    def test_cfg(self):
        nose = {"key": "point.0", "role": "nose", "forward": 50.0, "right": 0.0, "up": -10.0, "wheel_radius": 1.5,
                "static_compression": 1.0, "max_static_ratio": 1.25}
        keys, warnings = self.keys(-2.9, "cfg", {"Nose": nose})
        below = -2.9 + 10.0 * H.FEET
        self.assertAlmostEqual(keys["gear_0"][0], 100.0 + 100.0 * below / (1.25 * H.FEET), places=6)
        self.assertIn("cfg: contact point nose (point.0)", keys["gear_0"][1])
        self.assertFalse([w for w in warnings if w.startswith("gear_0")])
        # No contact point for the left main gear: by its tyres, and said so.
        self.assertTrue(keys["gear_1"][1].startswith("ground:"))
        self.assertTrue(any(w.startswith("gear_1") and "no contact point" in w for w in warnings))

    def test_gear_without_a_part_warned(self):
        keys, warnings = self.keys(-2.5, parts=[self.nose])
        self.assertEqual(sorted(keys), ["gear_0"])
        self.assertEqual(sorted(w.split(" ")[0] for w in warnings), ["gear_1", "gear_2"])
        self.assertTrue(all("no gear part has this animation" in w for w in warnings))


def split_gear_gltf(folder, name, n, tyre=(-3.0, -2.0)):
    """A gear part as the A350 V2's main gear: a strut that GEAR_N_DEPLOY lowers from 2 m up to 1 m
    down over its clip (keys 0 .. 100), a shock absorber under it that GEAR_N_COMPRESSION pushes
    1 m up over its own (0 .. 100), a tyre box under that; and the old Gear_N clip, kept but
    stale: the strut lowered over keys 0 .. 100, then nothing (the shock absorber not in it), so
    by it the tyre never comes up. The tyre's lowest point (body frame) by the two clips at
    deploy 100 %: tyre[0] - 1 + compression share."""
    b = Blob()
    lo, hi = tyre
    pos = b.add("3f", [(-0.5, lo, -0.5), (0.5, lo, -0.5), (0.5, hi, 0.5), (-0.5, hi, 0.5)], "VEC3", 5126)
    idx = b.add("H", [(0,), (1,), (2,), (0,), (2,), (3,)], "SCALAR", 5123)
    t100 = b.add("f", [(0.0,), (100 / H.KEY_FPS,)], "SCALAR", 5126)
    t200 = b.add("f", [(0.0,), (100 / H.KEY_FPS,), (200 / H.KEY_FPS,)], "SCALAR", 5126)
    lower = b.add("3f", [(0, 2, 0), (0, -1, 0)], "VEC3", 5126)
    push = b.add("3f", [(0, 0, 0), (0, 1, 0)], "VEC3", 5126)
    stale = b.add("3f", [(0, 2, 0), (0, -1, 0), (0, -1, 0)], "VEC3", 5126)

    def clip(clip_name, node, times, values):
        return {"name": clip_name, "channels": [{"sampler": 0, "target": {"node": node, "path": "translation"}}],
                "samplers": [{"input": times, "output": values}]}

    doc = {
        "asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": [0]}],
        "nodes": [{"name": "STRUT", "children": [1]}, {"name": "SHOCK", "children": [2]}, {"name": "TIRE", "mesh": 0}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": pos}, "indices": idx}]}],
        "animations": [clip("Gear_%d" % n, 0, t200, stale), clip("GEAR_%d_COMPRESSION" % n, 1, t100, push),
                       clip("GEAR_%d_DEPLOY" % n, 0, t100, lower)],
        "bufferViews": b.views, "accessors": b.accessors,
    }
    return gltf_file(folder, name, doc, bytes(b.data))


class GearInTwoClips(unittest.TestCase):
    """A main gear posed by GEAR_N_DEPLOY and GEAR_N_COMPRESSION (the A350 V2's), its old Gear_N clip
    kept in the .gltf but played by no behaviour: stood on the ground by the two."""

    def setUp(self):
        self.folder = tempfile.mkdtemp(prefix="polaris_a350_gear2_")
        self.left = H.Part("Gear_Main_L", split_gear_gltf(self.folder, "Gear_Main_L", 1))
        self.gltfs = {self.left: H.Gltf(self.left.gltf)}
        self.place = {self.left: H.GLTF_TO_BODY}

    def tearDown(self):
        for g in self.gltfs.values():
            g.close()
        shutil.rmtree(self.folder)

    def keys(self, played):
        self.left.played = played
        keys, warnings = H.ground_plane_keys([self.left], self.gltfs, self.place, (0.0, 0.0, 1.0), -3.5)
        return keys, [w for w in warnings if w.startswith("gear_1")]

    def test_by_the_two_clips(self):
        for played in ({"gear_1_deploy", "gear_1_compression", "gear_1_wheels"}, None):  # by its behaviours, or not known
            keys, warnings = self.keys(played)
            key, note = keys["gear_1"]
            self.assertAlmostEqual(key, 150.0, places=3)  # -3 - 1 + 0.5 = -3.5: compressed half way
            self.assertRegex(note, r"Gear_Main_L plays gear_1_deploy 100%, gear_1_compression (49\.99\d*|50(\.000\d*)?)%$")
            self.assertEqual(warnings, [])
        # The stand-in posed as build_holdout() does: each clip the part plays at the gear's key.
        keys = H.with_gear_clips(dict(keys))
        posed = H.posed_animations(H.animation_names(self.gltfs[self.left].json), self.left.played)
        overrides, used = H.animation_pose(self.gltfs[self.left], {a: k for a, (k, _) in keys.items()}, posed)
        self.assertEqual(sorted(used), ["GEAR_1_COMPRESSION", "GEAR_1_DEPLOY"])  # not the stale Gear_1
        np.testing.assert_allclose(overrides[0]["translation"], (0, -1, 0), atol=1e-6)
        np.testing.assert_allclose(overrides[1]["translation"], (0, 0.5, 0), atol=1e-4)
        self.assertAlmostEqual(float(H.tyre_points(self.gltfs[self.left], overrides, self.place[self.left])[:, 2].min()), -3.5, places=3)

    def test_an_old_behaviour_plays_the_single_clip(self):
        keys, warnings = self.keys({"gear_1"})
        self.assertEqual(keys["gear_1"][0], 200.0)  # by the stale clip the tyre never comes up: clamped, warned
        self.assertNotIn("plays", keys["gear_1"][1])
        self.assertEqual(len(warnings), 1)
        self.assertIn("out of its travel", warnings[0])

    def test_cfg_and_given(self):
        point = {"key": "point.1", "role": "left", "forward": -5.0, "right": -10.0,
                 "up": (-3.5 - 0.25 * 1.25 * H.FEET) / H.FEET, "wheel_radius": 2.0, "static_compression": 1.0, "max_static_ratio": 1.25}
        self.left.played = {"gear_1_deploy", "gear_1_compression"}
        keys, _ = H.ground_plane_keys([self.left], self.gltfs, self.place, (0.0, 0.0, 1.0), -3.5, "cfg", {"Left": point})
        self.assertAlmostEqual(keys["gear_1"][0], 125.0, places=6)
        self.assertIn("gear_1_compression 25%", keys["gear_1"][1])
        self.assertEqual(H.with_gear_clips({"gear_1": (175.0, "given")})["gear_1_compression"], ("75%", "as gear_1 = 175"))


class Placements(unittest.TestCase):
    """placements(): on the node named, in the parent's model or one merged into it, else warned of."""

    def setUp(self):
        self.folder = tempfile.mkdtemp(prefix="polaris_a350_place_")

        def model(name, nodes):
            path = os.path.join(self.folder, name + ".gltf")
            with open(path, "w", encoding="utf-8") as f:
                json.dump({"asset": {"version": "2.0"}, "nodes": nodes}, f)
            return path

        body = model("Body", [{"name": "ROOT", "translation": [1, 0, 0], "children": [1]},
                              {"name": "WING_ROOT", "translation": [0, 2, 0], "extensions": {"ASOBO_unique_id": {"id": "WING_ROOT_ID"}}}])
        merged = model("Merged", [{"name": "PYLON", "translation": [0, 0, 5]}])
        self.root = H.Part("exterior", model("Helper", []))
        self.body = H.Part("Body", body, self.root)
        self.body.merges = [os.path.join(self.folder, "Missing.gltf"), merged]
        self.wing = H.Part("Wing", model("Wing", []), self.body, "WING_ROOT")
        self.by_id = H.Part("Flap", model("Flap", []), self.body, "WING_ROOT_ID")
        self.engine = H.Part("Engine", model("Engine", []), self.body, "PYLON", "Body\\config\\attached_objects.cfg [SIM_ATTACHMENT.3]")
        self.lost = H.Part("Lost", model("Lost", []), self.body, "NOWHERE", "Body\\config\\attached_objects.cfg [SIM_ATTACHMENT.4]")
        self.parts = [self.root, self.body, self.wing, self.by_id, self.engine, self.lost]
        self.gltfs = {p: H.Gltf(p.gltf) for p in self.parts}

    def tearDown(self):
        for g in self.gltfs.values():
            g.close()
        shutil.rmtree(self.folder)

    def test_placements(self):
        place, warnings = H.placements(self.parts, self.gltfs)
        origin = lambda part: (np.array(place[part]) @ [0, 0, 0, 1])[:3].tolist()  # noqa: E731
        self.assertEqual(origin(self.body), [0, 0, 0])  # no node: its parent's origin, nothing to warn of
        self.assertEqual(origin(self.wing), [1, 2, 0])  # ROOT, then WING_ROOT
        self.assertEqual(origin(self.by_id), [1, 2, 0])  # by its ASOBO_unique_id
        self.assertEqual(origin(self.engine), [0, 0, 5])  # in the [MERGE_MODEL] (the missing one passed over)
        self.assertEqual(origin(self.lost), [0, 0, 0])  # nowhere: its parent's origin...
        self.assertEqual(len(warnings), 2)  # ...warned of, with the merged model that could not be read
        self.assertIn("Lost: no node NOWHERE in Body or the models merged into it", warnings[0])
        self.assertIn("[SIM_ATTACHMENT.4]", warnings[0])
        self.assertIn("wrong place", warnings[0])
        self.assertIn("Missing.gltf", warnings[1])

    def test_no_warning_when_all_found(self):
        parts = [p for p in self.parts if p is not self.lost]
        _, warnings = H.placements(parts, self.gltfs)
        self.assertEqual(warnings, [])


class Buffers(unittest.TestCase):
    """A .gltf's buffers: each read where it is, each in a file named by its absolute path in
    prepare_gltf()'s copy; a buffer with no uri a clear error."""

    def setUp(self):
        self.folder = tempfile.mkdtemp(prefix="polaris_a350_buffers_")
        os.makedirs(os.path.join(self.folder, "sub dir"))
        first = struct.pack("<9f", 0, 0, 0, 1, 0, 0, 0, 1, 0)
        second = struct.pack("<9f", 0, 0, 5, 1, 0, 5, 0, 1, 5)
        embedded = struct.pack("<3H", 0, 1, 2) + b"\0\0"
        with open(os.path.join(self.folder, "a.bin"), "wb") as f:
            f.write(first)
        with open(os.path.join(self.folder, "sub dir", "b.bin"), "wb") as f:
            f.write(second)
        self.doc = {
            "asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": [0]}],
            "nodes": [{"name": "TWO", "mesh": 0}],
            "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 2}, {"attributes": {"POSITION": 1}, "indices": 2}]}],
            "buffers": [{"byteLength": 36, "uri": "a.bin"}, {"byteLength": 36, "uri": "sub%20dir/b.bin"},
                        {"byteLength": 8, "uri": "data:application/octet-stream;base64," + base64.b64encode(embedded).decode()}],
            "bufferViews": [{"buffer": 0, "byteLength": 36}, {"buffer": 1, "byteLength": 36}, {"buffer": 2, "byteLength": 6}],
            "accessors": [{"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3", "min": [0, 0, 0], "max": [1, 1, 0]},
                          {"bufferView": 1, "componentType": 5126, "count": 3, "type": "VEC3", "min": [0, 0, 5], "max": [1, 1, 5]},
                          {"bufferView": 2, "componentType": 5123, "count": 3, "type": "SCALAR"}],
        }
        self.path = os.path.join(self.folder, "Two.gltf")
        with open(self.path, "w", encoding="utf-8") as f:
            json.dump(self.doc, f)
        self.gltf = H.Gltf(self.path)

    def tearDown(self):
        self.gltf.close()
        shutil.rmtree(self.folder)

    def test_each_buffer_read(self):
        np.testing.assert_allclose(self.gltf.array(0)[:, 2], 0.0)
        np.testing.assert_allclose(self.gltf.array(1)[:, 2], 5.0)  # the second file, not the first
        self.assertEqual(self.gltf.accessor(1)[2], (0.0, 1.0, 5.0))
        self.assertEqual(self.gltf.array(2).ravel().tolist(), [0, 1, 2])  # the data: URI
        self.assertEqual(self.gltf.buffer_path(1), os.path.join(self.folder, "sub dir", "b.bin"))
        self.assertIsNone(self.gltf.buffer_path(2))

    def test_every_file_buffer_rewritten(self):
        prepared, _ = H.prepare_gltf(self.gltf)
        uris = [b["uri"] for b in prepared["buffers"]]
        self.assertEqual(len(uris), 3)  # nothing to add: no weights to widen, no skins
        for uri, name in ((uris[0], "a.bin"), (uris[1], "b.bin")):
            path = urllib.parse.unquote(uri)
            self.assertTrue(os.path.isabs(path), uri)
            self.assertTrue(os.path.samefile(path, os.path.join(self.folder, *(["sub dir"] if name == "b.bin" else []), name)), uri)
        self.assertEqual(uris[2], self.doc["buffers"][2]["uri"])  # the data: URI kept as it is

    def test_buffer_without_uri(self):
        doc = dict(self.doc, buffers=[{"byteLength": 36}] + self.doc["buffers"][1:])
        path = os.path.join(self.folder, "NoUri.gltf")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(doc, f)
        gltf = H.Gltf(path)
        try:
            with self.assertRaisesRegex(ValueError, r"NoUri\.gltf: buffer 0 has no uri"):
                gltf.array(0)
            with self.assertRaisesRegex(ValueError, "buffer 0 has no uri"):
                H.prepare_gltf(gltf)
            with self.assertRaisesRegex(ValueError, "no buffer 7"):
                gltf.data(7)
        finally:
            gltf.close()


class Poses(unittest.TestCase):
    def test_parse(self):
        self.assertEqual(H.parse_poses(["Gear_0_Doors=100", " Cargo_Door_Fwd = 50 ", "Rudder=50%", "Elevator_Left= 12.5 %"]),
                         {"Gear_0_Doors": 100.0, "Cargo_Door_Fwd": 50.0, "Rudder": "50%", "Elevator_Left": "12.5%"})
        self.assertEqual(H.parse_poses(None), {})
        for bad in ("Gear_0_Doors", "=100", "Gear_0_Doors=open", "Rudder=half%"):
            with self.assertRaises(ValueError):
                H.parse_poses([bad])

    def test_given_over_the_rest(self):
        keys = {"gear_0_doors": (0.0, "doors closed (key 0)"), "gear_0": (156.6, "ground: ...")}
        warnings = H.given_poses(keys, {"Gear_0_Doors": 100, "Gear_O_Doors": 100}, ["Gear_0", "Gear_0_Doors"])
        self.assertEqual(keys["gear_0_doors"], (100.0, "given (--pose Gear_0_Doors=100)"))
        self.assertEqual(keys["gear_0"][0], 156.6)
        self.assertEqual(len(warnings), 1)  # the misspelt one (a letter O), which poses nothing
        self.assertIn("Gear_O_Doors=100: no part has an animation", warnings[0])

    def test_parked_defaults(self):
        # The A350's animations MSFS never draws as exported: as a share of each clip, laid over
        # the defaults, under what --pose gives.
        keys = {}
        names = ["Pack_Outlet_L", "Pack_Outlet_R", "Pack_Inlet_L", "Pack_Inlet_R", "Elevator_Left", "Elevator_Right", "Rudder"]
        self.assertEqual(H.given_poses(keys, H.PARKED_POSES, names, "PARKED_POSES"), [])
        self.assertEqual(keys["pack_outlet_l"], ("100%", "given (PARKED_POSES pack_outlet_l=100%)"))
        self.assertEqual(keys["rudder"][0], "50%")
        self.assertTrue(all(H.clip_share(k) is not None for k, _ in keys.values()))
        H.given_poses(keys, {"Rudder": 0.0}, names)
        self.assertEqual(keys["rudder"][0], 0.0)

    def test_a_gear_in_two_clips_given(self):
        # The A350 V2: the main gear plays GEAR_1_DEPLOY and GEAR_1_COMPRESSION, not Gear_1 (the
        # fuselage's own Gear_1 aside). A gear given as Gear_1 poses the two clips; a clip given itself wins.
        names = ["Pack_Outlet_L", "Pack_Outlet_R", "Pack_Inlet_L", "Pack_Inlet_R", "Elevator_Left", "Elevator_Right", "Rudder",
                 "GEAR_1_DEPLOY", "GEAR_1_COMPRESSION", "Gear_0"]
        keys = {"gear_1": (162.9, "ground: ..."), "gear_0": (138.0, "ground: ...")}
        self.assertEqual(H.lay_poses(keys, names, {"Gear_1": 175}), [])  # no part plays Gear_1 itself: no warning
        self.assertEqual(keys["gear_1"][0], 175.0)
        self.assertEqual(keys["gear_1_compression"], ("75%", "as gear_1 = 175"))
        self.assertEqual(keys["gear_1_deploy"][0], "100%")
        self.assertEqual(keys["gear_0_compression"][0], "38%")  # a gear in one clip: unused (no part plays it), harmless
        self.assertEqual(keys["rudder"][0], "50%")  # PARKED_POSES too
        keys = {"gear_1": (162.9, "ground: ...")}
        self.assertEqual(H.lay_poses(keys, names, {"Gear_1_Compression": "50%"}), [])
        self.assertEqual(keys["gear_1_compression"], ("50%", "given (--pose Gear_1_Compression=50%)"))
        self.assertEqual(keys["gear_1_deploy"][0], "100%")
        keys = {"gear_1": (162.9, "ground: ...")}
        H.lay_poses(keys, names, {"Gear_1": "75%"})  # a share of Gear_N's 0 .. 200
        self.assertEqual(keys["gear_1_compression"][0], "50%")
        warnings = H.lay_poses({}, names[:7], {"Gear_1": 175})  # nothing plays a gear_1 clip: warned
        self.assertEqual(len(warnings), 1)
        self.assertIn("Gear_1=175: no part has an animation Gear_1 that MSFS plays", warnings[0])


class Modes(unittest.TestCase):
    """set_mode()'s object settings: the stand-in is there for the camera only, in every mode."""

    def test_default_is_the_shadow_catcher(self):
        self.assertEqual(H.MODES[0], "shadow-catcher")
        self.assertEqual(H.make_parser().parse_args([]).mode, "shadow-catcher")
        self.assertEqual(sorted(H.COLOURS), sorted(H.MODES))

    def test_flags(self):
        catcher = H.mode_flags("shadow-catcher")
        self.assertTrue(catcher["is_shadow_catcher"])
        self.assertFalse(catcher["is_holdout"])
        holdout = H.mode_flags("holdout")
        self.assertTrue(holdout["is_holdout"])
        self.assertFalse(holdout["is_shadow_catcher"])
        for mode in ("ghost", "wire"):
            self.assertFalse(H.mode_flags(mode)["is_holdout"] or H.mode_flags(mode)["is_shadow_catcher"])
        for mode in H.MODES:
            flags = H.mode_flags(mode)
            self.assertTrue(flags["visible_camera"])
            # No shadow on the CG or the ground, no bounce, no reflection: in every mode.
            for ray in ("visible_shadow", "visible_diffuse", "visible_glossy", "visible_transmission", "visible_volume_scatter"):
                self.assertIs(flags[ray], False, (mode, ray))

    def test_unknown_mode(self):
        with self.assertRaisesRegex(ValueError, "shadow-catcher, holdout, ghost, wire"):
            H.mode_flags("catcher")


class CommandLine(unittest.TestCase):
    def test_defaults(self):
        a = H.make_parser().parse_args([])
        self.assertFalse(a.no_cycles or a.cpu or a.no_shadow_catcher or a.test_figure or a.check_denoise)
        self.assertEqual(a.check_samples, 16)

    def test_options(self):
        a = H.make_parser().parse_args(["--take", "t.json", "--no-cycles", "--cpu", "--no-shadow-catcher", "--mode", "holdout",
                                        "--test-figure", "--check-frames", "125", "--check-samples", "128", "--check-denoise"])
        self.assertTrue(a.no_cycles and a.cpu and a.no_shadow_catcher and a.test_figure and a.check_denoise)
        self.assertEqual((a.mode, a.check_samples, a.check_frames), ("holdout", 128, "125"))
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            H.make_parser().parse_args(["--mode", "catcher"])


class Figure(unittest.TestCase):
    """figure_layout(): the test figure, its arm, the tower and the sun by a main gear."""

    def bogie(self, side):
        # Six wheels' worth of points, as the A350-1000's left main gear: 2.1 m across, 4.3 m long, 1.3 m high.
        xs = np.array([-6.39, -4.32]) * (1 if side == "left" else -1)
        return np.array([(x, y, z) for x in xs for y in (-6.52, -2.18) for z in (-4.59, -3.29)])

    def gear(self, side):
        # The leg and its door: 2 .. 3.2 m up, 0.8 m in from the outer tyres.
        s = 1 if side == "left" else -1
        leg = [(s * x, y, z) for x in (-5.6, -4.5) for y in (-4.6, -3.4) for z in (-2.6, -2.0, -1.4)]
        return np.vstack([self.bogie(side), leg])

    def test_left(self):
        layout = H.figure_layout(self.bogie("left"), self.gear("left"))
        x, y, z = layout["figure"]
        self.assertAlmostEqual(x, -7.39)  # 1 m out from the outer tyres
        self.assertAlmostEqual(y, -2.58)  # level with the front wheels
        self.assertAlmostEqual(z, -4.59)  # on the ground
        (x0, y0, z0), (x1, y1, z1) = layout["arm"]
        self.assertAlmostEqual(z0 - z, 0.8)
        self.assertEqual((y0, z0), (y1, z1))
        self.assertGreater(x1, -4.32)  # past the inner tyres: they hide part of it
        sun = np.array(layout["sun_from"])
        self.assertAlmostEqual(float(np.linalg.norm(sun)), 1.0)
        self.assertLess(sun[0], 0)  # from the gear's own side (the figure's), ahead, above
        self.assertGreater(sun[1], 0)
        self.assertAlmostEqual(math.degrees(math.asin(sun[2])), 25.0)
        tx, ty, tz, tall = layout["tower"]
        self.assertEqual(tz, z)
        self.assertFalse(-6.89 < tx < -3.82 and -7.02 < ty < -1.68)  # clear of the tyres
        # Its top's shadow reaches 2.6 m up the gear's outer face, at least.
        face = np.percentile(self.gear("left")[(self.gear("left")[:, 2] > z + 2.0) & (self.gear("left")[:, 2] < z + 3.2)][:, 0], 10)
        along = (face - tx) / -sun[0] * math.hypot(sun[0], sun[1])  # along the ground, to the face
        self.assertGreaterEqual(tall - along * math.tan(math.radians(25)), 2.6)

    def test_right_is_the_mirror(self):
        left, right = H.figure_layout(self.bogie("left"), self.gear("left")), H.figure_layout(self.bogie("right"), self.gear("right"))
        np.testing.assert_allclose(right["figure"], (-left["figure"][0],) + tuple(left["figure"][1:]))
        np.testing.assert_allclose(right["sun_from"], (-left["sun_from"][0],) + tuple(left["sun_from"][1:]))
        np.testing.assert_allclose(right["tower"], (-left["tower"][0],) + tuple(left["tower"][1:]))

    def test_no_gear_no_tower(self):
        self.assertIsNone(H.figure_layout(self.bogie("left"))["tower"])


class ShadowOverlay(unittest.TestCase):
    """shadow_overlay(): what render_checks() shows of the shadows caught."""

    def setUp(self):
        self.video = np.full((4, 6, 3), 0.5, dtype=np.float32)
        self.video[3, :] = 0.03  # a black tyre
        self.stand_in = np.zeros((4, 6), dtype=np.float32)
        self.stand_in[:, 3:] = 1.0  # the right half is the aircraft
        self.cg = np.zeros((4, 6), dtype=np.float32)
        self.cg[0, 0] = 1.0  # one pixel of CG

    def test_unchanged(self):
        picture, on, off, deepest = H.shadow_overlay(self.video, self.video.copy(), self.stand_in, self.cg)
        self.assertEqual((on, off, deepest), (0.0, 0.0, 0.0))
        np.testing.assert_allclose(picture[1, 1], 0.4)  # the video in grey, untinted

    def test_shadows_where_and_how_deep(self):
        composite = self.video.copy()
        composite[1, 1] = 0.2  # on the ground: 60 % darker
        composite[1, 4] = 0.1  # on the aircraft: 80 % darker
        composite[2, 4] = 0.48  # 4 % darker: noise, not a shadow
        composite[3, 4] = 0.025  # the black tyre 0.005 darker (17 %): under the floor
        composite[0, 0] = (1.0, 0.0, 1.0)  # the CG itself
        picture, on, off, deepest = H.shadow_overlay(self.video, composite, self.stand_in, self.cg)
        self.assertAlmostEqual(on, 1 / 12)  # one of the aircraft's 12 pixels
        self.assertAlmostEqual(off, 1 / 11)  # one of the ground's 11 (the CG's left out)
        self.assertAlmostEqual(deepest, 0.8, places=6)
        self.assertGreater(picture[1, 4, 0], picture[1, 4, 2])  # red on the aircraft
        self.assertGreater(picture[1, 1, 2], picture[1, 1, 0])  # blue on the ground
        np.testing.assert_allclose(picture[0, 0], (1.0, 0.0, 1.0))  # the CG as rendered
        np.testing.assert_allclose(picture[2, 4], 0.4)  # noise: untinted
        np.testing.assert_allclose(picture[3, 4], 0.8 * 0.03)


if __name__ == "__main__":
    unittest.main()
