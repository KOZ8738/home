# Polaris Cam: where a concert's characters stand, for the top-down framing map (取景俯視圖) and the
# preview's figures (預覽人形框), 0.3.15.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.
#
# Reads a stage scene (read only: nothing in it is changed and it is never saved) and writes where
# each character stands, against the aircraft's reference point, into a JSON file on this computer,
# by default %LOCALAPPDATA%\Polaris Cam\cast.json, which Polaris Cam reads. It refuses to write into
# a folder that is in a git work tree: a stage's places are the show's, not the repository's.
#
#   blender --background <stage.blend> --python polaris_cam_cast_export.py --
#       [--out <cast.json>] [--outline <aircraft_outline.json>] [--nose-forward <m>] [--ground <m>]
#       [--frame auto|apron|aircraft] [--root <object>] [--collection <name>] [--front -Y]
# In Blender: open the stage, Scripting > Open this file > Run Script: the same, with the defaults.
#
# The characters, in this order of what the scene has:
# - objects with a custom property polaris_cast_name (their name there; any scene);
# - else the apron stage's performers (custom property apron_role = "performer", the name
#   the first word of their `label`, e.g. 星野 of "星野 主唱", their id apron_pid);
# - else, with --collection, every object of that collection whose parent is not in it too.
# Each one's feet are its origin; its height the top of its bounding box above them (a seated
# drummer's is less); the way it faces its local front axis (--front, -Y by default, Blender's: the
# apron stage's stand-ins face their local -Y), turned as the object is.
#
# The frames (--frame):
# - apron (the apron stage's; auto when the scene has APRON_STAGE_ROOT): the origin is the ground
#   under the aircraft's nose tip, +Y towards the tail (the aircraft stands on +Y, its nose pointing
#   to -Y, at the stage and the audience), +X the audience's right (the aircraft's left), +Z up;
#   places are taken in APRON_STAGE_ROOT's own frame (moved or turned to line the stage up with a
#   plate, it is still the nose's). Against the reference point: right = -X, forward =
#   nose_forward - Y, up = Z - ground, where nose_forward is how far the nose tip is ahead of the
#   reference point and ground how far the ground is below it. Both come from --nose-forward and
#   --ground, else from the outline polaris_cam_topdown_outline.py wrote (its nose_forward_m and
#   ground_m: the model's own nose and flight_model.cfg's static_cg_height); without either, nothing
#   is written.
# - aircraft: the scene is already in the reference point's frame (X right, Y forward, Z up, metres,
#   as polaris_cam_motion_import.py's "Polaris aircraft reference point" at the origin).
#
# The file (format_version 1; Polaris Cam reads what it knows and leaves the rest):
#   {"format": "polaris-cam-cast", "format_version": 1, "units": "m",
#    "characters": [{"name": "星野", "right": 0.0, "up": -4.5, "forward": 38.5, "facing": 0.0, "height": 1.7,
#                    "id": "a1", "label": "星野 主唱"}, ...], ...}
# right, up, forward: metres from the aircraft's reference point to the character's feet (right of it,
# above it: negative on the ground below it, ahead of it). facing: degrees seen from above, 0 the way
# the aircraft's nose points (+forward), 90 to its right (+right), -90 to its left, 180 aft.
# height: metres from the feet to the top of the head (1.6 when not given).

import datetime
import json
import math
import os
import sys
import tempfile

try:
    import bpy
except ImportError:  # the parts that do not need Blender run (and are tested) without it
    bpy = None

FORMAT = "polaris-cam-cast"
FORMAT_VERSION = 1
OUTLINE_FORMAT = "polaris-cam-aircraft-outline"
DEFAULT_HEIGHT = 1.6
APRON_ROOT = "APRON_STAGE_ROOT"
FRAMES = ("auto", "apron", "aircraft")
# The local axes a character can face along: name -> (x, y, z).
FRONTS = {"-Y": (0.0, -1.0, 0.0), "+Y": (0.0, 1.0, 0.0), "-X": (-1.0, 0.0, 0.0), "+X": (1.0, 0.0, 0.0)}
# Heights beyond these are taken for a mistake (an empty's bounding box, a scaled marker): 1.6 m then.
LOWEST_HEIGHT, HIGHEST_HEIGHT = 0.3, 4.0


class CastError(Exception):
    pass


# --- no Blender -----------------------------------------------------------------------------------


def default_folder():
    """%LOCALAPPDATA%\\Polaris Cam, where Polaris Cam looks for its framing files."""
    base = os.environ.get("LOCALAPPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Local")
    return os.path.join(base, "Polaris Cam")


