# Polaris Cam: the aircraft itself as a holdout in a motion-control take (A350 Holdout 擋板試做).
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.
#
# A proof of concept, for the iniBuilds A350-1000 in MSFS 2024. The aircraft's
# own exterior parts (the Community package's glTF, read where they are and
# never copied) are put together the way MSFS puts them together, the gear
# standing on the ground as the take found it, and made a stand-in under the
# "Polaris aircraft reference point" polaris_cam_motion_import.py makes: what
# Blender adds behind the real aircraft in the take's video (a test cube, a
# CG car, a CG singer) is hidden where the aircraft is in front of it.
#
# The stand-in's modes (--mode, set_mode()):
# - shadow-catcher (the default; Cycles, Blender 5.2 tested): a Cycles shadow catcher. It hides
#   what is behind it as a holdout does, and the CG's shadows fall on it: a singer by the gear
#   darkens the video where her shadow falls on the tyres, the gear and the fuselage, as she
#   darkens the ground, which polaris_cam_motion_import.py makes a shadow catcher too. Its
#   material is a plain grey diffuse (in EEVEE, which has no shadow catcher, a holdout).
# - holdout: hides what is behind it, nothing more (Cycles and EEVEE).
# - ghost, wire: seen, to check where it is.
# In every mode it is seen by the camera only (STAND_IN_RAYS_OFF): it casts no shadow on the
# CG or the ground (its own is already in the video), bounces no light onto the CG, is not
# mirrored in it and does not hide the world's light from it.
#
# From a command line, after the take is imported:
#   blender --background --python polaris_cam_motion_import.py -- take.json --save take.blend
#   blender --background take.blend --python polaris_cam_a350_holdout.py --
#       [--aircraft <...\SimObjects\Airplanes\A350>] [--preset A350-1000_Default_Cabin] [--lod 0]
#       [--mode shadow-catcher|holdout|ghost|wire] [--chocks] [--pose ANIMATION=KEY|N%] [--save out.blend]
# Or both in one go, with --take take.json (it runs the motion import first: Cycles on the
# GPU and the ground a shadow catcher, unless --no-cycles, --cpu or --no-shadow-catcher).
# To see it work: --test-figure (a person-high column by the left main gear, its arm across the
# bogie, a tower casting onto the gear above the tyres, a low sun) --check-frames 125
# --check-samples 128 --check-denoise (render_checks()).
# In Blender: Scripting > Open this file > Run Script adds the stand-in to the
# open scene with the defaults below. Run again, it replaces the one it made.
# Whatever may put the stand-in off the take's aircraft is printed as WARNING:.
#
# What it reads, and nothing else (all of it read-only):
# - the preset's config\attached_objects.cfg, and each attachment's own
#   config\attached_objects.cfg, for which part hangs on which node of which;
# - each part's model .xml for its LOD00 .gltf, and the .gltf and its .bin;
# - each part's compiled behaviours (the model .xml's <Behaviors> and the files it includes),
#   for which of the .gltf's animations MSFS plays: only those are posed (behavior_animations());
# - flight_model.cfg (common's, then the preset's over it): the reference datum,
#   the gear's contact points and static_cg_height.
#
# The glTF files are MSFS's own flavour (3ds Max, Babylon exporter, ASOBO_*
# extensions): Blender's importer refuses them as they are (MSFT_texture_dds
# is required), and their vertex data is packed in ways glTF does not allow
# (normals and tangents as 4 bytes, texture coordinates as half floats in
# shorts, colours as half floats, a single float as a whole skin weight), and
# a mesh's primitives may share one vertex and one index accessor, each drawing
# only the slice its extras.ASOBO_primitive names (primitive_range()). A copy
# of the .gltf's JSON (never of the .bin, which is read where it is) is made in
# a temporary folder with only what a holdout needs: the positions, the
# triangles (each primitive's own slice), the skins, and the nodes posed.
# prepare_gltf() says what it leaves out; the report at the end prints it.
# It adds one thing: a solid disc in each fan (fan_discs()), which MSFS draws spinning, its
# blades blurred into a disc the video shows solid, where the model's still blades leave gaps.
#
# Axes. glTF is Y up and right-handed; MSFS's models face +Z, so +X is the
# aircraft's left. The motion import's reference point has X right, Y forward,
# Z up. So a model point (x, y, z) is (-x, z, y) from the model's origin.
# The datum. flight_model.cfg's reference_datum_position is where the datum is
# from the model's origin (feet: forward, right, up), and this script takes
# MSFS's reference point (where SimConnect says the aircraft is, and what the
# camera API's aircraft-relative places start from) to be the datum: a model
# point is (-x, z, y) minus the datum from the reference point (datum_matrix()).
# The A350's datum is 0, 0, 0 (common's flight_model.cfg; the preset's line is
# commented out), so there the reference point is the model's origin and the
# sign does not matter. Whether a datum that is not 0 is taken off (as here) or
# added has not been checked against MSFS with such an aircraft: build_holdout()
# warns when it is not 0.

import base64
import copy
import json
import math
import mmap
import os
import re
import struct
import sys
import tempfile
import urllib.parse
import xml.etree.ElementTree as ElementTree

try:
    import numpy as np
except ImportError:  # Blender always has it; the pure tests want it too
    np = None

try:
    import bpy
    from mathutils import Matrix, Vector
except ImportError:  # the parts that do not need Blender run (and are tested) without it
    bpy = None

FEET = 0.3048
# MSFS's animation keyframes: a behavior's Length="200" is a glTF animation 6.667 s long.
KEY_FPS = 30.0
DEFAULT_AIRCRAFT = r"D:\2024\Community\inibuilds-aircraft-a350\SimObjects\Airplanes\A350"
DEFAULT_PRESET = "A350-1000_Default_Cabin"
REFERENCE_POINT = "Polaris aircraft reference point"
GROUND = "Polaris ground"
COLLECTION = "Polaris A350 holdout"

# Attachments that are not the aircraft's outside as it stands: shadow-only
# copies of the gear, the emergency slides (shown only when blown), and
# interior parts hung on the exterior (the flight deck's displays).
SKIP_ATTACHMENTS = (
    (re.compile(r"CastShadows", re.I), "shadow caster only"),
    (re.compile(r"Emergency_Slide", re.I), "emergency slide, shown only when deployed"),
    (re.compile(r"Part_Interior_|Function_Interior_", re.I), "interior part"),
)
# Nodes whose meshes (and their children's) are left out: ground equipment,
# covers and pins, collision and click shapes, and the tyres' worn and
# spinning-blur stand-ins (the still, new tyre is the one shown parked).
SKIP_NODES = (
    (re.compile(r"(^|_)GSE(_|$)|GSE_|_GSE", re.I), "ground equipment"),
    # Not every cover or pin: the gear's actuator pins, the tail strobe's lens cover and the nose
    # gear's interphone panel cover are the aircraft's own.
    (re.compile(r"PITOT_COVER|ENG_COVER|_TR_PINS|NWS_DISCONNECT_PIN|REMOVE_BEFORE|STREAMER", re.I),
     "ground cover, pin or streamer"),
    (re.compile(r"COLLISION|INTERACTION|_CLICK|HITBOX", re.I), "collision or click shape"),
    (re.compile(r"BLURRED|_BLUR(_|$)", re.I), "spinning blur stand-in"),
    (re.compile(r"_WORN$|_WORN_|_MED$|_MED_", re.I), "worn tyre stand-in"),
    # The behaviours show these only with (L:SNOW_VISIBILITY) / (L:SNOW_HEAVY_VISIBILITY) set.
    (re.compile(r"SNOW", re.I), "snow cover, shown only in snow"),
)
CHOCKS = re.compile(r"GSE_CHOCK", re.I)
# The animations that make the aircraft stand parked; everything else keeps the
# pose its nodes are exported in (for the A350-1000 every door and hatch: closed;
# the ailerons and the wings' flex: neutral), unless PARKED_POSES or --pose names it.
GEAR_ANIMATIONS = {"gear_0": "nose", "gear_1": "left", "gear_2": "right"}
# A gear in two clips (MSFS 2024; the A350 V2's main gear, its old Gear_N kept but not played):
# Gear_N_Deploy and Gear_N_Compression (gear_clip_keys()).
GEAR_SPLIT = ("_deploy", "_compression")
# The gear doors, closed (key 0). The A350's are each a 10-key clip, 0 closed, its end open; MSFS
# sets them from the iniBuilds systems' L:INI_GEAR<N>_DOOR_RATIO (x 100), which a take does not
# record (closed, parked, in take-20261219-142307).
DOOR_ANIMATIONS = ("gear_0_doors", "gear_1_doors", "gear_2_doors")
STEERING_ANIMATION = "gear_0_steering"
# The A350's animations that MSFS never draws as they are exported (as a share of each clip: MSFS
# reads a behaviour's code over the animation's Length, see animation_pose()):
# - the air conditioning packs' ram air outlet flaps (belly, either side, 1.3 m behind the reference
#   point): code (L:INI_OUTFLOW_VALVE) + 2 of 3, open on the ground, the outflow valve open (they
#   hang 0.3 m under the belly beside the nose gear, seen from behind the main gear, all through
#   take-20261219-142307; exported closed); their ram air inlet flaps, the same valve's (code of 2):
#   half way;
# - the elevators and the rudder: code 50 x deflection + 50 of 100, the middle of each clip
#   (exported at one end: the rudder's trailing edge 0.73 m, the elevators' 0.46 m off neutral).
PARKED_POSES = {"pack_outlet_l": "100%", "pack_outlet_r": "100%", "pack_inlet_l": "50%", "pack_inlet_r": "50%",
                "elevator_left": "50%", "elevator_right": "50%", "rudder": "50%"}


# --- MSFS package files ---------------------------------------------------------------------


def _strip_comment(line):
    quoted = False
    for i, ch in enumerate(line):
        if ch == '"':
            quoted = not quoted
        elif not quoted and (ch == ";" or line.startswith("//", i)):
            return line[:i]
    return line


def parse_cfg(text):
    """An MSFS .cfg: [SECTION] lines, then key = value; ';' or '//' starts a comment outside quotes.
    The sections in order as (NAME, {key: value}), names upper case, keys lower case, quotes off."""
    sections = []
    current = None
    for raw in text.splitlines():
        line = _strip_comment(raw).strip()
        if not line:
            continue
        if line.startswith("[") and "]" in line:
            current = (line[1 : line.index("]")].strip().upper(), {})
            sections.append(current)
        elif current is not None and "=" in line:
            key, value = line.split("=", 1)
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] == '"':
                value = value[1:-1]
            current[1][key.strip().lower()] = value
    return sections


def read_cfg(path):
    with open(path, encoding="utf-8-sig", errors="replace") as f:
        return parse_cfg(f.read())


def cfg_value(sections, section, key, default=None):
    """The last value of key in section (a later file's sections override an earlier one's)."""
    found = default
    for name, values in sections:
        if name == section.upper() and key.lower() in values:
            found = values[key.lower()]
    return found


def find_path(folder, *names):
    """folder joined with names ('\\' or '/' inside them, '..' allowed), each part matched
    without regard to case when the exact spelling is not there (a .cfg's spelling and the
    package's own may differ; Windows does not care, other systems do)."""
    path = folder
    for name in names:
        for part in re.split(r"[\\/]+", name):
            if part in ("", "."):
                continue
            if part == "..":
                path = os.path.dirname(path)
                continue
            candidate = os.path.join(path, part)
            if not os.path.exists(candidate) and os.path.isdir(path):
                for entry in os.listdir(path):
                    if entry.lower() == part.lower():
                        candidate = os.path.join(path, entry)
                        break
            path = candidate
    return os.path.normpath(path)


def package_root(path):
    """The package folder: the one that holds SimObjects (attachment_root and merge_file start there)."""
    path = os.path.abspath(path)
    while True:
        parent = os.path.dirname(path)
        if os.path.basename(path).lower() == "simobjects":
            return parent
        if parent == path:
            raise ValueError("not inside a package's SimObjects folder: " + path)
        path = parent


def lod_models(xml_path):
    """A model .xml's <LOD> model files, the most detailed (largest minSize, LOD00) first."""
    root = ElementTree.parse(xml_path).getroot()
    lods = [(float(e.get("minSize", "0")), e.get("ModelFile")) for e in root.iter("LOD") if e.get("ModelFile")]
    if not lods:
        lods = [(0.0, e.get("ModelFile")) for e in root.iter() if e.get("ModelFile")]
    lods.sort(key=lambda lod: -lod[0])
    folder = os.path.dirname(xml_path)
    return [find_path(folder, name) for _, name in lods]


def behavior_text(path):
    """A behaviour file's (or model .xml's) text, its comments and its code (<Strings>) taken out.
    Read as text, not as XML: a compiled one (MSFS 2024) names elements by its nodes' names
    (<PartIDs><900_DOOR_PANEL_.../>) and its strings by their numbers (<7091530237880561797>...),
    which XML does not allow. OSError when it cannot be read."""
    with open(path, encoding="utf-8-sig", errors="replace") as f:
        text = f.read()
    return re.sub(r"<!--.*?-->|<Strings\b[^>]*/>|<Strings\b.*?</Strings>", "", text, flags=re.S)


def behavior_animations(xml_path):
    """The animations a model's behaviours play (names, lower case): MSFS plays a glTF animation
    only when an <Animation Name="..."> of them names it (by name: the glTF's have no other key).
    The A350 V2's main gear keeps its old Gear_1 clip, which no behaviour names any more:
    GEAR_1_DEPLOY ((L:INI_GEAR1_POSITION) 2 *) and GEAR_1_COMPRESSION ((A:CONTACT POINT
    COMPRESSION:1, percent)) are, and pose the gear another way (gear_clip_keys()).
    Read from compiled behaviours only (MSFS 2024's Compiled="True": every animation listed), the
    model .xml's <Behaviors> and the files it includes (IncludeBase / Include RelativeFile, from the
    .xml's folder). None when that cannot be told: no <Behaviors>, one not compiled or using a
    template (a template makes animations it does not list), a file not there or not read, or no
    animation named at all."""
    try:
        behaviors = re.search(r"<Behaviors\b([^>]*)>(.*?)</Behaviors>", behavior_text(xml_path), re.S)
    except OSError:
        return None
    if behaviors is None:
        return None
    names = set()

    def read(attributes, body, folder, depth):
        if not re.search(r'\bCompiled\s*=\s*"true"', attributes, re.I) or depth > 8:
            return False
        if re.search(r"<UseTemplate\b|\bModelBehaviorFile\s*=", body):
            return False
        names.update(name.lower() for name in re.findall(r'<Animation\b[^>]*?\sName\s*=\s*"([^"]+)"', body))
        for include in re.findall(r"<(?:Include|IncludeBase)\b([^>]*)>", body):
            relative = re.search(r'\bRelativeFile\s*=\s*"([^"]+)"', include)
            if relative is None:
                return False
            path = find_path(folder, relative.group(1))
            try:
                root = re.search(r"<ModelBehaviors\b([^>]*)>(.*)</ModelBehaviors>", behavior_text(path), re.S)
            except OSError:
                return False
            if root is None or not read(root.group(1), root.group(2), os.path.dirname(path), depth + 1):
                return False
        return True

    if not read(behaviors.group(1), behaviors.group(2), os.path.dirname(os.path.abspath(xml_path)), 0) or not names:
        return None
    return names


class Part:
    """One model of the exterior: where its glTF is and where it hangs."""

    def __init__(self, name, gltf, parent=None, node=None, source=""):
        self.name = name
        self.gltf = gltf
        self.parent = parent
        self.node = node  # the parent's node it hangs on; None: the parent's origin
        self.source = source  # the .cfg section that put it there
        self.merges = []  # glTF files merged into this model ([MERGE_MODEL]): more nodes to hang on
        self.played = None  # the animations its behaviours play (behavior_animations()); None: not known

    def __repr__(self):
        return "Part(%s <- %s @ %s)" % (self.name, self.parent.name if self.parent else "-", self.node or "origin")


def _part_name(gltf_path):
    return re.sub(r"_LOD\d+$", "", os.path.splitext(os.path.basename(gltf_path))[0], flags=re.I)


def find_preset(aircraft_dir, preset):
    """presets\\<vendor>\\<preset>, the preset's name matched without regard to case."""
    direct = find_path(aircraft_dir, preset)
    if os.path.isdir(direct) and os.path.isdir(os.path.join(direct, "config")):
        return direct
    presets = find_path(aircraft_dir, "presets")
    for vendor in sorted(os.listdir(presets)) if os.path.isdir(presets) else ():
        candidate = find_path(presets, vendor, preset)
        if os.path.isdir(candidate):
            return candidate
    raise ValueError("no preset %s under %s" % (preset, presets))


