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
#       [--no-cube] [--no-composite] [--no-cycles] [--cpu] [--no-shadow-catcher] [--save out.blend]
#
# The world: the aircraft's reference point at the take's first picture is the
# origin, Z is straight up, Y is the aircraft's heading along the ground and
# X its right, in metres. The ground is a plane ground metres below the origin
# when the take (or --ground) knows how far that is.
#
# Ready for CG (Blender 5.2 Cycles tested), unless asked not to:
# - The render is Cycles (--no-cycles: the engine as it was), on the GPU when there is
#   one (--cpu: the CPU): the GPU Cycles' preferences already use, else the first of
#   OptiX, CUDA, HIP, oneAPI and Metal with a device, which is then set there (Edit >
#   Preferences > System) and the preferences marked changed, for Blender to save it with
#   them (on quitting, when it auto-saves them). No GPU: the CPU, said so. Denoising on;
#   the samples are the scene's (Blender's: 4096, adaptive).
# - "Polaris ground" is a 500 m square plane on the ground, a Cycles shadow catcher
#   (--no-shadow-catcher: not rendered, only drawn): what Blender adds casts its shadows
#   on the take's video. It casts none itself, has a plain grey diffuse material (the
#   light CG bounces onto it is that grey's) and is drawn as a wire grid, 10 m cells,
#   so the video shows through it in the viewport. EEVEE has no shadow catcher: there
#   the material is a holdout (the video shows, no shadows).
# - The compositor puts the video behind the render either way Cycles hands over the
#   shadows: in the render's alpha (the Shadow Catcher pass off, Blender's default) or
#   as that pass (View Layer > Passes > Shadow Catcher on): the video is multiplied by
#   it, and by white while there is no such pass. Never both, so never twice as dark.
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
    "version": (0, 3, 0),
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
COMPOSITE = "Polaris Cam composite"  # the compositor's node group (Blender 5)
GROUND = "Polaris ground"
GROUND_MATERIAL = "Polaris ground shadow catcher"
GROUND_SIZE = 500.0  # m across, centred under the reference point
GROUND_CELL = 10.0  # m: its grid, drawn as wire in the viewport
CATCHER_GREY = 0.5  # the shadow catchers' diffuse colour: what tints the light CG bounces onto them
GPU_BACKENDS = ("OPTIX", "CUDA", "HIP", "ONEAPI", "METAL")  # Cycles' GPU backends, the one tried first first
FEW_SAMPLES = 64  # fewer Cycles samples than this: a preview setting, warned of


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


def _multiply_node(tree):
    """A compositor node multiplying two colours: (node, a, b, result), b white unless linked."""
    try:
        node = tree.nodes.new("ShaderNodeMix")  # Blender 5's compositor shares the Mix node
        node.data_type = "RGBA"
        sockets = {s.identifier: s for s in node.inputs}
        factor, a, b = sockets["Factor_Float"], sockets["A_Color"], sockets["B_Color"]
        result = next(s for s in node.outputs if s.identifier == "Result_Color")
    except (RuntimeError, KeyError, StopIteration):  # Blender 4
        node = tree.nodes.new("CompositorNodeMixRGB")
        factor, a, b = node.inputs[0], node.inputs[1], node.inputs[2]
        result = node.outputs[0]
    node.blend_type = "MULTIPLY"
    factor.default_value = 1.0
    b.default_value = (1.0, 1.0, 1.0, 1.0)
    return node, a, b, result


def drop_old_composites(groups, kept, previous=None):
    """The compositor node groups (in groups, bpy.data.node_groups) left unused once kept took
    previous's place as the scene's: previous and what earlier imports made (COMPOSITE,
    COMPOSITE.001, ...), each removed when nothing uses it (a fake user is a use), so imports
    one after another do not pile them up. kept then gets the name COMPOSITE when it is free."""

    def earlier(group):
        name = group.name
        return name == COMPOSITE or (name.startswith(COMPOSITE + ".") and name[len(COMPOSITE) + 1 :].isdigit())

    unused = [g for g in groups if g != kept and g.users == 0 and getattr(g, "bl_idname", "") == "CompositorNodeTree"
              and ((previous is not None and g == previous) or earlier(g))]
    for group in unused:
        groups.remove(group)
    if kept.name != COMPOSITE and groups.get(COMPOSITE) is None:
        kept.name = COMPOSITE