def default_out_path():
    return os.path.join(default_folder(), "cast.json")


def default_outline_path():
    return os.path.join(default_folder(), "aircraft_outline.json")


def inside_git_repo(path):
    """The git work tree a path would be written into (a folder above it with .git), or None."""
    folder = os.path.dirname(os.path.abspath(path))
    while True:
        if os.path.exists(os.path.join(folder, ".git")):
            return folder
        parent = os.path.dirname(folder)
        if parent == folder:
            return None
        folder = parent


def write_json_atomic(path, document):
    """UTF-8 JSON (names as they are, not \\u escapes), written whole or not at all, never into a git
    work tree."""
    repo = inside_git_repo(path)
    if repo is not None:
        raise CastError("not written: %s is in a git work tree (%s); the stage's places stay on this computer" % (path, repo))
    folder = os.path.dirname(os.path.abspath(path))
    os.makedirs(folder, exist_ok=True)
    handle, temporary = tempfile.mkstemp(prefix=".cast-", suffix=".tmp", dir=folder)
    try:
        with os.fdopen(handle, "w", encoding="utf-8", newline="\n") as f:
            json.dump(document, f, ensure_ascii=False, indent=1)
            f.write("\n")
        os.replace(temporary, path)
    except BaseException:
        try:
            os.remove(temporary)
        except OSError:
            pass
        raise
    return os.path.abspath(path)


def plus_zero(value, digits):
    """Rounded, and 0, never -0."""
    return round(value, digits) + 0.0


def wrap180(degrees):
    degrees = math.fmod(degrees, 360.0)
    if degrees > 180:
        degrees -= 360
    elif degrees <= -180:
        degrees += 360
    return degrees


def character_name(label, fallback):
    """The name in an apron stage's label: its first word (星野 of 星野 主唱); the fallback
    when there is none."""
    if isinstance(label, str):
        words = label.replace("\u3000", " ").split()
        if words:
            return words[0]
    return fallback


def apron_to_aircraft(x, y, z, nose_forward, ground):
    """An apron stage's place (origin under the nose tip, +Y aft, +X the aircraft's left, +Z up) as
    (right, up, forward) from the reference point: nose_forward ahead of it is the nose tip, ground
    below it the ground."""
    return -x, z - ground, nose_forward - y


def apron_facing(dx, dy):
    """The way a stage direction (dx, dy) points, as facing degrees (0 the aircraft's forward, 90 its
    right): the stage's -Y is the aircraft's forward, its -X the aircraft's right."""
    return wrap180(math.degrees(math.atan2(-dx, -dy)))


def aircraft_facing(dx, dy):
    """A direction in the reference point's frame (x right, y forward) as facing degrees."""
    return wrap180(math.degrees(math.atan2(dx, dy)))


def alignment_from_outline(document):
    """(nose_forward, ground) from polaris_cam_topdown_outline.py's file, or a CastError saying what is missing."""
    if not isinstance(document, dict) or document.get("format") != OUTLINE_FORMAT:
        raise CastError("not an aircraft outline (format %r)" % (document.get("format") if isinstance(document, dict) else None))
    nose, ground = document.get("nose_forward_m"), document.get("ground_m")
    if not isinstance(nose, (int, float)) or not isinstance(ground, (int, float)) or not math.isfinite(nose) or not math.isfinite(ground):
        raise CastError("the outline has no nose_forward_m and ground_m (made by an older script?)")
    return float(nose), float(ground)


def read_alignment(path):
    with open(path, encoding="utf-8-sig") as f:
        return alignment_from_outline(json.load(f))


def character(name, right, up, forward, facing=None, height=None, **extra):
    """One character as the file has it: metres to the centimetre's tenth, degrees to the hundredth."""
    out = {"name": name, "right": plus_zero(right, 3), "up": plus_zero(up, 3), "forward": plus_zero(forward, 3)}
    if facing is not None:
        out["facing"] = plus_zero(wrap180(facing), 2)
    out["height"] = plus_zero(height if height is not None else DEFAULT_HEIGHT, 3)
    for key, value in extra.items():
        if value is not None and value != "":
            out[key] = value
    return out


def cast_document(characters, source=None, notes=()):
    if not characters:
        raise CastError("no characters")
    document = {
        "format": FORMAT,
        "format_version": FORMAT_VERSION,
        "units": "m",
        "axes": "right, up, forward: metres from the aircraft's reference point to the feet; facing: degrees seen from above, "
                "0 the way the nose points (+forward), 90 to the right (+right); height: feet to the top of the head",
        "characters": list(characters),
        "made_by": "polaris_cam_cast_export.py",
        "made_at": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
    }
    if source:
        document["source"] = source
    if notes:
        document["notes"] = list(notes)
    return document