def resolve_exterior(aircraft_dir, preset, lod=0):
    """The exterior's parts as MSFS assembles them: the aircraft's exterior model, then each
    [SIM_ATTACHMENT] on it from the preset's attached_objects.cfg, then each attachment's own
    config\\attached_objects.cfg on that attachment's model, and so on.
    Returns (parts, skipped): skipped is (section, what, why) for each left out."""
    aircraft_dir = os.path.abspath(aircraft_dir)
    package = package_root(aircraft_dir)
    preset_dir = find_preset(aircraft_dir, preset)
    model_dir = find_path(preset_dir, "model")
    if not os.path.isfile(os.path.join(model_dir, "model.cfg")):
        model_dir = find_path(aircraft_dir, "common", "model")
    exterior = cfg_value(read_cfg(find_path(model_dir, "model.cfg")), "models", "exterior")
    if not exterior:
        raise ValueError("no [models] exterior in " + model_dir)
    exterior_xml = find_path(model_dir, exterior)
    models = lod_models(exterior_xml)
    if not models:
        raise ValueError("the exterior model %s (model.cfg's [models] exterior) names no model file: no <LODS>/<LOD ModelFile=...>" % exterior_xml)
    root = Part("exterior", models[min(lod, len(models) - 1)], source=find_path(model_dir, "model.cfg"))
    root.played = behavior_animations(exterior_xml)
    parts, skipped = [root], []

    def attach(cfg_path, parent, depth):
        for section, values in read_cfg(cfg_path):
            if values.get("merge_to_model", "").lower() == "exterior" and "merge_file" in values:
                parent.merges.append(find_path(package, values["merge_file"]))
            if not section.startswith("SIM_ATTACHMENT") or values.get("attach_to_model", "").lower() != "exterior":
                continue
            where = "%s [%s]" % (os.path.relpath(cfg_path, package), section)
            root_dir = find_path(package, values.get("attachment_root", ""))
            if "attachment_file" not in values:
                skipped.append((where, values.get("alias", root_dir), "no attachment_file (commented out)"))
                continue
            xml_path = find_path(root_dir, values["attachment_file"])
            reason = next((why for pattern, why in SKIP_ATTACHMENTS if pattern.search(xml_path)), None)
            if reason:
                skipped.append((where, os.path.relpath(xml_path, package), reason))
                continue
            files = lod_models(xml_path)
            if not files:
                skipped.append((where, os.path.relpath(xml_path, package), "no LOD in the .xml"))
                continue
            gltf = files[min(lod, len(files) - 1)]
            part = Part(_part_name(gltf), gltf, parent, values.get("attach_to_node") or None, where)
            part.played = behavior_animations(xml_path)
            parts.append(part)
            child_cfg = find_path(root_dir, "config", "attached_objects.cfg")
            if depth < 8 and os.path.isfile(child_cfg):
                attach(child_cfg, part, depth + 1)

    attach(find_path(preset_dir, "config", "attached_objects.cfg"), root, 0)
    return parts, skipped


def flight_model_sections(aircraft_dir, preset):
    """flight_model.cfg's sections: common's, then the preset's (a later value overrides an earlier
    one, as in MSFS). Also returns the files read, in that order ([] when there is neither)."""
    sections, read = [], []
    for folder in (find_path(aircraft_dir, "common", "config"), find_path(find_preset(aircraft_dir, preset), "config")):
        path = os.path.join(folder, "flight_model.cfg")
        if os.path.isfile(path):
            sections += read_cfg(path)
            read.append(path)
    return sections, read


def reference_datum(aircraft_dir, preset):
    """flight_model.cfg's reference_datum_position in feet (forward, right, up): common's, then the preset's."""
    sections, _ = flight_model_sections(aircraft_dir, preset)
    value = cfg_value(sections, "WEIGHT_AND_BALANCE", "reference_datum_position", "0,0,0")
    numbers = [float(v) for v in value.split(",")[:3]]
    return tuple(numbers + [0.0] * (3 - len(numbers)))


def static_cg_height(aircraft_dir, preset):
    """flight_model.cfg's [CONTACT_POINTS] static_cg_height in feet (the preset's, else common's),
    or None when neither file has one."""
    sections, _ = flight_model_sections(aircraft_dir, preset)
    value = cfg_value(sections, "CONTACT_POINTS", "static_cg_height")
    try:
        return float(value) if value not in (None, "") else None
    except ValueError:
        return None


GEAR_SIDES = ("nose", "left", "right")


def contact_points(aircraft_dir, preset):
    """flight_model.cfg's gear contact points (class 1, wheels): label -> dict in feet, common's
    points first, the preset's over them (point.N by point.N). The label is the point's Name:"..."
    (MSFS 2024's form) or, without one, its key (point.N, the older form).
    Each gear MSFS animates (GEAR_ANIMATIONS) gets a "role": nose, left or right. By the name when
    it says so (Nose..., Left..., Right...), else by where the point is among the wheels no name
    has claimed: nose the most forward one, left and right the outermost of the others on each
    side (a centre gear, on neither side, is none of them)."""
    sections, _ = flight_model_sections(aircraft_dir, preset)
    merged = {}
    for name, values in sections:
        if name == "CONTACT_POINTS":
            merged.update((k, v) for k, v in values.items() if k.startswith("point."))
    points = {}
    for key in sorted(merged, key=lambda k: (len(k), k)):
        value = merged[key]
        label = re.search(r'Name:\s*"?([^"#]+)"?', value)
        fields = (value.split("#Properties:")[-1] if "#Properties:" in value else value).split(",")
        try:
            numbers = [float(v) for v in fields[:10]]
        except ValueError:
            continue
        if len(numbers) == 10 and int(numbers[0]) == 1:
            points[label.group(1).strip() if label else key] = {
                "key": key, "forward": numbers[1], "right": numbers[2], "up": numbers[3], "wheel_radius": numbers[6],
                "static_compression": numbers[8], "max_static_ratio": numbers[9],
            }
    for side in GEAR_SIDES:  # by name first
        named = [p for label, p in points.items() if label != p["key"] and side in label.lower() and "role" not in p]
        if named:
            named[0]["role"] = side
    roles = {p["role"] for p in points.values() if "role" in p}
    free = [p for p in points.values() if "role" not in p]
    if "nose" not in roles and free:
        nose = max(free, key=lambda p: p["forward"])
        nose["role"] = "nose"
        free.remove(nose)
    if "left" not in roles and any(p["right"] < 0 for p in free):
        min((p for p in free if p["right"] < 0), key=lambda p: p["right"])["role"] = "left"
    if "right" not in roles and any(p["right"] > 0 for p in free):
        max((p for p in free if p["right"] > 0), key=lambda p: p["right"])["role"] = "right"
    return points


# --- glTF -------------------------------------------------------------------------------------

COMPONENTS = {5120: "b", 5121: "B", 5122: "h", 5123: "H", 5125: "I", 5126: "f"}
WIDTH = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT2": 4, "MAT3": 9, "MAT4": 16}


class Gltf:
    """A .gltf's JSON and its buffers, read-only (a .bin is mapped, never copied; a data: URI's
    bytes are decoded)."""

    def __init__(self, path):
        self.path = os.path.abspath(path)
        with open(self.path, encoding="utf-8") as f:
            self.json = json.load(f)
        self._buffers = {}  # buffer index: (open file or None, mmap or bytes)

    def buffer_uri(self, index=0):
        buffers = self.json.get("buffers") or []
        if not 0 <= index < len(buffers):
            raise ValueError("%s: no buffer %d (it has %d)" % (self.path, index, len(buffers)))
        uri = buffers[index].get("uri")
        if not uri:
            raise ValueError("%s: buffer %d has no uri (a .glb's own binary chunk, or none at all): only a .gltf "
                             "whose buffers are files or data: URIs is read" % (self.path, index))
        return uri

    def buffer_path(self, index=0):
        """Buffer index's file (absolute), or None when its uri is a data: URI (its bytes are in the .gltf)."""
        uri = self.buffer_uri(index)
        if uri.startswith("data:"):
            return None
        return os.path.normpath(os.path.join(os.path.dirname(self.path), urllib.parse.unquote(uri)))

    def data(self, index=0):
        """Buffer index's bytes (mapped)."""
        if index not in self._buffers:
            path = self.buffer_path(index)
            if path is None:
                self._buffers[index] = (None, base64.b64decode(self.buffer_uri(index).split(",", 1)[1]))
            else:
                f = open(path, "rb")
                try:
                    self._buffers[index] = (f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ))
                except BaseException:
                    f.close()
                    raise
        return self._buffers[index][1]

    def rest_world(self):
        """Every node's 4x4 (rows) in the model, unposed (cached)."""
        if getattr(self, "_rest", None) is None:
            self._rest = world_matrices(self.json)
        return self._rest

    def close(self):
        for f, data in self._buffers.values():
            if f is not None:
                data.close()
                f.close()
        self._buffers = {}

    def accessor(self, index):
        """An accessor's elements as tuples (small ones: animation keys)."""
        a = self.json["accessors"][index]
        view = self.json["bufferViews"][a["bufferView"]]
        fmt = "<%d%s" % (WIDTH[a["type"]], COMPONENTS[a["componentType"]])
        size = struct.calcsize(fmt)
        stride = view.get("byteStride") or size
        start = view.get("byteOffset", 0) + a.get("byteOffset", 0)
        data = self.data(view.get("buffer", 0))
        out = [struct.unpack_from(fmt, data, start + i * stride) for i in range(a["count"])]
        if a.get("normalized") and a["componentType"] != 5126:
            top = float((1 << (8 * struct.calcsize(COMPONENTS[a["componentType"]]) - (1 if COMPONENTS[a["componentType"]].islower() else 0))) - 1)
            out = [tuple(max(v / top, -1.0) for v in row) for row in out]
        return out

    def array(self, index, first=0, count=None):
        """An accessor's elements first .. first + count (all of them by default) as a numpy array
        (count x width), float64. Only those are read and converted: the primitives that share one
        large accessor (primitive_range()) each read their own slice of it."""
        a = self.json["accessors"][index]
        count = a["count"] - first if count is None else count
        if first < 0 or count < 0 or first + count > a["count"]:
            raise ValueError("%s: accessor %d has %d elements, not %d from %d" % (self.path, index, a["count"], count, first))
        view = self.json["bufferViews"][a["bufferView"]]
        dtype = np.dtype("<" + COMPONENTS[a["componentType"]])
        width = WIDTH[a["type"]]
        stride = view.get("byteStride") or dtype.itemsize * width
        start = view.get("byteOffset", 0) + a.get("byteOffset", 0) + first * stride
        raw = np.ndarray((count, width), dtype, buffer=self.data(view.get("buffer", 0)), offset=start, strides=(stride, dtype.itemsize))
        out = raw.astype(np.float64)
        del raw  # no view left on the mapped file: close() can unmap it
        if a.get("normalized") and a["componentType"] != 5126:
            out /= float(np.iinfo(dtype).max)
        return out


# MSFS's optimised glTF (ASOBO_asset_optimized) lets a mesh's primitives share one vertex accessor
# and one index accessor, each primitive drawing only its slice of them, as its
# extras.ASOBO_primitive says: PrimitiveCount triangles from StartIndex in the indices, each index
# counted from BaseVertexIndex in the vertices (VertexCount of them). Read as glTF says, every such
# primitive would draw all the indices against the first vertices: the A350-1000's fuselage skin
# then ends 8 m ahead of the wing, an engine's nacelle is torn. Everything here reads a primitive
# through its slice, and prepare_gltf() gives Blender each slice as accessors of its own.

def primitive_slice(gltf_json, primitive):
    """((first vertex, vertex count, first index, index count), problem) of a primitive in its
    accessors: its ASOBO_primitive slice, problem None; or the whole accessors, glTF's own reading,
    problem None when it has no slice and, when its slice does not fit in them, what is wrong with
    it (prepare_gltf() counts those; build_holdout() warns: such a primitive may well be drawn wrong)."""
    accessors = gltf_json["accessors"]
    vertices = accessors[primitive["attributes"]["POSITION"]]["count"]
    indices = accessors[primitive["indices"]]["count"] if "indices" in primitive else vertices
    whole = (0, vertices, 0, indices)
    asobo = (primitive.get("extras") or {}).get("ASOBO_primitive") or {}
    if not asobo:
        return whole, None
    try:
        base = int(asobo.get("BaseVertexIndex", 0))
        count = int(asobo.get("VertexCount", vertices - base))
        start = int(asobo.get("StartIndex", 0)) if "indices" in primitive else base
        n = 3 * int(asobo["PrimitiveCount"]) if "PrimitiveCount" in asobo and "indices" in primitive else (indices - start if "indices" in primitive else count)
    except (TypeError, ValueError) as e:
        return whole, "not numbers (%s)" % e
    if min(base, start) < 0 or count <= 0 or n <= 0:
        return whole, "BaseVertexIndex %d, VertexCount %d, StartIndex %d, %d indices: none may be negative or empty" % (base, count, start, n)
    if base + count > vertices:
        return whole, "vertices %d .. %d past the accessor's %d" % (base, base + count, vertices)
    if start + n > indices:
        return whole, "indices %d .. %d past the accessor's %d" % (start, start + n, indices)
    return (base, count, start, n), None


def primitive_range(gltf_json, primitive):
    """(first vertex, vertex count, first index, index count) of a primitive in its accessors: its
    ASOBO_primitive slice, or the whole accessors (also when the slice does not fit in them: see
    primitive_slice())."""
    return primitive_slice(gltf_json, primitive)[0]


def primitive_attribute(gltf, primitive, name):
    """A primitive's vertex attribute (numpy, float64), only its slice (primitive_range())."""
    base, count, _, _ = primitive_range(gltf.json, primitive)
    return gltf.array(primitive["attributes"][name], base, count)


def primitive_indices(gltf, primitive):
    """A primitive's triangles' vertex indices (numpy int64, flat), into its slice of the vertices."""
    base, count, start, n = primitive_range(gltf.json, primitive)
    if "indices" not in primitive:
        return np.arange(count, dtype=np.int64)
    return gltf.array(primitive["indices"], start, n).astype(np.int64).ravel()


def quaternion_matrix(q):
    x, y, z, w = q
    return [
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ]


def node_local(node, override=None):
    """A node's 4x4 (rows), from its TRS (an override's T, R or S first) or its matrix."""
    override = override or {}
    if "matrix" in node and not override:
        m = node["matrix"]  # column major
        return [[m[c * 4 + r] for c in range(4)] for r in range(4)]
    t = override.get("translation", node.get("translation", (0.0, 0.0, 0.0)))
    r = override.get("rotation", node.get("rotation", (0.0, 0.0, 0.0, 1.0)))
    s = override.get("scale", node.get("scale", (1.0, 1.0, 1.0)))
    rot = quaternion_matrix(r)
    return [[rot[i][0] * s[0], rot[i][1] * s[1], rot[i][2] * s[2], t[i]] for i in range(3)] + [[0.0, 0.0, 0.0, 1.0]]


def mat_mul(a, b):
    return [[sum(a[i][k] * b[k][j] for k in range(4)) for j in range(4)] for i in range(4)]


IDENTITY = [[1.0 if i == j else 0.0 for j in range(4)] for i in range(4)]


def parents_of(gltf_json):
    parents = {}
    for i, node in enumerate(gltf_json.get("nodes", [])):
        for child in node.get("children", []):
            parents[child] = i
    return parents


def world_matrices(gltf_json, overrides=None):
    """Every node's 4x4 in the model (rows), its animated parts posed by overrides {node: {path: value}}."""
    overrides = overrides or {}
    nodes = gltf_json.get("nodes", [])
    parents = parents_of(gltf_json)
    world = [None] * len(nodes)

    def get(i):
        if world[i] is None:
            local = node_local(nodes[i], overrides.get(i))
            world[i] = mat_mul(get(parents[i]), local) if i in parents else local
        return world[i]

    for i in range(len(nodes)):
        get(i)
    return world


def find_node(gltf_json, name):
    for i, node in enumerate(gltf_json.get("nodes", [])):
        if node.get("name") == name or ((node.get("extensions") or {}).get("ASOBO_unique_id") or {}).get("id") == name:
            return i
    return None


def _slerp(a, b, f):
    dot = sum(x * y for x, y in zip(a, b))
    if dot < 0:
        b, dot = [-x for x in b], -dot
    if dot > 0.9995:
        out = [x + (y - x) * f for x, y in zip(a, b)]
    else:
        theta = math.acos(min(1.0, dot))
        s = math.sin(theta)
        wa, wb = math.sin((1 - f) * theta) / s, math.sin(f * theta) / s
        out = [x * wa + y * wb for x, y in zip(a, b)]
    n = math.sqrt(sum(x * x for x in out)) or 1.0
    return tuple(x / n for x in out)


def sample(times, values, t, path, interpolation="LINEAR"):
    """A sampler's value at t (clamped to its keys): LINEAR (slerp for rotations) or STEP."""
    if interpolation == "CUBICSPLINE":
        values = values[1::3]  # the values themselves, without the tangents
    if t <= times[0]:
        return tuple(values[0])
    if t >= times[-1]:
        return tuple(values[-1])
    lo, hi = 0, len(times) - 1
    while hi - lo > 1:
        mid = (lo + hi) // 2
        if times[mid] <= t:
            lo = mid
        else:
            hi = mid
    if interpolation == "STEP":
        return tuple(values[lo])
    f = (t - times[lo]) / (times[hi] - times[lo])
    if path == "rotation":
        return _slerp(values[lo], values[hi], f)
    return tuple(x + (y - x) * f for x, y in zip(values[lo], values[hi]))


def clip_share(key):
    """A key given as a share of its animation's clip ("50%"), as a fraction (0.5); None for a keyframe."""
    if isinstance(key, str) and key.strip().endswith("%"):
        return float(key.strip()[:-1]) / 100.0
    return None