def _composite(scene, clip):
    """The take's video behind what Blender renders (the film transparent), shadows caught on it
    either way Cycles hands them over: in the render's alpha (the view layer's Shadow Catcher
    pass off: Blender's default), or as that pass, which the video is multiplied by. The pass's
    socket exists only while the pass is on: it is turned on to link it, then put back as it was.
    While the pass is off its link is unavailable and the multiply's other colour, white, is
    used: the video as it is, darkened once (by the alpha), never twice. Returns (tree, linked)."""
    scene.render.film_transparent = True
    if hasattr(scene, "compositing_node_group"):  # Blender 5: compositing is a node group
        previous = scene.compositing_node_group
        tree = bpy.data.node_groups.new(COMPOSITE, "CompositorNodeTree")
        tree.interface.new_socket("Image", in_out="OUTPUT", socket_type="NodeSocketColor")
        scene.compositing_node_group = tree
        drop_old_composites(bpy.data.node_groups, tree, previous)  # as Blender 4's below clears its nodes
        output = tree.nodes.new("NodeGroupOutput")
    else:  # Blender 4
        scene.use_nodes = True
        tree = scene.node_tree
        tree.nodes.clear()
        output = tree.nodes.new("CompositorNodeComposite")
    layers = tree.nodes.new("CompositorNodeRLayers")
    movie = tree.nodes.new("CompositorNodeMovieClip")
    movie.clip = clip
    shadows, video_in, shadows_in, shadowed = _multiply_node(tree)
    shadows.label = "Shadow Catcher pass (white without it)"
    over = tree.nodes.new("CompositorNodeAlphaOver")
    images = [s for s in over.inputs if s.type == "RGBA"]
    tree.links.new(movie.outputs["Image"], video_in)
    tree.links.new(shadowed, images[0])  # behind
    tree.links.new(layers.outputs["Image"], images[1])  # in front
    tree.links.new(over.outputs[0], output.inputs[0])
    linked = False
    view_layer = scene.view_layers[layers.layer] if layers.layer in scene.view_layers else bpy.context.view_layer
    settings = getattr(view_layer, "cycles", None)
    if settings is not None and hasattr(settings, "use_pass_shadow_catcher"):
        before = settings.use_pass_shadow_catcher
        settings.use_pass_shadow_catcher = True
        try:
            socket = layers.outputs.get("Shadow Catcher")
            if socket is not None:
                tree.links.new(socket, shadows_in)
                linked = True
        finally:
            settings.use_pass_shadow_catcher = before
    layers.location, movie.location, shadows.location, over.location, output.location = (-500, 250), (-500, -150), (-250, -100), (0, 0), (250, 0)
    return tree, linked


def ground_grid(size=GROUND_SIZE, cell=GROUND_CELL):
    """A square size across, centred on the origin at z 0, in cells about cell across:
    (vertices, quads) for Mesh.from_pydata, the quads facing up."""
    n = max(1, int(round(size / cell)))
    step = size / n
    vertices = [(-size / 2 + i * step, -size / 2 + j * step, 0.0) for j in range(n + 1) for i in range(n + 1)]
    quads = [(j * (n + 1) + i, j * (n + 1) + i + 1, (j + 1) * (n + 1) + i + 1, (j + 1) * (n + 1) + i) for j in range(n) for i in range(n)]
    return vertices, quads


def _node_tree(material):
    """The material's node tree (Blender 5 materials always have one; use_nodes is going)."""
    if material.node_tree is None:
        material.use_nodes = True
    return material.node_tree


def shadow_catcher_material(name, grey=CATCHER_GREY):
    """A shadow catcher's material: in Cycles a plain grey diffuse (no gloss: nothing of the CG
    is mirrored onto the video; the grey only tints the light CG bounces onto the catcher), in
    EEVEE, which has no shadow catcher, a holdout (the video shows there, no shadows)."""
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


