# Polaris Cam: a motion-control take into Blender (運動控制測試).
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.
#
# A take is three files Polaris Cam writes side by side in
# %LOCALAPPDATA%\Polaris Cam\motion: take-<date>-<time>.mp4, .csv and .json.
# The .mp4 is MSFS's own main view, recorded one picture per step of the
# camera; line N of the .csv is the pose picture N was drawn from. This makes
# a camera that has that pose on frame frame_start + N, at the take's frame
# rate and picture size, with the .mp4 behind it.
#
# In Blender (5.2 tested): Scripting > Open this file > Run Script. A file
# browser opens for the take's .json, and File > Import gets
# "Polaris Cam motion take (.json)" for later takes.
#
# From a command line:
#   blender --background [file.blend] --python polaris_cam_motion_import.py -- take.json
#       [--fov-axis auto|vertical|horizontal|diagonal] [--frame-start 1] [--ground <m>]
#       [--no-cube] [--no-composite] [--save out.blend]
#
# The world: the aircraft's reference point at the take's first picture is the
# origin, Z is straight up, Y is the aircraft's heading along the ground and
# X its right, in metres. The ground is a plane ground metres below the origin
# when the take (or --ground) knows how far that is.
#
# MSFS gives a camera's field of view as one angle in radians; which angle (the
# picture's width, height or diagonal) Polaris Cam measures before each take
# (the .json's fov.axis). That angle spans MSFS's whole game window (the
# .json's view); the .mp4 is the 16:9 part at its middle (view.crop). The
# camera here gets a 36 mm wide sensor (fit to the width) and the focal
# length that spans the .mp4's width.

bl_info = {
    "name": "Polaris Cam motion take",
    "author": "Polaris",
    "version": (0, 2, 0),
    "blender": (4, 2, 0),
    "location": "File > Import > Polaris Cam motion take (.json)",
    "description": "A camera from a Polaris Cam motion-control take, frame by frame, with its video behind it",
    "category": "Import-Export",
}

import csv
import json
import math
import os
import sys

import bpy
from bpy.props import BoolProperty, EnumProperty, FloatProperty, IntProperty, StringProperty
from mathutils import Matrix, Vector

FOV_AXES = ("vertical", "horizontal", "diagonal")
SENSOR_WIDTH_MM = 36.0


class Take:
    """A take's .json and its .csv rows."""

    def __init__(self, json_path):
        with open(json_path, encoding="utf-8") as f:
            self.info = json.load(f)
        if self.info.get("format") != "polaris-cam-motion":
            raise ValueError("not a Polaris Cam motion take: " + json_path)
        self.folder = os.path.dirname(os.path.abspath(json_path))
        self.name = os.path.splitext(self.info["csv"])[0]
        self.csv_path = os.path.join(self.folder, self.info["csv"])
        self.mp4_path = os.path.join(self.folder, self.info["mp4"])
        with open(self.csv_path, newline="", encoding="utf-8") as f:
            self.rows = list(csv.DictReader(f))
        self.fps = int(self.info["fps"])
        self.width = int(self.info["width"])
        self.height = int(self.info["height"])
        # The game window MSFS's fov spans, and the part of it in the .mp4.
        view = self.info.get("view") or {}
        self.view_width = float(view.get("width") or self.width)
        self.view_height = float(view.get("height") or self.height)
        crop = view.get("crop") or [0, 0, self.view_width, self.view_height]
        self.crop_width = float(crop[2])
        self.crop_height = float(crop[3])
        # Where the view's middle (MSFS's optical axis) is in the .mp4, from the
        # .mp4's own middle, in crop pixels: right and down. Half a pixel when
        # the window's size and the crop's differ by an odd number.
        self.axis_right = (self.view_width / 2 - float(crop[0])) - self.crop_width / 2
        self.axis_down = (self.view_height / 2 - float(crop[1])) - self.crop_height / 2


def horizontal_tan(fov, axis, width, height):
    """tan of half the angle across a width x height view, for each reading of MSFS's fov."""
    t = math.tan(fov / 2)
    if axis == "vertical":
        return t * width / height
    if axis == "diagonal":
        return t * width / math.hypot(width, height)
    return t


def lens_mm(fov, axis, take):
    """The focal length, on a SENSOR_WIDTH_MM sensor, that spans the .mp4's width."""
    across = horizontal_tan(fov, axis, take.view_width, take.view_height) * take.crop_width / take.view_width
    return (SENSOR_WIDTH_MM / 2) / across