def animation_pose(gltf, keys, played=None):
    """The nodes' TRS with animations at keyframes: keys {animation name (any case): keyframe}, a
    keyframe being a number (the clip's own, KEY_FPS a second; past the clip's end, its end) or a
    share of the clip, "N%". The share is how MSFS reads a behaviour's code: over the animation's
    Length, whatever the clip's own length (the A350's rudder: code 50 of 100, centred, is the
    middle of a 2-key clip). played: the animations (lower case) that may be posed, the others left
    as exported (posed_animations(): those MSFS plays); None: any.
    Returns ({node: {path: value}}, {animation name: keyframe used})."""
    wanted = {name.lower(): key for name, key in keys.items()}
    overrides, used = {}, {}
    for animation in gltf.json.get("animations", []):
        key = wanted.get(animation.get("name", "").lower())
        if key is None or (played is not None and animation.get("name", "").lower() not in played):
            continue
        used[animation["name"]] = key
        samplers = {}
        for channel in animation["channels"]:
            sampler = animation["samplers"][channel["sampler"]]
            if channel["sampler"] not in samplers:
                samplers[channel["sampler"]] = ([t[0] for t in gltf.accessor(sampler["input"])], gltf.accessor(sampler["output"]))
        share = clip_share(key)
        if share is not None:
            end = max((times[-1] for times, _ in samplers.values()), default=0.0)
            t = min(max(share, 0.0), 1.0) * end
        else:
            t = float(key) / KEY_FPS
        for channel in animation["channels"]:
            target = channel["target"]
            if target.get("node") is None or target["path"] not in ("translation", "rotation", "scale"):
                continue
            sampler = animation["samplers"][channel["sampler"]]
            times, values = samplers[channel["sampler"]]
            value = sample(times, values, t, target["path"], sampler.get("interpolation", "LINEAR"))
            overrides.setdefault(target["node"], {})[target["path"]] = value
    return overrides, used


def animation_names(gltf_json):
    return [a.get("name", "") for a in gltf_json.get("animations", [])]


def posed_animations(names, played):
    """Of a part's glTF animations (names), the ones MSFS plays, which alone are posed (lower case):
    those its behaviours name (played: behavior_animations()). When that is not known (None): all,
    but a gear's single clip (Gear_N) where the model also has the two that replaced it
    (gear_clip_keys(): Gear_N_Deploy and Gear_N_Compression), one way or the other, not both."""
    lower = {name.lower() for name in names}
    if played is not None:
        return lower & set(played)
    return lower - {a for a in GEAR_ANIMATIONS if all(a + s in lower for s in GEAR_SPLIT)}


def skipped_nodes(gltf_json, chocks=False):
    """{node: why} for the nodes whose meshes are left out, children with their parents."""
    nodes = gltf_json.get("nodes", [])
    parents = parents_of(gltf_json)
    out = {}

    def why(i):
        name = nodes[i].get("name", "")
        if chocks and CHOCKS.search(name):
            return None
        for pattern, reason in SKIP_NODES:
            if pattern.search(name):
                return "%s (%s)" % (reason, name)
        return None

    for i in range(len(nodes)):
        chain, j = [], i
        while j is not None:
            chain.append(j)
            j = parents.get(j)
        for j in chain:
            reason = why(j)
            if reason:
                if chocks and any(CHOCKS.search(nodes[k].get("name", "")) for k in chain):
                    reason = None  # a chock under a ground-equipment group: kept when chocks are asked for
                if reason:
                    out[i] = reason
                break
    return out


def _invisible_materials(gltf_json):
    """The materials MSFS never draws: ASOBO_material_invisible (collision and click shapes,
    occluders) and the fully transparent (BLEND with a base colour alpha of 0: the gear's
    "Invisible" springs and wires, kept for their shadows)."""
    out = set()
    for i, material in enumerate(gltf_json.get("materials", [])):
        extensions = material.get("extensions") or {}
        alpha = ((material.get("pbrMetallicRoughness") or {}).get("baseColorFactor") or [1.0, 1.0, 1.0, 1.0])[3]
        if "ASOBO_material_invisible" in extensions or (material.get("alphaMode") == "BLEND" and alpha <= 0.0):
            out.add(i)
    return out


def _all_extensions(value, found, where=""):
    if isinstance(value, dict):
        for key, item in value.items():
            if key == "extensions" and isinstance(item, dict):
                for name in item:
                    found.setdefault(name, set()).add(where or "asset")
            _all_extensions(item, found, where if key == "extensions" else (key if not where else where))
    elif isinstance(value, list):
        for item in value:
            _all_extensions(item, found, where)


# --- skins: which space a skinned mesh's vertices are in ---------------------------------------
#
# glTF says a skinned mesh's vertex v ends up at sum(w * W(joint) * IBM(joint) * v), the node's own
# transform ignored; MSFS's exporter writes IBM(joint) = inv(W(joint)) * W(node), so at rest that is
# W(node) * v: the vertices in the node's space. Many of this model's skinned meshes are not: their
# vertices are already in the model's space (the gear's springs and wires, the left wing's pylon
# and flap tracks), in their skeleton root's (most of the right wing: flaps, spoilers, ailerons,
# pylon, a root turned 180 degrees about X) or in an ancestor's (the tyres: in the wheel axle's,
# 0.72 m from where W(node) puts them, see A350_MLG_Wheel_* which are not skinned). MSFS draws them
# right, so it does not read them as glTF says. Rather than guess its rule, each skinned mesh's
# space is taken as the one (its node, the model, each ancestor, the skin's skeleton, its joints and
# theirs) that puts its vertices, unposed, nearest the joints that move them, among the ones that
# put them on the aircraft's unskinned meshes about as much as the best one does (choose_space()).
# The node's own space is kept on a near tie.

SPACE_VOXEL = 0.3  # m: "on the unskinned meshes" = within a voxel of one of their vertices
SPACE_SAMPLE = 4000  # vertices per mesh looked at


def _voxel_keys(points, size, offset=(0, 0, 0)):
    q = np.floor(points / size).astype(np.int64) + (1 << 20)
    return ((q[:, 0] + offset[0]) << 42) | ((q[:, 1] + offset[1]) << 21) | (q[:, 2] + offset[2])


def near_fraction(points, occupied, size=SPACE_VOXEL):
    """The share of points within a voxel (26 neighbours) of an occupied one; occupied: sorted keys."""
    if not len(points) or not len(occupied):
        return 0.0
    hit = np.zeros(len(points), dtype=bool)
    for dx in (-1, 0, 1):
        for dy in (-1, 0, 1):
            for dz in (-1, 0, 1):
                keys = _voxel_keys(points, size, (dx, dy, dz))
                at = np.minimum(np.searchsorted(occupied, keys), len(occupied) - 1)
                hit |= occupied[at] == keys
    return float(hit.mean())


def choose_space(candidates, tie=0.05):
    """candidates: [(label, matrix, joint distance, near fraction)], the node's own first.
    The nearest the joints among those near the unskinned meshes about as much as the best (when
    any is: 0.3 or more), unless that is far worse at the joints than the nearest of all: more than
    twice, or twice + 1 m when it is also much nearer the unskinned meshes (by 0.5 or more; few
    unskinned meshes are near the wing's leading edge, so there "near" says little). Then the
    nearest. The node's own kept unless another is nearer by more than tie (m) or 2 %."""
    nearest = min(candidates, key=lambda c: c[2])
    top = max(c[3] for c in candidates)
    pool = [c for c in candidates if c[3] >= top - 0.2] if top >= 0.3 else list(candidates)
    best = min(pool, key=lambda c: c[2])
    slack = 1.0 if best[3] - nearest[3] >= 0.5 else 0.0
    if best[2] > 2 * nearest[2] + slack:
        pool, best = list(candidates), nearest
    own = candidates[0]
    if own in pool and own[2] <= best[2] + max(tie, 0.02 * best[2]):
        return own
    return best


def _used_vertices(gltf, primitive):
    """The vertices a primitive's triangles use, as indices into its slice (primitive_range()) of
    its vertex accessors: not every vertex of the slice need be used."""
    return np.unique(primitive_indices(gltf, primitive))