def _ground(scene, z, catcher=True):
    """GROUND: a plane GROUND_SIZE across at height z, a Cycles shadow catcher that casts no
    shadow (catcher False: not rendered at all), drawn as a wire grid. In place of one an
    earlier import made (the holdout script finds the ground by this name)."""
    old = bpy.data.objects.get(GROUND)
    if old is not None:
        mesh = old.data if old.type == "MESH" else None
        bpy.data.objects.remove(old, do_unlink=True)
        if mesh is not None and mesh.users == 0:
            bpy.data.meshes.remove(mesh)
    vertices, quads = ground_grid()
    mesh = bpy.data.meshes.new(GROUND)
    mesh.from_pydata(vertices, [], quads)
    mesh.materials.append(shadow_catcher_material(GROUND_MATERIAL))
    plane = bpy.data.objects.new(GROUND, mesh)
    plane["polaris_ground"] = True
    plane.location = (0.0, 0.0, z)
    plane.display_type = "WIRE"
    plane.is_shadow_catcher = catcher
    plane.visible_shadow = False  # it could only shadow what is under the ground
    plane.hide_render = not catcher
    scene.collection.objects.link(plane)
    return plane


def cycles_gpu(preferences):
    """The GPU Cycles renders on: (backend, device names, changed). The backend and devices
    Cycles' preferences already use (changed False); else the first of GPU_BACKENDS with a
    device, set there and its devices turned on (changed True: the preferences were changed);
    (None, [], False) when there is no GPU (or no Cycles)."""
    addon = preferences.addons.get("cycles")
    if addon is None:
        return None, [], False
    cycles = addon.preferences
    current = cycles.compute_device_type
    if current not in ("", "NONE"):
        used = [d.name for d in cycles.get_devices_for_type(current) if d.type == current and d.use]
        if used:
            return current, used, False
    for backend in GPU_BACKENDS:
        try:
            if not any(d.type == backend for d in cycles.get_devices_for_type(backend)):
                continue
            cycles.compute_device_type = backend
        except (TypeError, ValueError, RuntimeError):  # not a backend this Blender has
            continue
        devices = [d for d in cycles.get_devices_for_type(backend) if d.type == backend]
        for d in devices:
            d.use = True
        return backend, [d.name for d in devices], True
    return None, [], False


def use_cycles(context, gpu=True):
    """The scene rendered with Cycles, on the GPU when there is one (cycles_gpu()), denoised,
    its data kept between frames (the stand-in's BVH is built once). Returns (notes, warnings).
    When cycles_gpu() set the GPU in the preferences, they are marked changed: Blender (5.2.1)
    does not mark them itself when a script sets the device, so quitting would not save them
    and the next session's Cycles would be back on the CPU, unsaid."""
    scene = context.scene
    notes, warnings = [], []
    try:
        scene.render.engine = "CYCLES"
    except TypeError:
        return notes, ["Cycles is not enabled in this Blender (Preferences > Add-ons): the render engine is left %s, no shadow is caught." % scene.render.engine]
    cycles = scene.cycles
    backend, names, changed = cycles_gpu(context.preferences) if gpu else (None, [], False)
    if changed:
        context.preferences.is_dirty = True
    if backend is not None:
        cycles.device = "GPU"
        notes.append("Cycles on the GPU: %s (%s)%s." % (backend, ", ".join(names), (
            "; set in Preferences > System > Cycles Render Devices, which had none, and the preferences marked changed"
            " (Blender saves them on quitting when it auto-saves them, else Save Preferences there)" if changed else "")))
    else:
        cycles.device = "CPU"
        if gpu:
            warnings.append("No GPU Cycles can use (%s): Cycles renders on the CPU, much slower." % ", ".join(GPU_BACKENDS))
        else:
            notes.append("Cycles on the CPU (as asked).")
    cycles.use_denoising = True
    if hasattr(cycles, "denoising_use_gpu"):
        cycles.denoising_use_gpu = backend is not None
    scene.render.use_persistent_data = True
    notes.append("Cycles: %d samples%s, denoised (%s), persistent data on." % (
        cycles.samples, " adaptive (noise threshold %g)" % cycles.adaptive_threshold if cycles.use_adaptive_sampling else "", cycles.denoiser))
    if cycles.samples < FEW_SAMPLES:
        warnings.append("Cycles renders only %d samples (Render Properties > Sampling): caught shadows will be noisy." % cycles.samples)
    return notes, warnings