def camera_axes(heading, pitch, bank):
    """The camera's right, up and forward in the world, from the .csv's degrees:
    heading right of +Y, pitch up, bank clockwise as seen from behind."""
    h, p, b = (math.radians(v) for v in (heading, pitch, bank))
    forward = Vector((math.sin(h) * math.cos(p), math.cos(h) * math.cos(p), math.sin(p)))
    up0 = Vector((-math.sin(h) * math.sin(p), -math.cos(h) * math.sin(p), math.cos(p)))
    right0 = Vector((math.cos(h), -math.sin(h), 0.0))
    up = up0 * math.cos(b) + right0 * math.sin(b)
    right = right0 * math.cos(b) - up0 * math.sin(b)
    return right, up, forward


def camera_rotation(heading, pitch, bank):
    """A Blender camera looks down its -Z with +Y up: its axes are right, up, -forward."""
    right, up, forward = camera_axes(heading, pitch, bank)
    return Matrix((right, up, -forward)).transposed().to_quaternion()


class Imported:
    def __init__(self):
        self.camera = None
        self.warnings = []
        self.notes = []


def _keyframes_linear():
    """New keyframes linear while the take's are made (a key on every frame; motion blur reads between them)."""
    edit = bpy.context.preferences.edit
    before = edit.keyframe_new_interpolation_type
    edit.keyframe_new_interpolation_type = "LINEAR"
    return lambda: setattr(edit, "keyframe_new_interpolation_type", before)


def _composite(scene, clip):
    """The take's video behind what Blender renders (the film transparent)."""
    scene.render.film_transparent = True
    if hasattr(scene, "compositing_node_group"):  # Blender 5: compositing is a node group
        tree = bpy.data.node_groups.new("Polaris Cam composite", "CompositorNodeTree")
        tree.interface.new_socket("Image", in_out="OUTPUT", socket_type="NodeSocketColor")
        scene.compositing_node_group = tree
        output = tree.nodes.new("NodeGroupOutput")
    else:  # Blender 4
        scene.use_nodes = True
        tree = scene.node_tree
        tree.nodes.clear()
        output = tree.nodes.new("CompositorNodeComposite")
    layers = tree.nodes.new("CompositorNodeRLayers")
    movie = tree.nodes.new("CompositorNodeMovieClip")
    movie.clip = clip
    over = tree.nodes.new("CompositorNodeAlphaOver")
    images = [s for s in over.inputs if s.type == "RGBA"]
    tree.links.new(movie.outputs["Image"], images[0])  # behind
    tree.links.new(layers.outputs["Image"], images[1])  # in front
    tree.links.new(over.outputs[0], output.inputs[0])
    layers.location, movie.location, over.location, output.location = (-300, 200), (-300, -150), (0, 0), (250, 0)
    return tree