def _static_points(gltf, chocks=False, placement=None, most=50000):
    """The unskinned meshes' vertices, unposed (at most `most` a primitive), placed by placement."""
    source = gltf.json
    world = gltf.rest_world()
    skipped = skipped_nodes(source, chocks)
    invisible = _invisible_materials(source)
    place = np.array(placement if placement is not None else IDENTITY)
    out = []
    for i, node in enumerate(source.get("nodes", [])):
        if "mesh" not in node or "skin" in node or i in skipped:
            continue
        m = place @ np.array(world[i])
        for primitive in source["meshes"][node["mesh"]]["primitives"]:
            if primitive.get("material") not in invisible:
                used = _used_vertices(gltf, primitive)
                p = primitive_attribute(gltf, primitive, "POSITION")[used[:: max(1, len(used) // most)]]
                out.append(p @ m[:3, :3].T + m[:3, 3])
    return np.vstack(out) if out else np.zeros((0, 3))


def static_anchor(parts, gltfs, place, chocks=False):
    """The voxels (sorted keys) the whole aircraft's unskinned meshes are in, unposed, in the
    exterior model's frame: what skin_spaces() checks a skinned mesh against (a pylon's place is
    by its engine, another part)."""
    points = [_static_points(gltfs[part], chocks, place[part]) for part in parts]
    points = np.vstack(points) if points else np.zeros((0, 3))
    return np.unique(_voxel_keys(points, SPACE_VOXEL)) if len(points) else np.zeros(0, dtype=np.int64)


def skin_spaces(gltf, chocks=False, anchor=None, placement=None):
    """{node: {space, matrix (4x4 rows, unposed), joint_distance, near, node_joint_distance, node_near}}
    for the skinned meshes whose vertices are not in their node's space (see above). anchor: the
    voxels of static_anchor(), with placement the part's (placements()); without one, the part's
    own unskinned meshes. Cached on gltf: the first call's answer is the one kept."""
    cache = getattr(gltf, "_spaces", None)
    if cache is not None and cache[0] == chocks:
        return cache[1]
    source = gltf.json
    nodes = source.get("nodes", [])
    world = [np.array(m) for m in gltf.rest_world()]
    parents = parents_of(source)
    skipped = skipped_nodes(source, chocks)
    invisible = _invisible_materials(source)
    if anchor is None:
        anchor, placement = np.unique(_voxel_keys(_static_points(gltf, chocks), SPACE_VOXEL)), None
    place = np.array(placement if placement is not None else IDENTITY)

    def primitives(node):
        return [p for p in source["meshes"][node["mesh"]]["primitives"] if p.get("material") not in invisible]

    out = {}
    for i, node in enumerate(nodes):
        if "mesh" not in node or "skin" not in node or i in skipped:
            continue
        skin = source["skins"][node["skin"]]
        points, at = [], []
        for primitive in primitives(node):
            attributes = primitive["attributes"]
            if "JOINTS_0" not in attributes or "WEIGHTS_0" not in attributes:
                continue
            used = _used_vertices(gltf, primitive)
            used = used[:: max(1, len(used) // SPACE_SAMPLE)]
            joints = primitive_attribute(gltf, primitive, "JOINTS_0")[used].astype(int)
            weights = primitive_attribute(gltf, primitive, "WEIGHTS_0")[used]
            first = joints[np.arange(len(joints)), weights.argmax(axis=1)] if weights.shape[1] > 1 else joints[:, 0]
            points.append(primitive_attribute(gltf, primitive, "POSITION")[used])
            at.append(np.array([world[skin["joints"][k]][:3, 3] for k in first]).reshape(-1, 3))
        if not points:
            continue
        p, at = np.vstack(points), np.vstack(at)
        # The frames looked at: the node's, the model's, the node's ancestors', the skin's skeleton's,
        # its joints' and their ancestors' (the wing's spoilers are in its first flex bone's).
        candidates = [("node", world[i]), ("model", np.eye(4))]
        seen = {i}

        def add(kind, j):
            if j is not None and j not in seen:
                seen.add(j)
                candidates.append(("%s %s" % (kind, nodes[j].get("name", j)), world[j]))

        j, depth = parents.get(i), 1
        while j is not None:
            add("parent" if depth == 1 else "ancestor", j)
            j, depth = parents.get(j), depth + 1
        add("skeleton", skin.get("skeleton"))
        for joint in skin["joints"]:
            add("joint", joint)
        for joint in skin["joints"]:
            j = parents.get(joint)
            while j is not None:
                add("joints' ancestor", j)
                j = parents.get(j)
        unique = []
        for label, m in candidates:
            if not any(np.allclose(m, u[1], atol=1e-4) for u in unique):
                unique.append((label, m))
        if len(unique) == 1:
            continue
        distances = []
        for label, m in unique:
            q = p @ m[:3, :3].T + m[:3, 3]
            distances.append(float(np.linalg.norm(q - at, axis=1).mean()))
        bound = 2 * min(distances) + 1.0  # choose_space() takes none further from the joints
        scored = []
        for k, (label, m) in enumerate(unique):
            if k and distances[k] > bound:
                continue
            placed = p @ (place @ m)[:3, :3].T + (place @ m)[:3, 3]
            scored.append((label, m, distances[k], near_fraction(placed, anchor)))
        best = choose_space(scored)
        if best is not scored[0]:
            out[i] = {"name": nodes[i].get("name", str(i)), "space": best[0], "matrix": best[1].tolist(),
                      "joint_distance": round(best[2], 3), "near": round(best[3], 3),
                      "node_joint_distance": round(scored[0][2], 3), "node_near": round(scored[0][3], 3)}
    gltf._spaces = (chocks, out)
    return out


def inverse_binds(gltf, node_index, spaces):
    """A skinned node's inverse bind matrices (numpy 4x4 each): the file's, or, for a node in
    spaces, inv(W(joint) unposed) * W(space), so its vertices are read in that space."""
    source = gltf.json
    skin = source["skins"][source["nodes"][node_index]["skin"]]
    if node_index in spaces:
        rest = gltf.rest_world()
        space = np.array(spaces[node_index]["matrix"])
        return [np.linalg.inv(np.array(rest[j])) @ space for j in skin["joints"]]
    if "inverseBindMatrices" not in skin:
        return [np.eye(4) for _ in skin["joints"]]
    return [np.array(m, dtype=np.float64).reshape(4, 4).T for m in gltf.accessor(skin["inverseBindMatrices"])]


# --- fans: a solid disc where MSFS draws a spinning blade -------------------------------------
#
# MSFS draws a mesh whose material's code is Propeller (extras.ASOBO_material_code) as a spinning
# blade, its blades blurred into a disc that the video shows solid. The A350's fans are such
# meshes (A35K_EXT_ENG_Spinner_Left with its A359 and _LOW twins, the right engine's alike): their
# 22 still blades leave gaps a holdout sees through (take-20261219-220522, picture 105: nine slits,
# about 660 pixels, through the left engine's bypass duct to the night behind). So each fan gets a
# solid disc on its axis, in the plane of its blade tips' trailing edge (the A350's: 1.331 m ahead
# of the engine model's origin, 5 cm ahead of the blade roots' rearmost point), where the duct
# round the fan (1.547 m inside, the cowl 2.106 m outside) surrounds it: hidden in the nacelle,
# the gaps closed. The disc hangs on the fan's node, posed as it is, and is baked into its part
# like any of the part's meshes (the same mode, the same rays, taken away with it).

FAN_MATERIAL_CODE = "propeller"  # extras.ASOBO_material_code, in any case
FAN_DISC_RADIUS = 1.50  # m, at most: the A350's blades reach 1.502 m (a smaller propeller's disc is its blades' own)
FAN_DISC_SEGMENTS = 128  # the disc's rim's sides: 0.45 mm inside the circle between corners
FAN_DISC_TIPS = 0.9  # the blade tips: the vertices this share of the blades' reach from the axis, or more
FAN_DISC_SAME = 0.02  # m: two discs whose centres are this near, on parallel axes, are one fan's
FAN_DISC_TOLERANCE = 0.05  # m: blades reaching past FAN_DISC_RADIUS by more are warned of


def propeller_materials(gltf_json):
    """The materials MSFS draws as a spinning propeller or fan: extras.ASOBO_material_code Propeller."""
    out = set()
    for i, material in enumerate(gltf_json.get("materials", [])):
        code = (material.get("extras") or {}).get("ASOBO_material_code")
        if isinstance(code, str) and code.strip().lower() == FAN_MATERIAL_CODE:
            out.add(i)
    return out


def fan_discs(gltf, chocks=False):
    """The solid discs a model's fans want (see above): one for each node whose meshes are kept
    (skipped_nodes()) with a primitive of a Propeller material (propeller_materials(); not one MSFS
    never draws), unless an earlier node's disc is the same fan's (centres FAN_DISC_SAME apart or
    less, axes parallel: the A350's A35K, A359 and _LOW blades). Each is read from its blades,
    unposed, in the model: the axis the one they spread least along (towards the nose, glTF +Z),
    through their mean; the disc in the plane of the blade tips' (FAN_DISC_TIPS) rearmost point, of
    radius FAN_DISC_RADIUS (never past the blades' own reach), FAN_DISC_SEGMENTS triangles from its
    centre, facing aft (Blender draws a face's back as its front: it is seen from both sides).
    Returns (discs, problems): each disc {"node", "name", "centre", "axis" (the model's, unposed),
    "radius", "blades" (how far they reach from the axis), "local" ((1 + FAN_DISC_SEGMENTS) x 3: the
    centre, then the rim, in the node's space), "triangles" (FAN_DISC_SEGMENTS x 3), "same_fan" (the
    other nodes it is the disc of)}; problems: what may leave a fan's gaps open (prepare_warnings()
    warns of them). Cached on gltf, as skin_spaces()."""
    cache = getattr(gltf, "_fan_discs", None)
    if cache is not None and cache[0] == chocks:
        return cache[1]
    source = gltf.json
    propellers = propeller_materials(source) - _invisible_materials(source)
    discs, problems = [], []
    skipped = skipped_nodes(source, chocks)
    for i, node in enumerate(source.get("nodes", [])):
        if "mesh" not in node or i in skipped:
            continue
        primitives = [p for p in source["meshes"][node["mesh"]]["primitives"] if p.get("material") in propellers]
        if not primitives:
            continue
        name = node.get("name", str(i))
        if "skin" in node:  # its vertices' space is skin_spaces()' guess, the disc's would be too
            problems.append("%s: a skinned mesh with a Propeller material: no fan disc, the gaps between its blades left open" % name)
            continue
        m = np.array(gltf.rest_world()[i])
        points = np.vstack([primitive_attribute(gltf, p, "POSITION")[_used_vertices(gltf, p)] for p in primitives])
        points = points @ m[:3, :3].T + m[:3, 3]
        if len(points) < 3:
            continue
        mean = points.mean(axis=0)
        axis = np.linalg.eigh(np.cov((points - mean).T))[1][:, 0]  # the least spread: the blades turn across it
        if axis[2] < 0:
            axis = -axis
        along = (points - mean) @ axis
        reach = np.linalg.norm((points - mean) - np.outer(along, axis), axis=1)
        blades = float(reach.max())
        centre = mean + axis * float(along[reach >= FAN_DISC_TIPS * blades].min())
        same = next((d for d in discs if np.linalg.norm(d["centre"] - centre) <= FAN_DISC_SAME and abs(d["axis"] @ axis) >= 0.999), None)
        if same is not None:
            same["same_fan"].append(name)
            continue
        if blades > FAN_DISC_RADIUS + FAN_DISC_TOLERANCE:
            problems.append("%s: its blades reach %.3f m from their axis, past the fan disc's %.2f m (FAN_DISC_RADIUS): "
                            "the gaps between their tips left open" % (name, blades, FAN_DISC_RADIUS))
        radius = min(FAN_DISC_RADIUS, blades)
        u = np.cross(axis, np.eye(3)[int(np.argmin(np.abs(axis)))])
        u /= np.linalg.norm(u)
        v = np.cross(axis, u)  # u, v, axis: right-handed
        turn = 2 * np.pi * np.arange(FAN_DISC_SEGMENTS) / FAN_DISC_SEGMENTS
        model = np.vstack([centre, centre + radius * (np.outer(np.cos(turn), u) + np.outer(np.sin(turn), v))])
        inverse = np.linalg.inv(m)
        k = np.arange(FAN_DISC_SEGMENTS)
        discs.append({"node": i, "name": name, "centre": centre, "axis": axis, "radius": radius, "blades": blades,
                      "local": model @ inverse[:3, :3].T + inverse[:3, 3],
                      "triangles": np.column_stack([np.zeros_like(k), 1 + (k + 1) % FAN_DISC_SEGMENTS, 1 + k]),  # aft
                      "same_fan": []})
    gltf._fan_discs = (chocks, (discs, problems))
    return discs, problems


def fan_disc_name(disc):
    return "Polaris fan disc (%s)" % disc["name"]


def prepare_gltf(gltf, overrides=None, chocks=False):
    """A copy of the glTF's JSON that Blender's importer takes cleanly, with only what a holdout
    needs, and what was done to it. The .bin is not copied: the copy's buffer is the original's
    absolute path, plus (when needed) a small data: buffer of skin weights made whole.
    - extensionsRequired MSFT_texture_dds (DDS textures) and every ASOBO_* extension: gone, with
      the materials, textures, images and samplers that carry them (a holdout has no surface);
    - attributes: POSITION, and JOINTS_0 / WEIGHTS_0 where skinned; MSFS packs NORMAL and
      TANGENT as 4 bytes, TEXCOORD_n as half floats in SHORTs and COLOR_n as half floats, none of
      which glTF allows: Blender would misread them, and a holdout needs none (normals are made
      from the faces);
    - WEIGHTS_0 that is one FLOAT per vertex (a rigid skin: one joint, weight 1): made VEC4
      (w, 0, 0, 0), the same skin in a form glTF allows;
    - primitives that share their accessors, each drawing a slice of them (extras.ASOBO_primitive,
      see primitive_range()): accessors of their own over their slice, in the same buffer views;
      a slice that does not fit its accessors: the whole accessors, as glTF reads them, each such
      primitive listed in report["slice_fallbacks"] (build_holdout() warns of them);
    - every buffer that is a file: its absolute path (a data: URI kept as it is);
    - primitives with a material MSFS never draws (_invisible_materials(): ASOBO_material_invisible,
      or fully transparent): left out;
    - nodes skipped_nodes() names: their meshes left out (the nodes stay, empty);
    - skinned meshes whose vertices are not in their node's space (skin_spaces()): a skin of their
      own, the same joints, inverse bind matrices that read them in the space they are in;
    - animations: gone, each node posed at overrides instead (animation_pose());
    - each fan (fan_discs()): a solid disc, a node of its own (fan_disc_name()) under the fan's, the
      only nodes and meshes added (after all the others: every index the file had stays as it was),
      report["fan_discs"]; nothing added where no material is a Propeller one."""
    source = gltf.json
    out = copy.deepcopy({k: v for k, v in source.items() if k not in ("materials", "textures", "images", "samplers", "animations")})
    report = {"extensions": {}, "attributes_dropped": {}, "weights_widened": 0, "primitive_slices": 0, "slice_fallbacks": [],
              "invisible_primitives": 0, "skipped_nodes": {}, "posed_nodes": 0, "skin_spaces": {}, "fan_discs": [],
              "fan_disc_problems": []}
    _all_extensions(source, report["extensions"])
    report["extensions"] = {name: sorted(where) for name, where in sorted(report["extensions"].items())}
    report["extensions_required"] = list(source.get("extensionsRequired") or [])
    out.pop("extensionsRequired", None)
    out.pop("extensionsUsed", None)

    def strip(value):
        if isinstance(value, dict):
            value.pop("extensions", None)
            value.pop("extras", None)
            for item in value.values():
                strip(item)
        elif isinstance(value, list):
            for item in value:
                strip(item)

    strip(out)
    out["asset"] = {"version": "2.0", "generator": "polaris_cam_a350_holdout from " + str(source["asset"].get("generator", ""))}

    # The buffers stay where they are: the copy is written elsewhere, so each one in a file is named
    # by its absolute path (a data: URI is the bytes themselves, kept as it is).
    out.setdefault("buffers", [])
    for i, buffer in enumerate(source.get("buffers") or []):
        path = gltf.buffer_path(i)  # a buffer without a uri: a clear ValueError
        if path is not None:
            out["buffers"][i] = {"byteLength": buffer["byteLength"], "uri": urllib.parse.quote(path.replace("\\", "/"), safe="/:")}

    invisible = _invisible_materials(source)
    extra = bytearray()
    extra_buffer = len(out["buffers"])
    widened, sliced = {}, {}

    def slice_accessor(index, first, count):
        """A new accessor over count elements of out's accessor index from element first, in the
        same buffer view (nothing copied)."""
        key = (index, first, count)
        if key not in sliced:
            a = dict(out["accessors"][index])
            view = out["bufferViews"][a["bufferView"]]
            size = struct.calcsize("<%d%s" % (WIDTH[a["type"]], COMPONENTS[a["componentType"]]))
            a["byteOffset"] = a.get("byteOffset", 0) + first * (view.get("byteStride") or size)
            a["count"] = count
            a.pop("min", None)
            a.pop("max", None)
            if index < len(source["accessors"]) and a["type"] == "VEC3" and a["componentType"] == 5126:
                values = gltf.array(index, first, count)  # POSITION wants its bounds
                a["min"], a["max"] = values.min(axis=0).tolist(), values.max(axis=0).tolist()
            out["accessors"].append(a)
            sliced[key] = len(out["accessors"]) - 1
        return sliced[key]

    for m, mesh in enumerate(out.get("meshes", [])):
        kept = []
        for p, primitive in enumerate(mesh["primitives"]):
            if primitive.get("material") in invisible:
                report["invisible_primitives"] += 1
                continue
            original = source["meshes"][m]["primitives"][p]
            (first, count, start, n), problem = primitive_slice(source, original)
            if problem:
                report["slice_fallbacks"].append("mesh %d (%s) primitive %d: %s" % (m, mesh.get("name", ""), p, problem))
            whole = (first, count) == (0, source["accessors"][original["attributes"]["POSITION"]]["count"]) and (
                "indices" not in original or (start, n) == (0, source["accessors"][original["indices"]]["count"]))
            attributes = primitive["attributes"]
            for name in list(attributes):
                if name not in ("POSITION", "JOINTS_0", "WEIGHTS_0"):
                    a = source["accessors"][attributes.pop(name)]
                    label = "%s %s/%s" % (name, a["type"], {5120: "BYTE", 5121: "UNSIGNED_BYTE", 5122: "SHORT", 5123: "UNSIGNED_SHORT", 5125: "UNSIGNED_INT", 5126: "FLOAT"}[a["componentType"]])
                    report["attributes_dropped"][label] = report["attributes_dropped"].get(label, 0) + 1
            weights = attributes.get("WEIGHTS_0")
            if weights is not None and source["accessors"][weights]["type"] == "SCALAR":
                if weights not in widened:
                    values = [row[0] for row in gltf.accessor(weights)]
                    offset = len(extra)
                    for w in values:
                        extra += struct.pack("<4f", w, 0.0, 0.0, 0.0)
                    out["bufferViews"].append({"buffer": extra_buffer, "byteOffset": offset, "byteLength": 16 * len(values)})
                    out["accessors"].append({"bufferView": len(out["bufferViews"]) - 1, "componentType": 5126, "count": len(values), "type": "VEC4"})
                    widened[weights] = len(out["accessors"]) - 1
                    report["weights_widened"] += 1
                attributes["WEIGHTS_0"] = widened[weights]
            if not whole:  # its own slice of accessors it shares (primitive_range())
                for name in list(attributes):
                    attributes[name] = slice_accessor(attributes[name], first, count)
                if "indices" in primitive:
                    primitive["indices"] = slice_accessor(primitive["indices"], start, n)
                report["primitive_slices"] += 1
            primitive.pop("material", None)
            primitive.pop("targets", None)
            kept.append(primitive)
        mesh["primitives"] = kept
        mesh.pop("weights", None)

    skipped = skipped_nodes(source, chocks)
    spaces = skin_spaces(gltf, chocks)
    for i, space in sorted(spaces.items()):
        node = out["nodes"][i]
        offset = len(extra)
        for m in inverse_binds(gltf, i, spaces):
            extra += struct.pack("<16f", *m.T.ravel())  # column major
        count = (len(extra) - offset) // 64
        out["bufferViews"].append({"buffer": extra_buffer, "byteOffset": offset, "byteLength": len(extra) - offset})
        out["accessors"].append({"bufferView": len(out["bufferViews"]) - 1, "componentType": 5126, "count": count, "type": "MAT4"})
        skin = dict(out["skins"][node["skin"]], inverseBindMatrices=len(out["accessors"]) - 1)
        skin["name"] = "%s (%s space)" % (space["name"], space["space"])
        out["skins"].append(skin)
        node["skin"] = len(out["skins"]) - 1
        report["skin_spaces"][space["name"]] = {k: v for k, v in space.items() if k not in ("name", "matrix")}

    discs, report["fan_disc_problems"] = fan_discs(gltf, chocks)
    for disc in discs:  # its vertices and triangles in the data: buffer, a node under the fan's
        accessors = []
        for values, kind, component in ((np.asarray(disc["local"], dtype="<f4"), "VEC3", 5126),
                                        (np.asarray(disc["triangles"], dtype="<u4").ravel(), "SCALAR", 5125)):
            offset = len(extra)
            extra += values.tobytes()
            out["bufferViews"].append({"buffer": extra_buffer, "byteOffset": offset, "byteLength": len(extra) - offset})
            accessor = {"bufferView": len(out["bufferViews"]) - 1, "componentType": component, "count": len(values), "type": kind}
            if kind == "VEC3":
                accessor["min"], accessor["max"] = values.min(axis=0).tolist(), values.max(axis=0).tolist()
            out["accessors"].append(accessor)
            accessors.append(len(out["accessors"]) - 1)
        out["meshes"].append({"name": fan_disc_name(disc), "primitives": [{"attributes": {"POSITION": accessors[0]}, "indices": accessors[1], "mode": 4}]})
        out["nodes"].append({"name": fan_disc_name(disc), "mesh": len(out["meshes"]) - 1})
        out["nodes"][disc["node"]].setdefault("children", []).append(len(out["nodes"]) - 1)
        report["fan_discs"].append({"node": disc["name"], "radius": round(disc["radius"], 4), "blades": round(disc["blades"], 4),
                                    "centre": np.round(disc["centre"], 4).tolist(), "axis": np.round(disc["axis"], 5).tolist(),
                                    "faces": len(disc["triangles"]), "same_fan": list(disc["same_fan"])})
    if extra:
        out["buffers"].append({"byteLength": len(extra), "uri": "data:application/octet-stream;base64," + base64.b64encode(bytes(extra)).decode("ascii")})

    for i, node in enumerate(out.get("nodes", [])):
        if i in skipped and "mesh" in node:
            report["skipped_nodes"][node.get("name", str(i))] = skipped[i]
            node.pop("mesh", None)
            node.pop("skin", None)
        elif "mesh" in node and not out["meshes"][node["mesh"]]["primitives"]:
            node.pop("mesh", None)
            node.pop("skin", None)
        for path, value in (overrides or {}).get(i, {}).items():
            node.pop("matrix", None)
            node[path] = list(value)
            report["posed_nodes"] += 1
    # glTF wants every mesh to have a primitive, used or not.
    for mesh in out.get("meshes", []):
        if not mesh["primitives"]:
            mesh["primitives"] = [{"attributes": {"POSITION": next(iter(a for a in range(len(out["accessors"])) if out["accessors"][a]["type"] == "VEC3"))}, "mode": 0}]
    return out, report


def prepare_warnings(name, report):
    """What in prepare_gltf()'s report for part name may put the stand-in wrong: for build_holdout()'s warnings."""
    out = []
    fallbacks = report.get("slice_fallbacks") or []
    if fallbacks:
        out.append("%s: %d primitive(s) whose ASOBO_primitive slice does not fit their accessors, read whole as glTF says "
                   "(they may be drawn wrong, as a fuselage's skin is read that way): %s%s" % (
                       name, len(fallbacks), "; ".join(fallbacks[:3]), "; ..." if len(fallbacks) > 3 else ""))
    out += ["%s: %s" % (name, problem) for problem in report.get("fan_disc_problems") or []]
    return out


def placements(parts, gltfs, overrides=None):
    """Each part's 4x4 (rows) in the aircraft's exterior model: its parent's, times the node it
    hangs on in its parent's model (posed as that model is) or in a model merged into it
    ([MERGE_MODEL]), or the parent's origin when it names no node.
    gltfs: {part: Gltf}; overrides: {part: {node: {path: value}}}. Returns ({part: 4x4}, warnings):
    a part whose node is nowhere is put at its parent's origin, and warned of (it is then most
    likely in the wrong place: an engine at its wing's origin)."""
    overrides = overrides or {}
    out, warnings = {}, []
    worlds = {}
    for part in parts:  # parents come first (resolve_exterior's order)
        if part.parent is None:
            out[part] = [row[:] for row in IDENTITY]
            continue
        base = out[part.parent]
        if not part.node:
            out[part] = base
            continue
        parent = part.parent
        if parent not in worlds:
            worlds[parent] = world_matrices(gltfs[parent].json, overrides.get(parent))
        index = find_node(gltfs[parent].json, part.node)
        if index is not None:
            out[part] = mat_mul(base, worlds[parent][index])
            continue
        unread = []
        for merged in parent.merges:  # a node a [MERGE_MODEL] brought in
            try:
                with open(merged, encoding="utf-8") as f:
                    merged_json = json.load(f)
            except (OSError, ValueError) as e:
                unread.append("%s (%s)" % (merged, e))
                continue
            index = find_node(merged_json, part.node)
            if index is not None:
                out[part] = mat_mul(base, world_matrices(merged_json)[index])
                break
        else:
            warnings.append("%s: no node %s in %s%s (%s); put at %s's origin, most likely in the wrong place" % (
                part.name, part.node, parent.name, " or the models merged into it" if parent.merges else "",
                part.source or "its .cfg", parent.name))
            if unread:
                warnings.append("%s: merged model(s) not read: %s" % (parent.name, "; ".join(unread)))
            out[part] = base
    return out, warnings


# --- the gear on the ground ------------------------------------------------------------------

# From a glTF model point to the reference point's axes (right, forward, up), before the datum.
GLTF_TO_BODY = [[-1.0, 0.0, 0.0, 0.0], [0.0, 0.0, 1.0, 0.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0]]


def datum_matrix(datum_feet):
    """Reference point <- model origin, in the reference point's axes (right, forward, up): the
    datum is reference_datum_position (feet: forward, right, up) from the model's origin and the
    reference point is taken to be the datum (see the head of this file), so a point is the datum
    less far ahead, right and up from it than from the model's origin: minus the datum.
    Checked only with a datum of 0, 0, 0 (the A350's): see datum_warnings()."""
    forward, right, up = (v * FEET for v in datum_feet)
    m = [row[:] for row in IDENTITY]
    m[0][3], m[1][3], m[2][3] = -right, -forward, -up
    return m


def datum_warnings(datum_feet):
    """A datum that is not 0, 0, 0 moves the whole stand-in by it, a way not yet checked against MSFS."""
    if not any(abs(v) > 1e-9 for v in datum_feet):
        return []
    return ["reference_datum_position is %s ft (forward, right, up), not 0: the stand-in is moved by minus it "
            "(the reference point taken to be the datum), which has only been checked with a datum of 0 "
            "(the A350's); check the alignment, the sign may be the other way" % ", ".join("%g" % v for v in datum_feet)]


def mesh_points(gltf, overrides, placement, name_pattern=None, chocks=False):
    """Each kept mesh's vertices, posed (skins evaluated as glTF says, each in its skin_spaces()
    space), in the frame placement maps the part's model into (4x4 rows): [(node, node name,
    material name, numpy n x 3)], only the meshes under a node whose name matches name_pattern
    when one is given. A fan's disc (fan_discs()) as one more, after its fan's: (the fan's node,
    fan_disc_name(), "", its vertices), as prepare_gltf() gives it to Blender."""
    source = gltf.json
    world = world_matrices(source, overrides)
    skipped = skipped_nodes(source, chocks)
    spaces = skin_spaces(gltf, chocks)
    discs = {disc["node"]: disc for disc in fan_discs(gltf, chocks)[0]}
    invisible = _invisible_materials(source)
    materials = source.get("materials", [])
    nodes = source.get("nodes", [])
    parents = parents_of(source)
    place = np.array(placement)
    out = []
    for i, node in enumerate(nodes):
        if "mesh" not in node or i in skipped:
            continue
        if name_pattern is not None:
            chain, j = [], i
            while j is not None:
                chain.append(nodes[j].get("name", ""))
                j = parents.get(j)
            if not any(name_pattern.search(name) for name in chain):
                continue
        for primitive in source["meshes"][node["mesh"]]["primitives"]:
            if primitive.get("material") in invisible:
                continue
            used = _used_vertices(gltf, primitive)
            p = primitive_attribute(gltf, primitive, "POSITION")[used]
            p = np.hstack([p, np.ones((len(p), 1))])
            if "skin" in node and "JOINTS_0" in primitive["attributes"]:
                skin = source["skins"][node["skin"]]
                inverse = inverse_binds(gltf, i, spaces)
                joint_mats = np.array([np.array(world[j]) @ inverse[k] for k, j in enumerate(skin["joints"])])
                joints = primitive_attribute(gltf, primitive, "JOINTS_0")[used].astype(int)
                weights = primitive_attribute(gltf, primitive, "WEIGHTS_0")[used]
                if weights.shape[1] == 1:
                    weights = np.hstack([weights, np.zeros((len(weights), 3))])
                weights = weights / np.maximum(weights.sum(axis=1, keepdims=True), 1e-9)
                moved = np.zeros_like(p)
                for k in range(4):
                    m = joint_mats[joints[:, k]]
                    moved += weights[:, k : k + 1] * np.einsum("nij,nj->ni", m, p)
            else:
                moved = p @ np.array(world[i]).T
            material = materials[primitive["material"]].get("name", "") if "material" in primitive and primitive["material"] < len(materials) else ""
            out.append((i, node.get("name", ""), material, (moved @ place.T)[:, :3]))
        if i in discs:
            m = place @ np.array(world[i])
            out.append((i, fan_disc_name(discs[i]), "", discs[i]["local"] @ m[:3, :3].T + m[:3, 3]))
    return out


def tyre_points(gltf, overrides, placement, chocks=False):
    """The vertices of a gear part's tyres (meshes under nodes named *TIRE*), as mesh_points."""
    points = [p for _, _, _, p in mesh_points(gltf, overrides, placement, re.compile(r"TIRE", re.I), chocks)]
    return np.vstack(points) if points else np.zeros((0, 3))


def solve_gear_key(lowest, target, lo=100.0, hi=200.0, steps=40):
    """The keyframe k in [lo, hi] at which lowest(k) (the tyres' lowest height, falling as the
    gear goes from extended to compressed... or rising) equals target, by bisection.
    Returns (k, lowest(k), clamped): clamped when target is out of [lowest(lo), lowest(hi)].
    A lowest() that is not a number (no tyres) is a ValueError, not some key half way."""
    f_lo, f_hi = lowest(lo) - target, lowest(hi) - target
    if math.isnan(f_lo) or math.isnan(f_hi):
        raise ValueError("the tyres' lowest point is not a number (no tyre vertices?)")
    if f_lo == 0:
        return lo, target, False
    if f_lo * f_hi > 0:
        k = lo if abs(f_lo) < abs(f_hi) else hi
        return k, lowest(k), True
    a, b = lo, hi
    for _ in range(steps):
        m = (a + b) / 2
        f_m = lowest(m) - target
        if (f_m < 0) == (f_lo < 0):
            a, f_lo = m, f_m
        else:
            b = m
    k = (a + b) / 2
    return k, lowest(k), False


def key_text(key):
    """A keyframe as text: a number as short as it goes, a share of the clip as given ("50%")."""
    return key.strip() if clip_share(key) is not None else "%g" % key


def parse_poses(values):
    """--pose's values, ANIMATION=KEY each, KEY a keyframe (Gear_0_Doors=10) or a share of the clip
    (Rudder=50%), as {animation: key} (a float, or the share as given); a ValueError for one that is not."""
    out = {}
    for value in values or ():
        name, sep, key = value.partition("=")
        try:
            if not sep or not name.strip():
                raise ValueError
            share = clip_share(key)
            out[name.strip()] = "%g%%" % (100 * share) if share is not None else float(key)
        except ValueError:
            raise ValueError("--pose %r: ANIMATION=KEY or ANIMATION=N%%, e.g. Gear_0_Doors=10 or Rudder=50%%" % value) from None
    return out


def given_poses(keys, poses, names, why="--pose"):
    """Lay poses ({animation: key}, any case) over keys (build_holdout()'s {animation in lower case:
    (key, note)}): a given key wins over a solved or default one. names: every part's animation
    names that may be posed (MSFS plays them: posed_animations()). Returns warnings: a pose that
    names none of them (a misspelling, or a clip no behaviour plays, would otherwise leave the part
    as it was, unnoticed)."""
    known = {name.lower() for name in names}
    warnings = []
    for name, key in (poses or {}).items():
        keys[name.lower()] = (key, "given (%s %s=%s)" % (why, name, key_text(key)))
        if name.lower() not in known:
            warnings.append("%s %s=%s: no part has an animation %s that MSFS plays (its behaviours name); nothing posed by it" % (
                why, name, key_text(key), name))
    return warnings


GEAR_EXTENDED_KEY = 100.0  # Gear_N: 0 up, 100 down and extended, 200 fully compressed
GEAR_COMPRESSED_KEY = 200.0


def gear_clip_keys(animation, key):
    """A gear's keyframe (key: its Gear_N's, 0 up, 100 down, 200 fully compressed) for each clip that
    may pose that gear: Gear_N itself (one clip down and compressed, a behaviour's Length 200: the
    A350's nose gear, and its fuselage's own Gear_1 / Gear_2, the main gear's strut doors), and the
    two an MSFS 2024 model plays instead (the A350 V2's main gear): Gear_N_Deploy, 0 .. 100 % down,
    and Gear_N_Compression, 0 .. 100 % compressed, each a share of its clip (Length 100).
    {animation (lower case): key}; posed_animations() says which a part plays."""
    k = float(key)
    deploy, compression = (animation.lower() + s for s in GEAR_SPLIT)
    return {animation.lower(): k, deploy: "%g%%" % min(max(k, 0.0), 100.0), compression: "%g%%" % min(max(k - 100.0, 0.0), 100.0)}


def with_gear_clips(keys):
    """keys (build_holdout()'s {animation: (key, note)}) with each gear's key (Gear_N's) also for the
    clips that may pose that gear instead (gear_clip_keys(): Gear_N_Deploy, Gear_N_Compression),
    a key already there kept. Each part is then posed by the ones it plays (posed_animations()).
    A share of Gear_N ("75%") is of its 0 .. 200."""
    for animation in GEAR_ANIMATIONS:
        if animation in keys:
            key = keys[animation][0]
            share = clip_share(key)
            k = share * GEAR_COMPRESSED_KEY if share is not None else key
            for name, value in gear_clip_keys(animation, k).items():
                keys.setdefault(name, (value, "as %s = %s" % (animation, key_text(key))))
    return keys


def lay_poses(keys, names, poses):
    """PARKED_POSES, then poses, over keys (given_poses()), then each gear's key also for the clips
    that may pose it (with_gear_clips()): a gear given as Gear_N (--pose Gear_1=175) poses a gear in
    two clips too, and a clip given itself (--pose Gear_1_Compression=50%) wins. names: the
    animations that may be posed (posed_animations()), a gear's Gear_N counted where a part plays
    its two clips. Returns warnings."""
    lower = {name.lower() for name in names}
    names = list(names) + [a for a in GEAR_ANIMATIONS if lower & set(gear_clip_keys(a, 0))]
    warnings = given_poses(keys, PARKED_POSES, names, "PARKED_POSES")
    warnings += given_poses(keys, poses, names)
    with_gear_clips(keys)
    return warnings


def gear_contact(contacts, side):
    """The contact point (contact_points()) whose role is side (nose, left, right), or None."""
    return next((p for p in (contacts or {}).values() if p.get("role") == side), None)


def cfg_gear_key(point, normal, height):
    """MSFS's own formula for a gear's keyframe on the ground plane (normal . p == height):
    100 + compression percent, the compression being how far the contact point (extended) is below
    the plane over its maximum (static compression x max/static ratio). (key, note), or None when
    the point has no travel to compress."""
    travel = point["static_compression"] * point["max_static_ratio"] * FEET
    if not travel > 0:
        return None
    p = np.array([point["right"], point["forward"], point["up"]]) * FEET
    below = height - np.asarray(normal, dtype=np.float64) @ p
    compression = below / travel
    c = min(max(compression, 0.0), 1.0)
    return (GEAR_EXTENDED_KEY + (GEAR_COMPRESSED_KEY - GEAR_EXTENDED_KEY) * c,
            "cfg: contact point %s (%s) %.3f m below the ground, %.1f %% of its travel" % (point.get("role", "?"), point.get("key", "?"), below, 100 * compression))


def ground_plane_keys(parts, gltfs, place_body, normal, height, mode="ground", contacts=None, posed=None):
    """The Gear_0/1/2 keyframe of each gear, standing on the ground plane (body frame: points p with
    normal . p == height, normal the world's up in the reference point's axes).
    mode "ground": the tyres' lowest point on the plane (by their own vertices, skins evaluated);
    mode "cfg": MSFS's own formula (cfg_gear_key()) from the gear's contact point (contacts:
    contact_points(), by role), by its tyres when it has none.
    A gear is posed by the clips its part plays (posed: {part: posed_animations()}, else from each
    part's played): Gear_N, or Gear_N_Deploy and Gear_N_Compression (gear_clip_keys()); either way
    its key is Gear_N's, 100 extended .. 200 compressed.
    Returns ({animation: (key, note)}, warnings). Warned of, as the stand-in is then most likely off
    the take's aircraft there: a gear no part animates (left as exported); in cfg mode, a gear with
    no contact point; a gear with no tyres (no lowest point: MSFS's formula when it has a contact
    point, else extended, key 100); the ground out of a gear's travel (the nearer end taken)."""
    keys, warnings = {}, []
    n = np.array(normal, dtype=np.float64)
    posed = posed or {}

    def plays(part):
        if part not in posed:
            posed[part] = posed_animations(animation_names(gltfs[part].json), getattr(part, "played", None))
        return posed[part]

    for animation, side in GEAR_ANIMATIONS.items():
        part = next((p for p in parts if "gear" in p.name.lower() and plays(p) & set(gear_clip_keys(animation, 0))), None)
        if part is None:
            warnings.append("%s (%s gear): no gear part has this animation: that gear is left as its model is exported, "
                            "not stood on the ground" % (animation, side))
            continue
        gltf = gltfs[part]
        point = gear_contact(contacts, side)

        def clips(key, part=part, animation=animation):
            """Which of the gear's clips its part plays at key, when not Gear_N itself."""
            split = [(name, value) for name, value in gear_clip_keys(animation, key).items() if name != animation and name in plays(part)]
            return "; %s plays %s" % (part.name, ", ".join("%s %s" % (name, value) for name, value in split)) if split else ""

        if mode == "cfg":
            key = cfg_gear_key(point, n, height) if point is not None else None
            if key is not None:
                keys[animation] = (key[0], key[1] + clips(key[0]))
                continue
            warnings.append("%s (%s gear): %s in flight_model.cfg for MSFS's formula: stood on the ground by its tyres instead" % (
                animation, side, "no contact point" if point is None else "its contact point has no travel"))
        cache = {}

        def lowest(k, gltf=gltf, part=part, animation=animation):
            if k not in cache:
                overrides, _ = animation_pose(gltf, gear_clip_keys(animation, k), plays(part))
                points = tyre_points(gltf, overrides, place_body[part])
                cache[k] = float((points @ n).min()) if len(points) else float("nan")
            return cache[k]

        if math.isnan(lowest(GEAR_EXTENDED_KEY)):
            key = cfg_gear_key(point, n, height) if point is not None else None
            if key is not None:
                keys[animation] = (key[0], "no tyres in %s; %s%s" % (part.name, key[1], clips(key[0])))
                what = "MSFS's formula from its contact point (key %.2f)" % key[0]
            else:
                keys[animation] = (GEAR_EXTENDED_KEY, "no tyres in %s, no contact point: extended (key %g)%s" % (
                    part.name, GEAR_EXTENDED_KEY, clips(GEAR_EXTENDED_KEY)))
                what = "no contact point either: left extended (key %g)" % GEAR_EXTENDED_KEY
            warnings.append("%s (%s gear): no tyres (no mesh under a node named *TIRE*) in %s to stand on the ground; %s" % (
                animation, side, part.name, what))
            continue
        k, low, clamped = solve_gear_key(lowest, height, GEAR_EXTENDED_KEY, GEAR_COMPRESSED_KEY, 24)
        extended, compressed = lowest(GEAR_EXTENDED_KEY) - height, lowest(GEAR_COMPRESSED_KEY) - height
        keys[animation] = (k, "ground: lowest tyre point %.4f m from the ground%s (extended %.3f, compressed %.3f)%s" % (
            low - height, ", clamped" if clamped else "", extended, compressed, clips(k)))
        if clamped:
            warnings.append("%s (%s gear): the ground is out of its travel, its tyres' lowest point %.3f m from it at key %g "
                            "(extended %.3f, compressed %.3f): the take's ground or reference point may be off" % (
                                animation, side, low - height, k, extended, compressed))
    return keys, warnings


# --- Blender ----------------------------------------------------------------------------------

GLTF_TO_BLENDER = [[1.0, 0.0, 0.0, 0.0], [0.0, 0.0, -1.0, 0.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0]]  # the importer's X,Y,Z -> X,-Z,Y
BLENDER_TO_GLTF = [[1.0, 0.0, 0.0, 0.0], [0.0, 0.0, 1.0, 0.0], [0.0, -1.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0]]
# The stand-in's modes (set_mode()), the default first; each one's viewport tint (RGB, alpha).
MODES = ("shadow-catcher", "holdout", "ghost", "wire")
COLOURS = {"shadow-catcher": (0.1, 0.8, 1.0, 0.25), "holdout": (0.1, 0.8, 1.0, 0.25), "ghost": (0.1, 0.8, 1.0, 0.35), "wire": (0.1, 1.0, 0.6, 0.9)}
CATCHER_MATERIAL = "Polaris A350 shadow catcher"
CATCHER_GREY = 0.5  # as polaris_cam_motion_import.py's ground
# The rays the stand-in is not seen by, in every mode: it stands in for something already in the
# video, so it is there for the camera only. Seen by shadow rays it would shade the CG next to it
# from Blender's lights (Blender 5.2, take-20261219-142307: 40 % of a test figure by the gear 0.1
# or more darker) and, a holdout, cast a second, made-up shadow on the ground catcher beside the
# aircraft's own in the video (16 % of that frame; a shadow catcher's shadow on another catcher is
# none: Cycles leaves out what catchers do to each other). Seen by diffuse or glossy rays it would
# bounce its grey onto the CG, be mirrored in it and hide the world's light from it.
STAND_IN_RAYS_OFF = ("visible_shadow", "visible_diffuse", "visible_glossy", "visible_transmission", "visible_volume_scatter")


def mode_flags(mode):
    """The stand-in's object settings in a mode: {property: value} for set_mode() to set.
    shadow-catcher: a Cycles shadow catcher (hides what is behind it as a holdout does, and the
    CG's shadows fall on it); holdout: Object > Visibility > Holdout; ghost, wire: neither."""
    if mode not in MODES:
        raise ValueError("mode: " + ", ".join(MODES))
    flags = {"is_holdout": mode == "holdout", "is_shadow_catcher": mode == "shadow-catcher", "visible_camera": True}
    flags.update((ray, False) for ray in STAND_IN_RAYS_OFF)
    return flags


# What Blender's glTF importer may add to bpy.data, in the order it is taken away again (objects
# first, then what they used).
IMPORTER_DATA = ("objects", "collections", "meshes", "armatures", "actions", "materials", "images", "textures",
                 "node_groups", "cameras", "lights", "curves")


def _data_snapshot():
    """The data blocks there are now, of each kind the importer may add (IMPORTER_DATA)."""
    return {kind: set(getattr(bpy.data, kind)) for kind in IMPORTER_DATA if hasattr(bpy.data, kind)}


def _remove_new_data(before):
    """Remove every data block added since before (_data_snapshot()), and nothing else: not the
    unused data the session had before (a material just made, an image loaded), as a purge would."""
    removed = 0
    for kind, old in before.items():
        data = getattr(bpy.data, kind)
        for item in [item for item in data if item not in old]:
            data.remove(item)
            removed += 1
    return removed


def _import_baked(name, prepared, folder, to_body, collection):
    """Import a prepared glTF with Blender's own importer, then bake what it made (skins and all,
    posed) into one mesh in the reference point's axes: one object per part, nothing else left
    (all the importer made is removed again, also when the import or the baking fails)."""
    path = os.path.join(folder, re.sub(r"[^\w.-]", "_", name) + ".gltf")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(prepared, f)
    before = _data_snapshot()
    coordinates, triangles, count = [], [], 0
    try:
        result = bpy.ops.import_scene.gltf(
            filepath=path, import_shading="FLAT", merge_vertices=False, import_select_created_objects=False,
            import_scene_extras=False, import_scene_as_collection=True, import_pack_images=False,
            guess_original_bind_pose=False,  # the rest pose is the bind pose (prepare_gltf's skins say so)
        )
        if "FINISHED" not in result:
            raise RuntimeError("Blender's glTF importer did not finish %s: %s" % (name, result))
        new = [o for o in bpy.data.objects if o not in before["objects"]]
        # Not the model: the importer's bone display shape (an icosphere in "glTF_not_exported").
        shapes = {b.custom_shape for o in new if o.type == "ARMATURE" for b in o.pose.bones if b.custom_shape}
        depsgraph = bpy.context.evaluated_depsgraph_get()
        to_body = Matrix(to_body) @ Matrix(GLTF_TO_BLENDER).inverted()
        for obj in new:
            if obj.type != "MESH" or obj in shapes or any(c.name.startswith("glTF_not_exported") for c in obj.users_collection):
                continue
            evaluated = obj.evaluated_get(depsgraph)
            mesh = evaluated.to_mesh()
            try:
                vertices = len(mesh.vertices)
                if not vertices:
                    continue
                co = np.empty(vertices * 3, dtype=np.float32)
                mesh.vertices.foreach_get("co", co)
                m = np.array(to_body @ evaluated.matrix_world, dtype=np.float64)
                co = co.reshape(-1, 3).astype(np.float64) @ m[:3, :3].T + m[:3, 3]
                mesh.calc_loop_triangles()
                tri = np.empty(len(mesh.loop_triangles) * 3, dtype=np.int64)
                mesh.loop_triangles.foreach_get("vertices", tri)
                coordinates.append(co.astype(np.float32))
                triangles.append(tri + count)
                count += vertices
            finally:
                evaluated.to_mesh_clear()
    finally:
        _remove_new_data(before)
    if not coordinates:
        return None, 0
    co = np.concatenate(coordinates)
    tri = np.concatenate(triangles).astype(np.int32)
    mesh = bpy.data.meshes.new(name)
    mesh.vertices.add(len(co))
    mesh.vertices.foreach_set("co", co.ravel())
    faces = len(tri) // 3
    mesh.loops.add(len(tri))
    mesh.loops.foreach_set("vertex_index", tri)
    mesh.polygons.add(faces)
    mesh.polygons.foreach_set("loop_start", np.arange(0, len(tri), 3, dtype=np.int32))
    try:
        mesh.polygons.foreach_set("loop_total", np.full(faces, 3, dtype=np.int32))
    except (AttributeError, TypeError, RuntimeError):
        pass  # read-only in newer Blender: the totals follow from the starts
    mesh.update(calc_edges=True)
    obj = bpy.data.objects.new(name, mesh)
    collection.objects.link(obj)
    return obj, faces


def _node_tree(material):
    """The material's node tree (Blender 5 materials always have one; use_nodes is going)."""
    if material.node_tree is None:
        material.use_nodes = True
    return material.node_tree


def _debug_material(mode, alpha):
    """A see-through material for checking where the stand-in is: 'ghost' a flat tint, 'wire'
    the triangles' edges (the Wireframe node: no extra geometry), the rest nearly clear."""
    name = "Polaris A350 %s" % mode
    material = bpy.data.materials.get(name) or bpy.data.materials.new(name)
    tree = _node_tree(material)
    if hasattr(material, "surface_render_method"):
        material.surface_render_method = "BLENDED"  # EEVEE (4.2+): smooth, not dithered
    if hasattr(material, "blend_method"):
        try:
            material.blend_method = "BLEND"
        except TypeError:
            pass
    colour = COLOURS[mode]
    material.diffuse_color = (colour[0], colour[1], colour[2], alpha)
    tree.nodes.clear()
    out = tree.nodes.new("ShaderNodeOutputMaterial")
    emission = tree.nodes.new("ShaderNodeEmission")
    emission.inputs["Color"].default_value = (colour[0], colour[1], colour[2], 1.0)
    clear = tree.nodes.new("ShaderNodeBsdfTransparent")
    mix = tree.nodes.new("ShaderNodeMixShader")
    tree.links.new(clear.outputs[0], mix.inputs[1])
    tree.links.new(emission.outputs[0], mix.inputs[2])
    tree.links.new(mix.outputs[0], out.inputs["Surface"])
    if mode == "wire":
        wire = tree.nodes.new("ShaderNodeWireframe")
        wire.use_pixel_size = True
        wire.inputs[0].default_value = 1.0
        scale = tree.nodes.new("ShaderNodeMath")
        scale.operation = "MULTIPLY"
        scale.inputs[1].default_value = alpha
        tree.links.new(wire.outputs[0], scale.inputs[0])
        tree.links.new(scale.outputs[0], mix.inputs[0])
    else:
        mix.inputs[0].default_value = alpha
    return material


def collection_objects(collection):
    """The objects in collection and its children (walked, not all_objects: that one's cache
    can lag behind objects linked in the same script run)."""
    out, seen = [], set()
    stack = [collection]
    while stack:
        c = stack.pop()
        for obj in c.objects:
            if obj.name not in seen:
                seen.add(obj.name)
                out.append(obj)
        stack.extend(c.children)
    return out


def collection_meshes(collection):
    """The mesh objects in collection and its children."""
    return [obj for obj in collection_objects(collection) if obj.type == "MESH"]


def _catcher_material(name=CATCHER_MATERIAL, grey=CATCHER_GREY):
    """The stand-in's material as a shadow catcher (as polaris_cam_motion_import.py's ground's):
    in Cycles a plain grey diffuse (no gloss: nothing of the CG mirrored onto the video; the grey
    only tints the light CG bounces onto it), in EEVEE, which has no shadow catcher, a holdout."""
    material = bpy.data.materials.get(name) or bpy.data.materials.new(name)
    material.diffuse_color = (grey, grey, grey, 1.0)
    tree = _node_tree(material)
    tree.nodes.clear()
    diffuse = tree.nodes.new("ShaderNodeBsdfDiffuse")
    diffuse.inputs["Color"].default_value = (grey, grey, grey, 1.0)
    for target, shader, y in (("CYCLES", diffuse, 0), ("EEVEE", tree.nodes.new("ShaderNodeHoldout"), -200)):
        out = tree.nodes.new("ShaderNodeOutputMaterial")
        out.target = target
        tree.links.new(shader.outputs[0], out.inputs["Surface"])
        shader.location, out.location = (0, y), (250, y)
    return material


def set_mode(mode="shadow-catcher", alpha=None, collection=None, update_viewport=False):
    """shadow-catcher: invisible in the render, hiding what is behind it as a holdout does, and
    the CG's shadows fall on it, darkening the video there (Object > Visibility > Shadow Catcher:
    Cycles only; in EEVEE its material is a holdout: hiding, no shadows);
    holdout: invisible in the render but hiding what is behind it (Object > Visibility >
    Holdout: Cycles and EEVEE alike, the compositor sees alpha 0 there and shows the video);
    ghost: seen in the render as a see-through tint; wire: its triangles' edges.
    In every mode the stand-in is seen by the camera only (mode_flags(), STAND_IN_RAYS_OFF): no
    shadow, bounce or reflection of it on the CG or the ground.
    In the viewport all of them are see-through with Solid shading's Color: Object (each object's
    colour carries the tint). The 3D views' own shading is the user's: it is changed (every 3D
    view's Color set to Object) only when update_viewport is given."""
    flags = mode_flags(mode)
    collection = collection or bpy.data.collections.get(COLLECTION)
    if collection is None:
        return 0
    alpha = COLOURS[mode][3] if alpha is None else alpha
    if mode == "shadow-catcher":
        material = _catcher_material()
    elif mode == "holdout":
        material = None
    else:
        material = _debug_material(mode, alpha)
    count = 0
    for obj in collection_meshes(collection):
        for name, value in flags.items():
            if hasattr(obj, name):
                setattr(obj, name, value)
        obj.data.materials.clear()
        if material is not None:
            obj.data.materials.append(material)
        obj.color = COLOURS[mode][:3] + (COLOURS[mode][3] if mode in ("holdout", "shadow-catcher") else alpha,)
        obj.display_type = "WIRE" if mode == "wire" else "SOLID"
        obj.show_wire = mode != "wire"
        count += 1
    collection["polaris_mode"] = mode
    if update_viewport:
        for screen in bpy.data.screens:  # Solid shading's colour from the object, so the tint is see-through
            for area in screen.areas:
                for space in area.spaces:
                    if space.type == "VIEW_3D":
                        space.shading.color_type = "OBJECT"
    return count


def _scene_ground(scene):
    """The ground plane in the reference point's axes, from the motion import's empties:
    (normal, height) with normal . p == height on it; None when the take did not know the ground."""
    reference = bpy.data.objects.get(REFERENCE_POINT)
    ground = bpy.data.objects.get(GROUND)
    if reference is None or ground is None:
        return None
    rotation = reference.matrix_world.to_3x3()
    normal = rotation.transposed() @ Vector((0.0, 0.0, 1.0))  # world up, in the reference point's axes
    height = ground.matrix_world.translation.z - reference.matrix_world.translation.z
    return tuple(normal), height


class Built:
    def __init__(self):
        self.root = None
        self.objects = []
        self.notes = []
        self.warnings = []
        self.report = {}
        self.tyres = {}  # part name: its tyres' vertices as posed (numpy, reference point's axes)


def importer_check(obj, expected, samples=5000):
    """How far Blender's import (obj, baked) is from this script's own reading of the same glTF
    (expected: n x 3, the same axes), both ways: from a sample of the script's points to the
    nearest imported vertex and back, the largest distance, and both bounding boxes' largest
    difference (m). Near 0 everywhere: Blender's importer and this script agree on every skin,
    pose and placement."""
    from mathutils.kdtree import KDTree

    def tree_of(points):
        tree = KDTree(len(points))
        for i, v in enumerate(points):
            tree.insert(v, i)
        tree.balance()
        return tree

    def worst(points, tree):
        pick = np.random.default_rng(0).choice(len(points), min(samples, len(points)), replace=False)
        return round(float(max(tree.find(points[i])[2] for i in pick)), 5)

    co = np.empty(len(obj.data.vertices) * 3, dtype=np.float32)
    obj.data.vertices.foreach_get("co", co)
    co = co.reshape(-1, 3).astype(np.float64)
    box = max(float(np.abs(co.min(axis=0) - expected.min(axis=0)).max()), float(np.abs(co.max(axis=0) - expected.max(axis=0)).max()))
    return {"vertices_blender": len(co), "vertices_script": len(expected), "script_to_blender_m": worst(expected, tree_of(co)),
            "blender_to_script_m": worst(co, tree_of(expected)), "bbox_difference_m": round(box, 5)}


HOLDOUT_ROOT = "A350 holdout (model origin = reference point)"


def _remove_objects(objects):
    """Remove objects, and each one's mesh when nothing else uses it then. Returns how many objects."""
    meshes = {o.data for o in objects if o.type == "MESH" and o.data is not None}
    count = 0
    for obj in objects:
        bpy.data.objects.remove(obj, do_unlink=True)
        count += 1
    for mesh in meshes:
        if mesh.users == 0:
            bpy.data.meshes.remove(mesh)
    return count


def remove_holdout(collection):
    """Take away what build_holdout() put in collection before: its root empty(s) and the parts
    (objects with polaris_source), each part's mesh with it when nothing else uses that mesh.
    Nothing else in the scene is touched: an object of the user's in the collection stays, and one
    hung on an old root (the test walls, the user's own) is kept for the new root to take, as
    (object, matrix_basis, matrix_parent_inverse). Returns (objects removed, kept)."""
    roots = [o for o in collection_objects(collection) if o.type == "EMPTY" and (
        o.get("polaris_holdout_root") or re.sub(r"\.\d{3,}$", "", o.name) == HOLDOUT_ROOT)]
    parts = [o for o in collection_meshes(collection) if "polaris_source" in o.keys()]
    gone = set(roots) | set(parts)
    kept = [(child, child.matrix_basis.copy(), child.matrix_parent_inverse.copy())
            for root in roots for child in root.children if child not in gone]
    return _remove_objects(parts + roots), kept


def catcher_warnings(scene, mode):
    """What in the scene keeps the CG's shadows from being caught as the mode means them to be."""
    if mode != "shadow-catcher":
        return []
    out = []
    if scene.render.engine != "CYCLES":
        out.append("The render engine is %s: only Cycles catches shadows (Render Properties > Render Engine). In EEVEE the stand-in "
                   "hides what is behind it as a holdout does, and no shadow falls on it." % scene.render.engine)
    ground = bpy.data.objects.get(GROUND)
    if ground is None or not getattr(ground, "is_shadow_catcher", False) or ground.hide_render:
        out.append("No shadow-catching ground ('%s', a plane polaris_cam_motion_import.py 0.3 makes): the CG's shadows fall on the "
                   "aircraft only, not on the ground. Import the take again (without --no-shadow-catcher)." % GROUND)
    if not scene.render.film_transparent:
        out.append("Film > Transparent is off: the shadows caught are not in the render's alpha, and the stand-in shows the world.")
    return out


def build_holdout(context, aircraft_dir=DEFAULT_AIRCRAFT, preset=DEFAULT_PRESET, lod=0, mode="shadow-catcher", chocks=False,
                  gear="ground", ground=None, door_key=0.0, steering_key=50.0, check=True, update_viewport=False, poses=None):
    """The stand-in, under the motion import's reference point (or the world's origin without one),
    in place of any an earlier run left in the collection (remove_holdout()).
    mode: set_mode()'s (shadow-catcher: hiding what is behind it, the CG's shadows falling on it).
    gear: "ground" (tyres on the take's ground), "cfg" (MSFS's formula from flight_model.cfg's contact
    points) or a number (one keyframe for all three, 100 extended .. 200 compressed).
    door_key: the gear doors' keyframe (DOOR_ANIMATIONS; 0 closed). poses: {animation: keyframe}
    for any animation of any part that MSFS plays, over all the others (given_poses()): the
    aircraft as the take shows it where PARKED_POSES does not (the nose gear's doors open:
    {"Gear_0_Doors": "100%"}). Only the animations each part's behaviours play are posed
    (posed_animations()); the rest as exported (built.report["not_played"]).
    ground: (normal, height) to stand on instead of the scene's (see _scene_ground).
    check: compare each part Blender imported with this script's own reading (importer_check()).
    update_viewport: every 3D view's Solid shading coloured by object (set_mode()).
    built.warnings: whatever may have put the stand-in off the take's aircraft (a node a part
    hangs on not found, a gear not stood on the ground, a primitive read whole, a datum not 0...)."""
    built = Built()
    scene = context.scene
    mode_flags(mode)  # an unknown mode refused before anything is read
    parts, skipped = resolve_exterior(aircraft_dir, preset, lod)
    gltfs = {part: Gltf(part.gltf) for part in parts}
    try:
        datum = reference_datum(aircraft_dir, preset)
        built.warnings += datum_warnings(datum)
        place, warnings = placements(parts, gltfs)
        built.warnings += warnings
        body = mat_mul(datum_matrix(datum), GLTF_TO_BODY)
        place_body = {part: mat_mul(body, place[part]) for part in parts}
        anchor = static_anchor(parts, gltfs, place, chocks)
        for part in parts:
            skin_spaces(gltfs[part], chocks, anchor, place[part])
        # Only the animations MSFS plays are posed (the others as exported): each part's behaviours'.
        posed = {part: posed_animations(animation_names(gltfs[part].json), part.played) for part in parts}

        # The gear: on the ground the take measured, else MSFS's own idea of it.
        keys = {name: (door_key, "doors closed (key %g)" % door_key) for name in DOOR_ANIMATIONS}
        keys[STEERING_ANIMATION] = (steering_key, "nose wheel straight ahead (key %g)" % steering_key)
        if ground is None:
            ground = _scene_ground(scene)
        contacts = contact_points(aircraft_dir, preset)
        if isinstance(gear, (int, float)):
            keys.update({a: (float(gear), "given") for a in GEAR_ANIMATIONS})
        else:
            if ground is None:
                static = static_cg_height(aircraft_dir, preset)
                if static is not None:
                    ground = ((0.0, 0.0, 1.0), -static * FEET)
                    built.warnings.append("No ground in the scene: the gear stands on flight_model.cfg's static_cg_height (%.3f m below the reference point)." % (static * FEET))
                else:
                    keys.update({a: (GEAR_EXTENDED_KEY, "no ground: extended (key %g)" % GEAR_EXTENDED_KEY) for a in GEAR_ANIMATIONS})
                    built.warnings.append("No ground in the scene and no static_cg_height in flight_model.cfg (the preset's or common's): "
                                          "the gear is left extended (key %g), not stood on any ground." % GEAR_EXTENDED_KEY)
            if ground is not None:
                gear_keys, warnings = ground_plane_keys(parts, gltfs, place_body, ground[0], ground[1], gear, contacts, posed)
                keys.update(gear_keys)
                built.warnings += warnings
        names = [a for part in parts for a in animation_names(gltfs[part].json) if a.lower() in posed[part]]
        built.warnings += lay_poses(keys, names, poses)
        built.report["gear_keys"] = {a: k for a, k in keys.items()}
        built.report["not_played"] = {}  # the clips left as exported: no behaviour of their part plays them
        for part in parts:
            unplayed = [a for a in animation_names(gltfs[part].json) if a.lower() not in posed[part]]
            if unplayed:
                built.report["not_played"][part.name] = unplayed

        # The parts, posed, through Blender's importer, baked into the reference point's axes; an
        # earlier run's stand-in in the collection first taken away (not two of them on top).
        collection = bpy.data.collections.get(COLLECTION) or bpy.data.collections.new(COLLECTION)
        if collection.name not in scene.collection.children:
            scene.collection.children.link(collection)
        removed, kept = remove_holdout(collection)
        if removed:
            built.notes.append("an earlier stand-in taken away first (%d objects)" % removed)
        root = bpy.data.objects.new(HOLDOUT_ROOT, None)
        root["polaris_holdout_root"] = True
        root.empty_display_type = "PLAIN_AXES"
        root.empty_display_size = 3.0
        collection.objects.link(root)
        reference = bpy.data.objects.get(REFERENCE_POINT)
        if reference is not None:
            root.parent = reference
        else:
            built.warnings.append("No '%s' in the scene (polaris_cam_motion_import.py makes it): the stand-in is at the world's origin." % REFERENCE_POINT)
        for child, basis, inverse in kept:  # hung on the earlier root (the test walls, the user's own): on this one now
            child.parent = root
            child.matrix_parent_inverse = inverse
            child.matrix_basis = basis
        built.root = root
        built.report["parts"] = []
        with tempfile.TemporaryDirectory(prefix="polaris_a350_") as folder:
            for part in parts:
                if part.parent is None and not any(True for n in gltfs[part].json.get("nodes", []) if "mesh" in n):
                    continue  # the exterior's own model is only a helper node
                overrides, used = animation_pose(gltfs[part], {a: k for a, (k, _) in keys.items()}, posed[part])
                prepared, report = prepare_gltf(gltfs[part], overrides, chocks)
                built.warnings += prepare_warnings(part.name, report)
                obj, faces = _import_baked(part.name, prepared, folder, place_body[part], collection)
                if obj is None:
                    built.notes.append("%s: nothing left to import" % part.name)
                    continue
                obj.parent = root
                obj["polaris_source"] = part.gltf
                obj["polaris_attached"] = "%s @ %s" % (part.parent.name if part.parent else "-", part.node or "origin")
                built.objects.append(obj)
                report.update(name=part.name, gltf=part.gltf, faces=faces, animations=used, hangs_on=obj["polaris_attached"], source=part.source)
                if "gear" in part.name.lower():
                    built.tyres[part.name] = tyre_points(gltfs[part], overrides, place_body[part], chocks)
                if check:
                    expected = np.vstack([p for _, _, _, p in mesh_points(gltfs[part], overrides, place_body[part], chocks=chocks)])
                    report["importer_check"] = importer_check(obj, expected)
                built.report["parts"].append(report)
        built.report["skipped_attachments"] = skipped
        built.report["datum_feet"] = datum
        set_mode(mode, collection=collection, update_viewport=update_viewport)
        built.warnings += catcher_warnings(scene, mode)
    finally:
        for gltf in gltfs.values():
            gltf.close()
    built.notes.append("%d parts, %d triangles, mode %s." % (len(built.objects), sum(len(o.data.polygons) for o in built.objects), mode))
    return built


def add_test_walls(context, built, gear_part="A35K_Gear_Main_L", height=1.6, thickness=0.1):
    """Two thin walls through a main gear's bogie, crossed: one across the aircraft between the
    middle and aft axles, one along it between the inner and outer wheels. Bright and unlit,
    so in the render it is plain where a tyre hides them (holdout) and where not. In place of any
    an earlier run made."""
    near = built.tyres.get(gear_part)
    if near is None or not len(near):
        return []
    names = ("Polaris test wall across", "Polaris test wall along")
    _remove_objects([o for o in bpy.data.objects if o.get("polaris_test_wall") or re.sub(r"\.\d{3,}$", "", o.name) in names])
    low = near[:, 2].min()
    centre = (near.min(axis=0) + near.max(axis=0)) / 2
    length = near[:, 1].max() - near[:, 1].min()
    width = near[:, 0].max() - near[:, 0].min()
    walls = []
    for name, size, offset, colour in (
        (names[0], (width + 3.0, thickness, height), (0.0, -length / 6, 0.0), (1.0, 0.35, 0.0, 1.0)),
        (names[1], (thickness, length + 3.0, height), (0.0, 0.0, 0.0), (1.0, 0.0, 0.8, 1.0)),
    ):
        mesh = bpy.data.meshes.new(name)
        x, y, z = (s / 2 for s in size)
        mesh.from_pydata(
            [(-x, -y, 0), (x, -y, 0), (x, y, 0), (-x, y, 0), (-x, -y, 2 * z), (x, -y, 2 * z), (x, y, 2 * z), (-x, y, 2 * z)],
            [], [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)],
        )
        wall = bpy.data.objects.new(name, mesh)
        wall["polaris_test_wall"] = True
        material = bpy.data.materials.get(name) or bpy.data.materials.new(name)
        material.diffuse_color = colour
        tree = _node_tree(material)
        tree.nodes.clear()
        out = tree.nodes.new("ShaderNodeOutputMaterial")
        emission = tree.nodes.new("ShaderNodeEmission")
        emission.inputs["Color"].default_value = colour
        tree.links.new(emission.outputs[0], out.inputs["Surface"])
        mesh.materials.append(material)
        context.scene.collection.objects.link(wall)
        wall.parent = built.root
        wall.location = (centre[0] + offset[0], centre[1] + offset[1], low)
        walls.append(wall)
    return walls


TEST_FIGURE = ("Polaris test figure", "Polaris test figure arm", "Polaris test tower", "Polaris test sun")
TOWER_TARGET = (2.0, 3.2)  # the gear's height band (m above the ground) the tower's shadow is put on


def figure_layout(tyres, gear=None, sun_elevation=25.0, sun_azimuth=60.0):
    """Where add_test_figure() puts things by a main gear whose tyres' vertices (n x 3, the
    reference point's axes: right, forward, up) are tyres: the figure, a person's height, 1 m out
    from the outer tyres and level with the front wheels, so its shadow falls on the ground and on
    the tyres; its arm, at 0.8 m, from it across the bogie through the front wheels to 1 m past
    the inner ones, so the tyres hide part of it; the sun, sun_elevation up and sun_azimuth
    round from the nose towards the gear's own side (the side the figure stands on). A person's
    shadow cannot climb higher than the person (the A350's belly is 1.9 m up): with the gear's
    vertices (gear, n x 3), a tower too, standing 2 m or more up-sun of the gear's outer face
    (TOWER_TARGET m up) and tall enough for its shadow to reach 2.6 m up there, clear of the tyres.
    Returns {"figure": (x, y, ground z), "arm": ((x, y, z), (x, y, z)), "sun_from": unit vector,
    "tower": (x, y, ground z, height) or None}."""
    tyres = np.asarray(tyres, dtype=np.float64)
    low, top = tyres.min(axis=0), tyres.max(axis=0)
    out = -1.0 if (low[0] + top[0]) / 2 < 0 else 1.0  # the gear's side: -1 left, +1 right
    outer, inner = (low[0], top[0]) if out < 0 else (top[0], low[0])
    x, y, z = outer + out * 1.0, top[1] - 0.4, low[2]
    arm = ((x, y, z + 0.8), (inner - out * 1.0, y, z + 0.8))
    el, az = math.radians(sun_elevation), math.radians(sun_azimuth)
    sun = (out * math.sin(az) * math.cos(el), math.cos(az) * math.cos(el), math.sin(el))
    tower = None
    if gear is not None and len(gear):
        gear = np.asarray(gear, dtype=np.float64)
        band = gear[(gear[:, 2] > z + TOWER_TARGET[0]) & (gear[:, 2] < z + TOWER_TARGET[1])]
        if len(band):
            face = np.percentile(band[:, 0], 10 if out < 0 else 90)  # the gear's outer face there
            target = np.array([face, np.median(band[:, 1])])
            away = -np.array(sun[:2]) / math.hypot(sun[0], sun[1])  # where shadows go, along the ground
            for d in np.arange(2.0, 6.01, 0.5):
                tx, ty = target - away * d
                if not (low[0] - 0.5 < tx < top[0] + 0.5 and low[1] - 0.5 < ty < top[1] + 0.5):
                    break
            tower = (float(tx), float(ty), z, round(2.6 + d * math.tan(el) + 0.3, 2))
    return {"figure": (x, y, z), "arm": arm, "sun_from": sun, "tower": tower}


def _diffuse_material(name, colour):
    material = bpy.data.materials.get(name) or bpy.data.materials.new(name)
    material.diffuse_color = colour
    tree = _node_tree(material)
    tree.nodes.clear()
    out = tree.nodes.new("ShaderNodeOutputMaterial")
    diffuse = tree.nodes.new("ShaderNodeBsdfDiffuse")
    diffuse.inputs["Color"].default_value = colour
    tree.links.new(diffuse.outputs[0], out.inputs["Surface"])
    return material


def add_test_figure(context, built, gear_part="A35K_Gear_Main_L", height=1.6, radius=0.22, sun_elevation=25.0, sun_azimuth=60.0, sun_strength=4.0):
    """CG by a main gear, for seeing what the shadow catchers catch (figure_layout()): a
    figure (a column, a person's height), its arm across the bogie behind the tyres, a tower whose
    shadow reaches the gear's leg and doors, and a low sun, all hung on the stand-in's root. In
    place of any an earlier run made. The figure's shadow should fall on the ground and on the
    tyres, the tower's on the gear above them; the arm vanish where the tyres are in front of it."""
    tyres = built.tyres.get(gear_part)
    if tyres is None or not len(tyres):
        return []
    gear = next((o for o in built.objects if re.sub(r"\.\d{3,}$", "", o.name) == gear_part), None)
    points = None
    if gear is not None:  # its vertices are in the root's axes (_import_baked())
        points = np.empty(len(gear.data.vertices) * 3, dtype=np.float32)
        gear.data.vertices.foreach_get("co", points)
        points = points.reshape(-1, 3)
    layout = figure_layout(tyres, points, sun_elevation, sun_azimuth)
    old = [o for o in bpy.data.objects if o.get("polaris_test_figure") or re.sub(r"\.\d{3,}$", "", o.name) in TEST_FIGURE]
    lights = {o.data for o in old if o.type == "LIGHT"}
    _remove_objects(old)
    for light in lights:
        if light.users == 0:
            bpy.data.lights.remove(light)
    made = []

    def hang(obj, location):
        obj["polaris_test_figure"] = True
        context.scene.collection.objects.link(obj)
        obj.parent = built.root
        obj.location = location
        made.append(obj)

    # The figure: a column, smooth, 24 sides.
    sides = 24
    ring = [(radius * math.cos(2 * math.pi * i / sides), radius * math.sin(2 * math.pi * i / sides)) for i in range(sides)]
    mesh = bpy.data.meshes.new(TEST_FIGURE[0])
    mesh.from_pydata([(x, y, 0.0) for x, y in ring] + [(x, y, height) for x, y in ring], [],
                     [tuple(range(sides - 1, -1, -1)), tuple(range(sides, 2 * sides))] +
                     [(i, (i + 1) % sides, sides + (i + 1) % sides, sides + i) for i in range(sides)])
    mesh.polygons.foreach_set("use_smooth", [False, False] + [True] * sides)  # round sides, flat ends
    mesh.materials.append(_diffuse_material(TEST_FIGURE[0], (0.2, 0.75, 0.8, 1.0)))
    hang(bpy.data.objects.new(TEST_FIGURE[0], mesh), layout["figure"])

    def box(name, size, location, colour):
        x, y, z = (s / 2 for s in size)
        mesh = bpy.data.meshes.new(name)
        mesh.from_pydata([(-x, -y, -z), (x, -y, -z), (x, y, -z), (-x, y, -z), (-x, -y, z), (x, -y, z), (x, y, z), (-x, y, z)], [],
                         [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)])
        mesh.materials.append(_diffuse_material(name, colour))
        hang(bpy.data.objects.new(name, mesh), location)

    # The arm: a bar 0.12 m square from the figure across the bogie.
    (x0, y0, z0), (x1, _, _) = layout["arm"]
    box(TEST_FIGURE[1], (abs(x1 - x0), 0.12, 0.12), ((x0 + x1) / 2, y0, z0), (1.0, 0.35, 0.05, 1.0))
    # The tower: 0.4 m square.
    if layout["tower"] is not None:
        x, y, z, tall = layout["tower"]
        box(TEST_FIGURE[2], (0.4, 0.4, tall), (x, y, z + tall / 2), (0.9, 0.85, 0.2, 1.0))
    # The sun, shining from sun_from.
    light = bpy.data.lights.new(TEST_FIGURE[3], "SUN")
    light.energy = sun_strength
    light.angle = math.radians(0.53)  # the sun's own size: soft-edged shadows as a real one's
    sun = bpy.data.objects.new(TEST_FIGURE[3], light)
    sun.rotation_euler = Vector(layout["sun_from"]).to_track_quat("Z", "Y").to_euler()  # a sun shines down its -Z
    hang(sun, Vector(layout["figure"]) + Vector(layout["sun_from"]) * 10.0)
    return made


def _use_gpu(scene):
    """Cycles on the GPU when there is one (OptiX, else CUDA/HIP/oneAPI/Metal), else the CPU.
    That is set in Cycles' preferences (the compute device type, which devices are used), which are
    the user's, not the scene's: returns (what is used, undo), undo() putting them back as they
    were, Blender's "preferences changed" flag too (nothing for it to save on quitting)."""
    scene.cycles.device = "CPU"
    try:
        preferences = bpy.context.preferences.addons["cycles"].preferences
    except KeyError:
        return "CPU", lambda: None
    user = bpy.context.preferences
    dirty = user.is_dirty
    kind_before = preferences.compute_device_type
    use_before = {(d.type, d.id): d.use for d in preferences.devices}

    def undo():
        try:
            preferences.compute_device_type = kind_before
        except TypeError:
            pass
        for d in preferences.devices:  # one first listed now: Cycles' own default for it
            d.use = use_before.get((d.type, d.id), d.type != "CPU")
        user.is_dirty = dirty

    try:
        for kind in ("OPTIX", "CUDA", "HIP", "ONEAPI", "METAL"):
            try:
                preferences.compute_device_type = kind
            except TypeError:
                continue
            preferences.get_devices()
            devices = [d for d in preferences.devices if d.type == kind]
            if devices:
                for d in preferences.devices:
                    d.use = d.type == kind
                scene.cycles.device = "GPU"
                return "%s (%s)" % (kind, ", ".join(d.name for d in devices)), undo
        preferences.compute_device_type = kind_before
        return "CPU", undo
    except BaseException:
        undo()
        raise


def _render(scene, path):
    """Render the scene's current frame to path (PNG, RGBA) and read it back: h x w x 4, top row first."""
    scene.render.filepath = path
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    bpy.ops.render.render(write_still=True)
    image = bpy.data.images.load(path, check_existing=False)
    try:
        width, height = image.size
        pixels = np.empty(width * height * 4, dtype=np.float32)
        image.pixels.foreach_get(pixels)
    finally:
        bpy.data.images.remove(image)
    return pixels.reshape(height, width, 4)[::-1]


def _save_png(pixels, path):
    height, width = pixels.shape[:2]
    image = bpy.data.images.new(os.path.basename(path), width, height, alpha=True)
    try:
        image.pixels.foreach_set(np.ascontiguousarray(pixels[::-1], dtype=np.float32).ravel())
        image.filepath_raw = path
        image.file_format = "PNG"
        image.save()
    finally:
        bpy.data.images.remove(image)


def outline_overlay(video, mask, tint=(0.1, 0.85, 1.0), tint_alpha=0.28, line=(1.0, 0.0, 1.0), width=2):
    """The video (h x w x 3+) with the stand-in's silhouette (mask: h x w, 0..1) laid over it: a
    see-through tint inside and a solid line along its edge."""
    out = video[..., :3].copy()
    inside = mask > 0.5
    out[inside] = out[inside] * (1 - tint_alpha) + np.array(tint) * tint_alpha
    eroded = inside.copy()
    for _ in range(width):
        shrunk = eroded.copy()
        shrunk[1:, :] &= eroded[:-1, :]
        shrunk[:-1, :] &= eroded[1:, :]
        shrunk[:, 1:] &= eroded[:, :-1]
        shrunk[:, :-1] &= eroded[:, 1:]
        eroded = shrunk
    out[inside & ~eroded] = line
    return out


SHADOW_ON_STAND_IN = (1.0, 0.15, 0.1)  # shadow_overlay()'s tints
SHADOW_ELSEWHERE = (0.1, 0.45, 1.0)


def shadow_overlay(video, composite, stand_in, cg, least=0.08, floor=0.01):
    """Where the render darkened the video (a shadow caught), the CG itself aside: the video in
    grey, darkened on the stand-in tinted red, elsewhere (the ground) blue, the deeper the
    stronger; where the CG is, the composite as it is. video, composite: h x w x 3+ (0..1);
    stand_in, cg: h x w, 0..1 (any part of a pixel covered counts as the CG). A pixel is in shadow
    darkened by least of its brightness or more, and floor at least (no noise on black tyres).
    Returns (picture h x w x 3, share of the stand-in's pixels in shadow, share of the others',
    the deepest darkening, 0..1)."""
    before = video[..., :3].mean(axis=2)
    after = composite[..., :3].mean(axis=2)
    darker = np.clip((before - after) / np.maximum(before, 1e-4), 0.0, 1.0)
    cg = cg > 0.01
    on = (stand_in > 0.5) & ~cg
    off = (stand_in <= 0.5) & ~cg
    shadow = (darker >= least) & (before - after >= floor) & ~cg
    out = np.repeat(before[..., None] * 0.8, 3, axis=2)
    strength = np.where(shadow, 0.35 + 0.65 * darker, 0.0)[..., None]
    tint = np.where(on[..., None], np.array(SHADOW_ON_STAND_IN), np.array(SHADOW_ELSEWHERE))
    out = out * (1.0 - strength) + tint * strength
    out[cg] = composite[..., :3][cg]
    share = lambda where: float(shadow[where].mean()) if where.any() else 0.0  # noqa: E731
    return out, share(on), share(off), float(darker[~cg].max()) if (~cg).any() else 0.0


def render_checks(context, built, pictures, prefix, eevee=False, samples=16, denoise=False):
    """For each video picture N (frame frame_start + N), one PNG, prefix_fNNN.png, three images
    stacked: on top the video with the stand-in's silhouette (Workbench) laid over it, a tint and
    an outline (does it line up?); under it what the compositor makes of the stand-in in Cycles
    (do the test walls or the test figure's arm, if any, vanish behind the tyres?); at the bottom
    where that darkened the video, the CG aside (shadow_overlay(): red on the stand-in, blue on
    the ground; nothing coloured where nothing casts a shadow). Cycles renders samples a pixel,
    denoised or not. eevee: the first picture's composite in EEVEE too (prefix_fNNN_eevee.png).
    Returns [(path, notes)].
    Everything it changes is put back as it was (a .blend saved after it is as it was before; the
    preferences too, see _use_gpu()): the engine, the film, the compositing, the output path and
    format, the Workbench shading, the frame, each object's render visibility and holdout, and
    Cycles' samples, denoising, persistent data and device."""
    scene = context.scene
    collection = bpy.data.collections.get(COLLECTION)
    stand_in = collection_meshes(collection) if collection else []
    ground = bpy.data.objects.get(GROUND)
    saved = {o: (o.hide_render, getattr(o, "is_holdout", False)) for o in scene.objects}
    render = scene.render
    keep = (render.engine, render.film_transparent, render.use_compositing, render.filepath, scene.frame_current)
    keep_persistent = render.use_persistent_data
    cycles = getattr(scene, "cycles", None)
    keep_cycles = (cycles.samples, cycles.use_denoising, cycles.device) if cycles is not None else None
    image_settings = render.image_settings
    keep_image = [(name, getattr(image_settings, name)) for name in ("media_type", "file_format", "color_mode", "color_depth") if hasattr(image_settings, name)]
    shading = scene.display.shading
    keep_shading = (shading.light, shading.color_type, tuple(shading.single_color))
    device, undo_gpu = None, None
    out = []
    folder = tempfile.mkdtemp(prefix="polaris_a350_check_")
    try:
        for picture in pictures:
            frame = scene.frame_start + int(picture)
            scene.frame_set(frame)
            # 1. The silhouette: Workbench, flat white on a transparent film, nothing else.
            render.engine = "BLENDER_WORKBENCH"
            shading.light, shading.color_type, shading.single_color = "FLAT", "SINGLE", (1.0, 1.0, 1.0)
            render.film_transparent, render.use_compositing = True, False
            for o in scene.objects:
                o.hide_render = o not in stand_in
            for o in stand_in:
                o.is_holdout = False
            mask = _render(scene, os.path.join(folder, "mask_%03d.png" % picture))[..., 3]
            # 2. The CG: whatever else is rendered, the stand-in and the ground aside.
            for o, (hidden, _) in saved.items():
                o.hide_render = hidden or o in stand_in or o == ground
            cg = _render(scene, os.path.join(folder, "cg_%03d.png" % picture))[..., 3]
            # 3. The video alone: the compositor with nothing in front of it.
            render.engine = "CYCLES"
            if device is None:
                device, undo_gpu = _use_gpu(scene)
                scene.cycles.samples = samples
                scene.cycles.use_denoising = denoise
                render.use_persistent_data = True
            render.use_compositing = True
            for o in scene.objects:
                o.hide_render = True
            video = _render(scene, os.path.join(folder, "video_%03d.png" % picture))
            # 4. The stand-in as it will be used: hiding what is behind it, the video showing, the shadows caught.
            for o, (hidden, holdout) in saved.items():
                o.hide_render = hidden
                if o in stand_in:
                    o.is_holdout = holdout
            composite = _render(scene, os.path.join(folder, "composite_%03d.png" % picture))
            shadows, on, off, deepest = shadow_overlay(video, composite, mask, cg)
            path = "%s_f%03d.png" % (prefix, picture)
            panel = np.concatenate([outline_overlay(video, mask), composite[..., :3], shadows], axis=0)
            _save_png(np.concatenate([panel, np.ones(panel.shape[:2] + (1,), dtype=np.float32)], axis=2), path)
            notes = ("picture %d (frame %d): silhouette %.1f %% of the frame, CG %.1f %%; in shadow: %.1f %% of the stand-in, "
                     "%.1f %% of the rest, deepest %.0f %% darker; Cycles %s, %d samples%s" % (
                         picture, frame, 100 * float((mask > 0.5).mean()), 100 * float((cg > 0.01).mean()), 100 * on, 100 * off,
                         100 * deepest, device, samples, ", denoised" if denoise else ""))
            if eevee and picture == pictures[0]:
                for engine in ("BLENDER_EEVEE", "BLENDER_EEVEE_NEXT"):
                    try:
                        render.engine = engine
                        break
                    except TypeError:
                        continue
                eevee_path = "%s_f%03d_eevee.png" % (prefix, picture)
                image = _render(scene, os.path.join(folder, "eevee_%03d.png" % picture))
                _save_png(np.concatenate([image[..., :3], np.ones(image.shape[:2] + (1,), dtype=np.float32)], axis=2), eevee_path)
                out.append((eevee_path, "picture %d: EEVEE composite (%s)" % (picture, render.engine)))
                render.engine = "CYCLES"
            out.append((path, notes))
    finally:
        for o, (hidden, holdout) in saved.items():
            o.hide_render = hidden
            if hasattr(o, "is_holdout"):
                o.is_holdout = holdout
        render.engine, render.film_transparent, render.use_compositing, render.filepath = keep[:4]
        render.use_persistent_data = keep_persistent
        if cycles is not None:
            cycles.samples, cycles.use_denoising, cycles.device = keep_cycles
        if undo_gpu is not None:
            undo_gpu()
        for name, value in keep_image:  # the media type first: it decides which formats there are
            try:
                setattr(image_settings, name, value)
            except (TypeError, ValueError):
                pass
        shading.light, shading.color_type, shading.single_color = keep_shading
        scene.frame_set(keep[4])
        for name in os.listdir(folder):
            os.remove(os.path.join(folder, name))
        os.rmdir(folder)
    return out


def describe(built):
    """What was done, for the console (and the report)."""
    lines = []
    for part in built.report.get("parts", []):
        lines.append("%s: %d triangles, hangs on %s, posed %s, %d meshes left out, %d invisible primitives, weights widened %d" % (
            part["name"], part["faces"], part["hangs_on"], part["animations"] or "-", len(part["skipped_nodes"]), part["invisible_primitives"], part["weights_widened"]))
        for disc in part.get("fan_discs", []):
            lines.append("%s: a solid fan disc, radius %.2f m (the blades reach %.3f m), %d triangles, at %s (the model's), under %s%s" % (
                part["name"], disc["radius"], disc["blades"], disc["faces"], ", ".join("%.3f" % v for v in disc["centre"]), disc["node"],
                " (and %s: the same fan)" % ", ".join(disc["same_fan"]) if disc["same_fan"] else ""))
    extensions = {}
    for part in built.report.get("parts", []):
        for name, where in part["extensions"].items():
            extensions.setdefault(name, set()).update(where)
    lines.append("extensions seen: " + ", ".join("%s (%s)" % (n, "/".join(sorted(w))) for n, w in sorted(extensions.items())))
    for where, what, why in built.report.get("skipped_attachments", []):
        lines.append("attachment left out: %s (%s)" % (what, why))
    for name, unplayed in sorted(built.report.get("not_played", {}).items()):
        lines.append("%s: not played by MSFS (no behaviour of it names them), left as exported: %s" % (name, ", ".join(unplayed)))
    for animation, (key, note) in sorted(built.report.get("gear_keys", {}).items()):
        lines.append("%s = %s: %s" % (animation, key if clip_share(key) is not None else "%.2f" % key, note))
    return lines


def make_parser():
    import argparse

    parser = argparse.ArgumentParser(prog="polaris_cam_a350_holdout.py")
    parser.add_argument("--take", help="import this take first (polaris_cam_motion_import.py beside this file)")
    # As polaris_cam_motion_import.py's own (add_scene_arguments()), for --take.
    parser.add_argument("--no-cycles", action="store_true", help="with --take: leave the render engine as it is (else Cycles, denoised)")
    parser.add_argument("--cpu", action="store_true", help="with --take: Cycles on the CPU (else the GPU when there is one)")
    parser.add_argument("--no-shadow-catcher", action="store_true", help="with --take: the ground only drawn, not a shadow catcher")
    parser.add_argument("--aircraft", default=DEFAULT_AIRCRAFT)
    parser.add_argument("--preset", default=DEFAULT_PRESET)
    parser.add_argument("--lod", type=int, default=0)
    parser.add_argument("--mode", default=MODES[0], choices=MODES,
                        help="shadow-catcher (default, Cycles): hides what is behind it, the CG's shadows fall on it; "
                             "holdout: hides what is behind it (EEVEE too); ghost, wire: seen, to check where it is")
    parser.add_argument("--chocks", action="store_true", help="keep the wheel chocks (ground equipment) when the take shows them")
    parser.add_argument("--gear", default="ground",
                        help="ground | cfg | a keyframe (Gear_N's: 100 extended .. 200 compressed; "
                             "a gear in two clips: Gear_N_Deploy 100%% and Gear_N_Compression (KEY - 100)%%)")
    parser.add_argument("--pose", action="append", default=[], metavar="ANIMATION=KEY",
                        help="pose any animation MSFS plays (one its part's behaviours name) at a keyframe, as the take "
                             "shows the aircraft (again for each one); KEY a keyframe or N%% of the clip (MSFS's code "
                             "over its Length), e.g. Gear_0_Doors=100%%: the nose gear's forward doors open")
    parser.add_argument("--viewport", action="store_true",
                        help="every 3D view's Solid shading coloured by object, the stand-in seen through there")
    parser.add_argument("--test-walls", action="store_true", help="two bright walls through the left main gear's bogie")
    parser.add_argument("--test-figure", action="store_true",
                        help="a person-high column by the left main gear, its arm across the bogie, a tower whose shadow reaches "
                             "the gear above the tyres, and a low sun (add_test_figure)")
    parser.add_argument("--report", help="write what was done as JSON here")
    parser.add_argument("--check-frames", help="video pictures to check, e.g. 0,85,125,209 (see render_checks)")
    parser.add_argument("--check-out", default=os.path.join(tempfile.gettempdir(), "a350_holdout"), help="the check PNGs' path prefix")
    parser.add_argument("--check-samples", type=int, default=16, help="Cycles' samples for the checks (the scene's own are put back)")
    parser.add_argument("--check-denoise", action="store_true", help="the checks denoised")
    parser.add_argument("--check-eevee", action="store_true", help="the first checked picture in EEVEE too")
    parser.add_argument("--no-importer-check", action="store_true", help="skip comparing Blender's import with this script's reading")
    parser.add_argument("--clean", action="store_true", help="first remove Blender's startup Cube, Light and Camera")
    parser.add_argument("--save")
    return parser


def _command_line(argv):
    parser = make_parser()
    a = parser.parse_args(argv)
    try:
        poses = parse_poses(a.pose)
    except ValueError as e:
        parser.error(str(e))
    if a.clean:
        for name, kind in (("Cube", "MESH"), ("Light", "LIGHT"), ("Camera", "CAMERA")):
            obj = bpy.data.objects.get(name)
            if obj is not None and obj.type == kind:
                bpy.data.objects.remove(obj, do_unlink=True)
    if a.take:
        import importlib.util

        sys.dont_write_bytecode = True
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "polaris_cam_motion_import.py")
        spec = importlib.util.spec_from_file_location("polaris_cam_motion_import", path)
        importer = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(importer)
        result = importer.import_take(bpy.context, a.take, cycles=not a.no_cycles, gpu=not a.cpu, shadow_catcher=not a.no_shadow_catcher)
        for line in result.warnings:
            print("WARNING:", line)
        for line in result.notes:
            print(line)
    gear = a.gear if a.gear in ("ground", "cfg") else float(a.gear)
    built = build_holdout(bpy.context, a.aircraft, a.preset, a.lod, a.mode, a.chocks, gear, check=not a.no_importer_check,
                          update_viewport=a.viewport, poses=poses)
    for line in built.warnings:
        print("WARNING:", line)
    for line in describe(built) + built.notes:
        print(line)
    if a.test_walls:
        for wall in add_test_walls(bpy.context, built):
            print("test wall:", wall.name, tuple(round(v, 3) for v in wall.location))
    if a.test_figure:
        made = add_test_figure(bpy.context, built)
        if not made:
            print("WARNING: no left main gear's tyres to stand the test figure by")
        for obj in made:
            print("test figure:", obj.name, tuple(round(v, 3) for v in obj.location))
    if a.check_frames:
        pictures = [int(v) for v in a.check_frames.split(",") if v.strip()]
        built.report["checks"] = render_checks(bpy.context, built, pictures, a.check_out, a.check_eevee, a.check_samples, a.check_denoise)
        for path, notes in built.report["checks"]:
            print("check:", path, "-", notes)
    if a.report:
        with open(a.report, "w", encoding="utf-8") as f:
            json.dump(dict(built.report, warnings=built.warnings), f, indent=1, default=str)
    if a.save:
        bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath(a.save), compress=True)
        print("saved", a.save)
    return built


if __name__ == "__main__" and bpy is not None:
    arguments = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    if arguments or bpy.app.background:
        _command_line(arguments)
    else:
        built = build_holdout(bpy.context)
        for line in built.warnings:
            print("WARNING:", line)
        for line in describe(built) + built.notes:
            print(line)
        print("Seen through in the viewport: Viewport Shading > Color > Object (left as it was: set_mode(..., update_viewport=True) sets it).")