def import_take(context, json_path, fov_axis="auto", frame_start=1, ground=None, add_cube=True, composite=True,
                cycles=True, gpu=True, shadow_catcher=True):
    """cycles: render with Cycles (use_cycles()); gpu: on the GPU when there is one;
    shadow_catcher: the ground a Cycles shadow catcher (else only drawn, not rendered)."""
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
        _ground(scene, ground_z, shadow_catcher)
        if shadow_catcher:
            result.notes.append("Ground: a shadow catcher %.0f m across, %.3f m below the reference point." % (GROUND_SIZE, ground))
        else:
            result.notes.append("Ground: drawn only, not rendered (no shadow catcher), %.3f m below the reference point." % ground)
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

    if cycles:  # before the compositor: the Render Layers node has Cycles' passes only with Cycles
        notes, warnings = use_cycles(context, gpu)
        result.notes += notes
        result.warnings += warnings
    if composite and clip is not None:
        _, linked = _composite(scene, clip)
        # The video's colours as they are (AgX or Filmic would change them).
        scene.view_settings.view_transform = "Standard"
        scene.view_settings.look = "None"
        result.notes.append("Compositor: the video behind the render (film transparent, view transform Standard)"
                            + (", multiplied by the Shadow Catcher pass while that pass is on (View Layer > Passes)." if linked else "."))
    if ground_z is not None and shadow_catcher:
        scene.render.film_transparent = True  # a shadow catcher's shadows are in the alpha
        if scene.render.engine != "CYCLES":
            result.warnings.append("The render engine is %s: only Cycles catches shadows (in EEVEE the ground is a holdout)." % scene.render.engine)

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
    cycles: BoolProperty(name="Render with Cycles", default=True, description="Cycles, denoised (else the render engine is left as it is)")
    gpu: BoolProperty(name="Cycles on the GPU", default=True,
                      description="The GPU Cycles' preferences use, else the first of OptiX, CUDA, HIP, oneAPI, Metal found (set in the preferences)")
    shadow_catcher: BoolProperty(name="Ground catches shadows", default=True,
                                 description="The ground a Cycles shadow catcher: CG's shadows on the video (else the ground is only drawn)")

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
                self.cycles,
                self.gpu,
                self.shadow_catcher,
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


def add_scene_arguments(parser):
    """The options for how the scene is made ready to render (polaris_cam_a350_holdout.py has the same, for --take)."""
    parser.add_argument("--no-cycles", action="store_true", help="leave the render engine as it is (else Cycles, denoised)")
    parser.add_argument("--cpu", action="store_true", help="Cycles on the CPU (else the GPU when there is one)")
    parser.add_argument("--no-shadow-catcher", action="store_true", help="the ground only drawn, not a shadow catcher")


def parse_arguments(argv):
    import argparse

    parser = argparse.ArgumentParser(prog="polaris_cam_motion_import.py")
    parser.add_argument("take")
    parser.add_argument("--fov-axis", default="auto", choices=("auto",) + FOV_AXES)
    parser.add_argument("--frame-start", type=int, default=1)
    parser.add_argument("--ground", type=float, default=None)
    parser.add_argument("--no-cube", action="store_true")
    parser.add_argument("--no-composite", action="store_true")
    add_scene_arguments(parser)
    parser.add_argument("--save")
    return parser.parse_args(argv)


def _command_line(argv):
    a = parse_arguments(argv)
    result = import_take(bpy.context, a.take, a.fov_axis, a.frame_start, a.ground, not a.no_cube, not a.no_composite,
                         not a.no_cycles, not a.cpu, not a.no_shadow_catcher)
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