def import_take(context, json_path, fov_axis="auto", frame_start=1, ground=None, add_cube=True, composite=True):
    take = Take(json_path)
    result = Imported()
    scene = context.scene
    info = take.info

    # The take's angle reading: measured, or (not measured) vertical, said so.
    measured = (info.get("fov") or {}).get("axis", "unknown")
    if fov_axis == "auto":
        if measured in FOV_AXES:
            axis = measured
        else:
            axis = "vertical"
            result.warnings.append(
                "The take did not measure which angle MSFS's fov is; vertical is assumed (unverified). "
                "Set the fov axis by hand to try another."
            )
    else:
        axis = fov_axis
        if measured in FOV_AXES and measured != axis:
            result.warnings.append("The take measured the fov as %s; %s was asked for." % (measured, axis))
    # What the take found out about itself.
    response = info.get("response") or {}
    if not response.get("measured"):
        result.warnings.append("The take did not measure how many pictures MSFS takes to show a new pose: its frames may be one or more off.")
    elif int(response.get("settle_used") or 0) <= int((response.get("latency_pictures") or [0, 0])[1]):
        result.warnings.append("The take waited fewer pictures than MSFS takes to show a new pose: the video is behind the log.")
    convention = info.get("convention") or {}
    unverified = [name for name in ("yaw", "pitch", "x") if not convention.get(name + "_verified")]
    if unverified:
        result.warnings.append("The take could not verify which way MSFS takes: %s. Moves along those may be mirrored." % ", ".join(unverified))
    readback = info.get("readback") or {}
    if readback.get("lines") and not readback.get("position_agrees", readback.get("agrees")):
        result.warnings.append("MSFS's own read-back of the camera's place disagrees with the log (see the .json's readback): do not trust this take.")
    if (info.get("frame_generation") or {}).get("on"):
        result.warnings.append("Frame generation was on while the take was recorded: some pictures may be made-up ones.")

    # The scene: the take's rate and picture, one frame per picture.
    frames = len(take.rows)
    scene.render.fps = take.fps
    scene.render.fps_base = 1.0
    scene.render.resolution_x = take.width
    scene.render.resolution_y = take.height
    scene.render.resolution_percentage = 100
    scene.render.pixel_aspect_x = scene.render.pixel_aspect_y = 1.0
    scene.render.use_motion_blur = False  # each picture was taken with MSFS's camera standing still
    scene.frame_start = frame_start
    scene.frame_end = frame_start + frames - 1

    # The camera.
    data = bpy.data.cameras.new(take.name)
    data.sensor_fit = "HORIZONTAL"
    data.sensor_width = SENSOR_WIDTH_MM
    # Blender's shift is in parts of the picture's width: + moves what is seen
    # left (x) and down (y).
    data.shift_x = -take.axis_right / take.crop_width
    data.shift_y = take.axis_down / take.crop_width
    data.clip_start = 0.05
    data.clip_end = 20000.0
    camera = bpy.data.objects.new(take.name, data)
    scene.collection.objects.link(camera)
    camera.rotation_mode = "QUATERNION"
    scene.camera = camera
    result.camera = camera

    rows = take.rows
    fovs = {float(r["fov_rad"]) for r in rows}
    zooms = len(fovs) > 1
    if not zooms and fovs:
        data.lens = lens_mm(next(iter(fovs)), axis, take)
    restore = _keyframes_linear()
    try:
        previous = None
        for row in rows:
            frame = frame_start + int(row["frame"])
            camera.location = (float(row["x_m"]), float(row["y_m"]), float(row["z_m"]))
            q = camera_rotation(float(row["heading_deg"]), float(row["pitch_deg"]), float(row["bank_deg"]))
            if previous is not None and previous.dot(q) < 0:
                q.negate()  # the short way: no spin between keys
            previous = q
            camera.rotation_quaternion = q
            camera.keyframe_insert("location", frame=frame)
            camera.keyframe_insert("rotation_quaternion", frame=frame)
            if zooms:
                data.lens = lens_mm(float(row["fov_rad"]), axis, take)
                data.keyframe_insert("lens", frame=frame)
    finally:
        restore()

    # The take's parts on the timeline.
    phase = None
    for row in take.rows:
        if row["phase"] != phase:
            phase = row["phase"]
            scene.timeline_markers.new(phase, frame=frame_start + int(row["frame"]))

    # The video behind the camera, picture N on frame frame_start + N.
    clip = None
    if os.path.exists(take.mp4_path):
        clip = bpy.data.movieclips.load(take.mp4_path)
        clip.frame_start = frame_start
        data.show_background_images = True
        background = data.background_images.new()
        background.source = "MOVIE_CLIP"
        background.clip = clip
        background.alpha = 1.0
        background.frame_method = "STRETCH"
        if clip.frame_duration != frames:
            result.warnings.append("The video has %d frames, the log %d." % (clip.frame_duration, frames))
    else:
        result.warnings.append("No video beside the log: " + take.mp4_path)

    # The aircraft's reference point and its axes.
    level = info.get("level_frame") or {}
    aircraft = bpy.data.objects.new("Polaris aircraft reference point", None)
    aircraft.empty_display_type = "ARROWS"
    aircraft.empty_display_size = 2.0
    right, up, forward = camera_axes(0.0, level.get("aircraft_pitch_deg") or 0.0, level.get("aircraft_bank_deg") or 0.0)
    aircraft.matrix_world = Matrix((right, forward, up)).transposed().to_4x4()
    scene.collection.objects.link(aircraft)

    # The ground, when its distance below the reference point is known.
    if ground is None and isinstance(info.get("ground_m"), (int, float)):
        ground = float(info["ground_m"])
    ground_z = -ground if ground is not None else None
    if ground_z is not None:
        plane = bpy.data.objects.new("Polaris ground", None)
        plane.empty_display_type = "CIRCLE"
        plane.empty_display_size = 10.0
        plane.rotation_euler = (math.pi / 2, 0, 0)
        plane.location = (0, 0, ground_z)
        scene.collection.objects.link(plane)
    else:
        result.warnings.append(
            "The ground's distance below the aircraft's reference point is not known ([motion] ground in polaris-cam.ini, or --ground): "
            "the test cube stands at the reference point's height."
        )

    # A test cube on the ground where the take starts looking, 0.5 m, orange.
    if add_cube and rows:
        first = rows[0]
        eye = Vector((float(first["x_m"]), float(first["y_m"]), float(first["z_m"])))
        _, _, look = camera_axes(float(first["heading_deg"]), float(first["pitch_deg"]), 0.0)
        floor = ground_z if ground_z is not None else 0.0
        if look.z < -0.02 and (floor - eye.z) / look.z < 200:
            spot = eye + look * ((floor - eye.z) / look.z)
        else:
            flat = Vector((look.x, look.y, 0.0))
            flat = flat.normalized() if flat.length > 1e-6 else Vector((0.0, 1.0, 0.0))
            spot = Vector((eye.x, eye.y, floor)) + flat * 10.0
        bpy.ops.mesh.primitive_cube_add(size=0.5, location=(spot.x, spot.y, floor + 0.25))
        cube = context.active_object
        cube.name = "Polaris test cube"
        material = bpy.data.materials.new("Polaris test cube")
        material.diffuse_color = (1.0, 0.35, 0.0, 1.0)
        cube.data.materials.append(material)
        result.notes.append("Test cube at (%.2f, %.2f, %.2f) m." % (spot.x, spot.y, floor))

    if composite and clip is not None:
        _composite(scene, clip)
        # The video's colours as they are (AgX or Filmic would change them).
        scene.view_settings.view_transform = "Standard"
        scene.view_settings.look = "None"
        result.notes.append("Compositor: the video behind the render (film transparent, view transform Standard).")

    result.notes.append(
        "%s: %d frames at %d fps from frame %d, %dx%d, fov read as %s (lens %.3f mm on a %.0f mm sensor)."
        % (take.name, frames, take.fps, frame_start, take.width, take.height, axis, data.lens, SENSOR_WIDTH_MM)
    )
    scene.frame_set(frame_start)
    return result