def check_cast(document):
    """What Polaris Cam would refuse in a cast file (as motion_overlay.hpp's parse_cast reads it):
    a list of problems, empty when it reads."""
    problems = []
    if not isinstance(document, dict):
        return ["not a JSON object"]
    if document.get("format") not in (None, FORMAT):
        problems.append("format is %r, not %r" % (document.get("format"), FORMAT))
    version = document.get("format_version")
    if not isinstance(version, int) or isinstance(version, bool) or version < 1:
        problems.append("format_version must be a whole number from 1")
    characters = document.get("characters")
    if not isinstance(characters, list):
        return problems + ["characters must be a list"]
    for i, c in enumerate(characters):
        where = "characters[%d]" % i
        if not isinstance(c, dict):
            problems.append(where + " is not an object")
            continue
        if not isinstance(c.get("name"), str) or not c["name"].strip():
            problems.append(where + ".name must be text")
        for key in ("right", "up", "forward"):
            v = c.get(key)
            if not isinstance(v, (int, float)) or isinstance(v, bool) or not math.isfinite(v) or abs(v) > 1000:
                problems.append("%s.%s must be a number of metres (within ±1000)" % (where, key))
        if "facing" in c and c["facing"] is not None:
            v = c["facing"]
            if not isinstance(v, (int, float)) or isinstance(v, bool) or not math.isfinite(v):
                problems.append(where + ".facing must be degrees")
        if "height" in c and c["height"] is not None:
            v = c["height"]
            if not isinstance(v, (int, float)) or isinstance(v, bool) or not (0 < v <= 10):
                problems.append(where + ".height must be metres (above 0, up to 10)")
    return problems


def summary(document, path):
    lines = ["written %s: %d characters" % (path, len(document["characters"]))]
    for c in document["characters"]:
        lines.append("  %-8s right %7.3f  up %7.3f  forward %7.3f m  facing %7.2f°  height %.3f m" % (
            c["name"], c["right"], c["up"], c["forward"], c.get("facing", float("nan")), c["height"]))
    for note in document.get("notes", []):
        lines.append("NOTE: " + note)
    return lines


# --- in Blender ---------------------------------------------------------------------------------------


def _matrix_rows(m):
    return [[m[r][c] for c in range(4)] for r in range(4)]


def _apply(rows, point):
    return tuple(sum(rows[r][c] * (point[c] if c < 3 else 1.0) for c in range(4)) for r in range(3))


def _turn(rows, vector):
    return tuple(sum(rows[r][c] * vector[c] for c in range(3)) for r in range(3))


def stage_objects(scene, collection=None):
    """The characters' objects, and how they were found."""
    objects = list(scene.objects)
    named = [o for o in objects if isinstance(o.get("polaris_cast_name"), str) and o["polaris_cast_name"].strip()]
    if named:
        return named, "polaris_cast_name"
    performers = [o for o in objects if o.get("apron_role") == "performer"]
    if performers:
        return performers, "apron_role=performer"
    if collection:
        group = bpy.data.collections.get(collection)
        if group is None:
            raise CastError("no collection %r in the scene" % collection)
        members = set(group.all_objects)
        return [o for o in group.all_objects if o.parent not in members], "collection %s" % collection
    raise CastError("no characters found: give objects a custom property polaris_cast_name, or name a collection with --collection")


def read_stage(scene, root_name=None, collection=None, front="-Y"):
    """Each character's name, id, label, feet, height and facing direction, in the root's frame (the
    world's without one): [(name, id, label, (x, y, z), height, (dx, dy))], and notes."""
    root = bpy.data.objects.get(root_name) if root_name else None
    if root_name and root is None:
        raise CastError("no object %r to take places from" % root_name)
    to_root = _matrix_rows(root.matrix_world.inverted()) if root is not None else None
    objects, found = stage_objects(scene, collection)
    axis = FRONTS[front]
    notes = ["characters: %s%s" % (found, ", places in %s's frame" % root.name if root is not None else "")]
    out = []
    for obj in objects:
        world = _matrix_rows(obj.matrix_world)
        if to_root is not None:
            local = [[sum(to_root[r][k] * world[k][c] for k in range(4)) for c in range(4)] for r in range(4)]
        else:
            local = world
        feet = (local[0][3], local[1][3], local[2][3])
        corners = [_apply(local, corner) for corner in obj.bound_box]
        height = max(c[2] for c in corners) - feet[2]
        if not (LOWEST_HEIGHT <= height <= HIGHEST_HEIGHT):
            notes.append("%s: its bounding box is %.2f m above its origin, taken for 1.6 m" % (obj.name, height))
            height = DEFAULT_HEIGHT
        d = _turn(local, axis)
        label = obj.get("label") if isinstance(obj.get("label"), str) else None
        pid = obj.get("apron_pid") if isinstance(obj.get("apron_pid"), str) else None
        name = obj["polaris_cast_name"].strip() if isinstance(obj.get("polaris_cast_name"), str) else character_name(label, pid or obj.name)
        out.append((name, pid or obj.name, label, feet, height, (d[0], d[1])))
    out.sort(key=lambda c: (c[3][0], c[3][1]))  # the stage's X: an apron stage's audience left to right
    return out, notes