class IMPORT_SCENE_OT_polaris_cam_motion(bpy.types.Operator):
    """A camera from a Polaris Cam motion-control take, frame by frame, with its video behind it"""

    bl_idname = "import_scene.polaris_cam_motion"
    bl_label = "Import Polaris Cam motion take"
    bl_options = {"REGISTER", "UNDO"}

    filepath: StringProperty(subtype="FILE_PATH")
    filter_glob: StringProperty(default="take-*.json", options={"HIDDEN"})
    fov_axis: EnumProperty(
        name="MSFS fov is the",
        items=(
            ("auto", "As the take measured", "The angle the take's slates measured (vertical when not measured)"),
            ("vertical", "Vertical angle", ""),
            ("horizontal", "Horizontal angle", ""),
            ("diagonal", "Diagonal angle", ""),
        ),
        default="auto",
    )
    frame_start: IntProperty(name="First frame", default=1)
    ground: FloatProperty(name="Ground below reference (m)", default=-1.0, description="-1: as the take says")
    add_cube: BoolProperty(name="Test cube", default=True)
    composite: BoolProperty(name="Video behind the render (compositor)", default=True)

    def invoke(self, context, event):
        context.window_manager.fileselect_add(self)
        return {"RUNNING_MODAL"}

    def execute(self, context):
        try:
            result = import_take(
                context,
                self.filepath,
                self.fov_axis,
                self.frame_start,
                None if self.ground < 0 else self.ground,
                self.add_cube,
                self.composite,
            )
        except (OSError, ValueError, KeyError) as error:
            self.report({"ERROR"}, str(error))
            return {"CANCELLED"}
        for line in result.warnings:
            self.report({"WARNING"}, line)
        for line in result.notes:
            self.report({"INFO"}, line)
        return {"FINISHED"}


def _menu(self, context):
    self.layout.operator(IMPORT_SCENE_OT_polaris_cam_motion.bl_idname, text="Polaris Cam motion take (.json)")


def register():
    bpy.utils.register_class(IMPORT_SCENE_OT_polaris_cam_motion)
    bpy.types.TOPBAR_MT_file_import.append(_menu)


def unregister():
    bpy.types.TOPBAR_MT_file_import.remove(_menu)
    bpy.utils.unregister_class(IMPORT_SCENE_OT_polaris_cam_motion)


def _command_line(argv):
    import argparse

    parser = argparse.ArgumentParser(prog="polaris_cam_motion_import.py")
    parser.add_argument("take")
    parser.add_argument("--fov-axis", default="auto", choices=("auto",) + FOV_AXES)
    parser.add_argument("--frame-start", type=int, default=1)
    parser.add_argument("--ground", type=float, default=None)
    parser.add_argument("--no-cube", action="store_true")
    parser.add_argument("--no-composite", action="store_true")
    parser.add_argument("--save")
    a = parser.parse_args(argv)
    result = import_take(bpy.context, a.take, a.fov_axis, a.frame_start, a.ground, not a.no_cube, not a.no_composite)
    for line in result.warnings:
        print("WARNING:", line)
    for line in result.notes:
        print(line)
    if a.save:
        bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath(a.save))
        print("saved", a.save)


if __name__ == "__main__":
    arguments = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    if arguments:
        _command_line(arguments)
    else:
        try:
            unregister()
        except (RuntimeError, ValueError):
            pass
        register()
        bpy.ops.import_scene.polaris_cam_motion("INVOKE_DEFAULT")