def export_cast(context, out=None, outline=None, nose_forward=None, ground=None, frame="auto", root=None, collection=None, front="-Y"):
    """The scene's characters into the cast file; returns (document, path). Nothing in the scene changes."""
    if frame not in FRAMES:
        raise CastError("--frame must be one of %s" % ", ".join(FRAMES))
    if front not in FRONTS:
        raise CastError("--front must be one of %s" % ", ".join(FRONTS))
    if frame == "auto":
        frame = "apron" if bpy.data.objects.get(APRON_ROOT) is not None else "aircraft"
    if root is None and frame == "apron" and bpy.data.objects.get(APRON_ROOT) is not None:
        root = APRON_ROOT
    stage, notes = read_stage(context.scene, root, collection, front)
    source = {"blend": bpy.data.filepath or "(not saved)", "scene": context.scene.name, "frame": frame}
    if frame == "apron":
        aligned_from = "--nose-forward / --ground"
        if nose_forward is None or ground is None:
            path = outline or default_outline_path()
            try:
                from_outline = read_alignment(path)
            except (OSError, ValueError, CastError) as e:
                raise CastError("the apron stage is measured from the nose tip: give --nose-forward and --ground (metres), "
                                "or first run polaris_cam_topdown_outline.py, whose %s says where the nose and the ground are (%s)" % (path, e))
            nose_forward = from_outline[0] if nose_forward is None else nose_forward
            ground = from_outline[1] if ground is None else ground
            aligned_from = path
        source.update(nose_forward_m=round(nose_forward, 3), ground_m=round(ground, 3), aligned_from=aligned_from)
    characters = []
    for name, pid, label, feet, height, (dx, dy) in stage:
        if frame == "apron":
            right, up, forward = apron_to_aircraft(feet[0], feet[1], feet[2], nose_forward, ground)
            facing = apron_facing(dx, dy)
        else:
            right, up, forward = feet[0], feet[2], feet[1]
            facing = aircraft_facing(dx, dy)
        facing = None if math.hypot(dx, dy) < 1e-6 else facing  # facing straight up or down: no way seen from above
        characters.append(character(name, right, up, forward, facing, height, id=pid, label=label))
    document = cast_document(characters, source, notes)
    problems = check_cast(document)
    if problems:
        raise CastError("; ".join(problems))
    path = write_json_atomic(out or default_out_path(), document)
    return document, path


def make_parser():
    import argparse

    parser = argparse.ArgumentParser(prog="polaris_cam_cast_export.py")
    parser.add_argument("--out", default=None, help="the JSON written (default %%LOCALAPPDATA%%\\Polaris Cam\\cast.json)")
    parser.add_argument("--outline", default=None, help="the aircraft outline the apron frame is lined up with "
                                                         "(default %%LOCALAPPDATA%%\\Polaris Cam\\aircraft_outline.json)")
    parser.add_argument("--nose-forward", type=float, default=None, help="metres the nose tip is ahead of the reference point")
    parser.add_argument("--ground", type=float, default=None, help="metres the ground is below the reference point")
    parser.add_argument("--frame", default="auto", choices=FRAMES)
    parser.add_argument("--root", default=None, help="the object whose frame places are taken in (apron: APRON_STAGE_ROOT)")
    parser.add_argument("--collection", default=None, help="every object of this collection is a character (when none is marked)")
    parser.add_argument("--front", default="-Y", choices=sorted(FRONTS), help="the characters' local front axis")
    return parser


def _command_line(argv):
    a = make_parser().parse_args(argv)
    document, path = export_cast(bpy.context, a.out, a.outline, a.nose_forward, a.ground, a.frame, a.root, a.collection, a.front)
    for line in summary(document, path):
        print(line)
    return document


if __name__ == "__main__" and bpy is not None:
    arguments = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    try:
        _command_line(arguments)
    except CastError as e:
        print("ERROR:", e)
        if bpy.app.background:
            sys.exit(1)
