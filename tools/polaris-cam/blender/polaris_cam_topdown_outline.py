# Polaris Cam: the aircraft seen from above, for the window's top-down framing map (取景俯視圖, 0.3.15).
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.
#
# Reads the iniBuilds A350-1000's exterior where the Community package has it (read-only, through
# polaris_cam_a350_holdout.py's own reading and Blender's importer, as the holdout does) and writes
# its outline seen from above into a JSON file on this computer, by default
# %LOCALAPPDATA%\Polaris Cam\aircraft_outline.json, which Polaris Cam's 取景俯視圖 draws.
#
# The file is drawn from the model: it is for this computer only. Never put it (or the model, or
# anything read from it) in a repository; this script refuses to write into a folder that is in a
# git work tree. The scene is not saved: nothing of the model is left in a .blend either. Without the
# file Polaris Cam draws a plain schematic of its own (a fuselage, two wings, a tailplane).
#
#   blender --background --factory-startup --python polaris_cam_topdown_outline.py --
#       [--aircraft <...\SimObjects\Airplanes\A350>] [--preset A350-1000_Default_Cabin] [--lod 0]
#       [--out <file.json>] [--cell 0.1] [--tolerance 0.08]
#
# The outline: every triangle of the aircraft as it stands parked (the gear on flight_model.cfg's
# static_cg_height, doors closed, as the holdout stands it without a take), projected straight down
# onto (right, forward), filled into a grid of `cell` metres, its gaps closed, its holes filled, and
# each piece's edge traced and simplified to within `tolerance` metres (outline_from_triangles()).
# The axes are the reference point's, as Polaris Cam's: +x right, +y forward, metres. The file also
# says where the nose's tip is (nose_forward_m: how far ahead of the reference point) and how far the
# ground is below the reference point (ground_m, flight_model.cfg's static_cg_height), which
# polaris_cam_cast_export.py reads to put a stage measured from the nose's tip under the aircraft.

import datetime
import json
import math
import os
import sys
import tempfile

try:
    import numpy as np
except ImportError:  # Blender always has it; the pure tests want it too
    np = None

try:
    import bpy
except ImportError:  # the parts that do not need Blender run (and are tested) without it
    bpy = None

FORMAT = "polaris-cam-aircraft-outline"
FORMAT_VERSION = 1
DEFAULT_CELL = 0.1  # m: the grid the triangles are filled into
DEFAULT_TOLERANCE = 0.08  # m: how far the simplified outline may be from the traced one
CLOSE_CELLS = 2  # cells: gaps this narrow between parts are closed (the morphological closing's radius)
MINIMUM_AREA = 0.25  # m²: smaller pieces (an antenna on its own) are left out
FEET = 0.3048


class OutlineError(Exception):
    pass


# --- where it goes ------------------------------------------------------------------------------


def default_folder():
    """%LOCALAPPDATA%\\Polaris Cam, where Polaris Cam looks for its framing files."""
    base = os.environ.get("LOCALAPPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Local")
    return os.path.join(base, "Polaris Cam")


def default_out_path():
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
    """The document as UTF-8 JSON (names as they are, not \\u escapes), written whole or not at all,
    never into a git work tree: what is drawn from a model stays on this computer."""
    repo = inside_git_repo(path)
    if repo is not None:
        raise OutlineError("not written: %s is in a git work tree (%s); the file is drawn from a local model "
                           "and must never be put in a repository" % (path, repo))
    folder = os.path.dirname(os.path.abspath(path))
    os.makedirs(folder, exist_ok=True)
    handle, temporary = tempfile.mkstemp(prefix=".outline-", suffix=".tmp", dir=folder)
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


# --- the outline, from triangles (no Blender) ------------------------------------------------------


def _need_numpy():
    if np is None:
        raise OutlineError("numpy is needed (Blender has it)")


def rasterize(triangles, cell, origin, shape):
    """Cells (rows: forward, columns: right) any of the triangles covers: each triangle sampled
    finely enough (points under half a cell apart along its edges) that none is missed.
    triangles: n x 3 x 2 (right, forward); origin: the grid's (right, forward) corner."""
    _need_numpy()
    grid = np.zeros(shape, dtype=bool)
    tri = np.asarray(triangles, dtype=float).reshape(-1, 3, 2)
    if not len(tri):
        return grid
    edges = np.stack([tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 1], tri[:, 0] - tri[:, 2]], axis=1)
    longest = np.sqrt((edges ** 2).sum(axis=2)).max(axis=1)
    steps = np.clip(np.ceil(longest / (cell * 0.5)), 1, 400).astype(int)

    def mark(points):
        cols = np.floor((points[:, 0] - origin[0]) / cell).astype(int)
        rows = np.floor((points[:, 1] - origin[1]) / cell).astype(int)
        keep = (rows >= 0) & (rows < shape[0]) & (cols >= 0) & (cols < shape[1])
        grid[rows[keep], cols[keep]] = True

    for k in np.unique(steps):
        group = tri[steps == k]
        i, j = np.meshgrid(np.arange(k + 1), np.arange(k + 1), indexing="ij")
        inside = (i + j) <= k
        a = (i[inside] / k)[:, None]
        b = (j[inside] / k)[:, None]
        weights = np.hstack([1 - a - b, a, b])  # barycentric, every (i/k, j/k) of the triangle
        # A millionth of the way to its middle: a point on a cell's edge (a side along the grid) then
        # falls in the cell the triangle covers, never, by rounding, in the one beyond it.
        weights = weights * (1 - 1e-6) + 1e-6 / 3
        # A few thousand points at a time, however many triangles share this k.
        chunk = max(1, 2_000_000 // len(weights))
        for start in range(0, len(group), chunk):
            part = group[start : start + chunk]
            points = np.einsum("pw,twc->tpc", weights, part).reshape(-1, 2)
            mark(points)
    return grid


def _shift(grid, dr, dc):
    out = np.zeros_like(grid)
    rows, cols = grid.shape
    out[max(dr, 0) : rows + min(dr, 0), max(dc, 0) : cols + min(dc, 0)] = grid[max(-dr, 0) : rows + min(-dr, 0), max(-dc, 0) : cols + min(-dc, 0)]
    return out


def dilate(grid, radius):
    """Grown by a square of radius cells (separable: rows, then columns)."""
    out = grid.copy()
    for d in range(1, radius + 1):
        out |= _shift(grid, d, 0) | _shift(grid, -d, 0)
    grown = out.copy()
    for d in range(1, radius + 1):
        grown |= _shift(out, 0, d) | _shift(out, 0, -d)
    return grown


def erode(grid, radius):
    return ~dilate(~grid, radius)


def fill_holes(grid):
    """Every empty cell not reached from the grid's edge (4-connected) made full."""
    outside = np.zeros_like(grid)
    empty = ~grid
    outside[0, :] = empty[0, :]
    outside[-1, :] = empty[-1, :]
    outside[:, 0] |= empty[:, 0]
    outside[:, -1] |= empty[:, -1]
    while True:
        grown = outside | _shift(outside, 1, 0) | _shift(outside, -1, 0) | _shift(outside, 0, 1) | _shift(outside, 0, -1)
        grown &= empty
        if (grown == outside).all():
            return ~outside
        outside = grown


# The four ways along a cell's edge, solid on the left (counterclockwise around it, y up), and which
# way is a left turn from each: right (+x), up (+y), left (-x), down (-y).
_DIRECTIONS = ((1, 0), (0, 1), (-1, 0), (0, -1))


def boundary_loops(grid):
    """The edges between full and empty cells, joined into closed loops of lattice points (column,
    row), each with the full cells on its left: an outer edge goes round counterclockwise, a hole's
    clockwise. Where two full cells meet only at a corner the loop turns left there, so that each
    loop is simple (the two are two pieces, or a hole's edge goes round the corner)."""
    _need_numpy()
    padded = np.zeros((grid.shape[0] + 2, grid.shape[1] + 2), dtype=bool)
    padded[1:-1, 1:-1] = grid
    full = padded[1:-1, 1:-1]
    starts = {}

    def add(mask, start, direction):
        rows, cols = np.nonzero(mask)
        for r, c in zip(rows.tolist(), cols.tolist()):
            point = (c + start[0], r + start[1])
            starts.setdefault(point, []).append(direction)

    add(full & ~padded[:-2, 1:-1], (0, 0), 0)  # below empty: along the bottom, +x
    add(full & ~padded[1:-1, 2:], (1, 0), 1)  # right empty: up the right side, +y
    add(full & ~padded[2:, 1:-1], (1, 1), 2)  # above empty: along the top, -x
    add(full & ~padded[1:-1, :-2], (0, 1), 3)  # left empty: down the left side, -y
    loops = []
    while starts:
        # Started where only one edge leaves, so that the first step is the one the turns would take.
        first = next((p for p, out in starts.items() if len(out) == 1), None) or next(iter(starts))
        point, direction = first, starts[first][0]
        loop = []
        while True:
            outgoing = starts.get(point)
            if not outgoing:
                break
            if len(outgoing) > 1:
                # Left, straight, right, back: the first there is.
                for turn in (1, 0, 3, 2):
                    want = (direction + turn) % 4
                    if want in outgoing:
                        direction = want
                        break
            else:
                direction = outgoing[0]
            outgoing.remove(direction)
            if not outgoing:
                del starts[point]
            loop.append(point)
            step = _DIRECTIONS[direction]
            point = (point[0] + step[0], point[1] + step[1])
            if point == first and first not in starts:
                break
        if len(loop) >= 4:
            loops.append(loop)
    return loops


def polygon_area(points):
    """Signed area (counterclockwise +)."""
    area = 0.0
    for i in range(len(points)):
        x0, y0 = points[i]
        x1, y1 = points[(i + 1) % len(points)]
        area += x0 * y1 - x1 * y0
    return area / 2


def _simplify_chain(points, tolerance):
    """Douglas-Peucker on an open chain, its ends kept (iteratively: no recursion limit)."""
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        first, last = stack.pop()
        x0, y0 = points[first]
        x1, y1 = points[last]
        dx, dy = x1 - x0, y1 - y0
        length = math.hypot(dx, dy)
        worst, at = -1.0, None
        for i in range(first + 1, last):
            px, py = points[i]
            d = abs(dy * (px - x0) - dx * (py - y0)) / length if length > 0 else math.hypot(px - x0, py - y0)
            if d > worst:
                worst, at = d, i
        if at is not None and worst > tolerance:
            keep[at] = True
            stack.append((first, at))
            stack.append((at, last))
    return [p for p, k in zip(points, keep) if k]


def simplify_loop(points, tolerance):
    """A closed loop simplified to within tolerance: cut at its first point and the point farthest
    from it, each half simplified, the halves joined."""
    if len(points) < 4:
        return list(points)
    x0, y0 = points[0]
    far = max(range(len(points)), key=lambda i: (points[i][0] - x0) ** 2 + (points[i][1] - y0) ** 2)
    one = _simplify_chain(points[: far + 1], tolerance)
    two = _simplify_chain(points[far:] + points[:1], tolerance)
    return one[:-1] + two[:-1]


def outline_from_triangles(triangles, cell=DEFAULT_CELL, tolerance=DEFAULT_TOLERANCE, close_cells=CLOSE_CELLS, minimum_area=MINIMUM_AREA):
    """The outline seen from above of n x 3 x 2 triangles (right, forward; metres): a list of
    polygons, each a list of (right, forward) counterclockwise, the largest first. Holes are filled:
    only the outside of each piece is kept."""
    _need_numpy()
    if not (cell > 0) or not (tolerance >= 0):
        raise OutlineError("cell must be > 0 and tolerance >= 0")
    tri = np.asarray(triangles, dtype=float).reshape(-1, 3, 2)
    tri = tri[np.isfinite(tri).all(axis=(1, 2))]
    if not len(tri):
        raise OutlineError("no triangles to outline")
    pad = (close_cells + 2) * cell
    low = tri.reshape(-1, 2).min(axis=0) - pad
    high = tri.reshape(-1, 2).max(axis=0) + pad
    shape = (int(math.ceil((high[1] - low[1]) / cell)), int(math.ceil((high[0] - low[0]) / cell)))
    if shape[0] * shape[1] > 40_000_000:
        raise OutlineError("the grid would be %d x %d cells: use a larger cell" % shape)
    grid = rasterize(tri, cell, low, shape)
    if close_cells > 0:
        grid = erode(dilate(grid, close_cells), close_cells)
    grid = fill_holes(grid)
    polygons = []
    for loop in boundary_loops(grid):
        # The middle of each cell edge, not its corners: a slope traced in steps of a cell is then
        # within half a cell of its own line, which the simplification takes as one straight edge.
        n = len(loop)
        metres = [(round(float(low[0] + (loop[i][0] + loop[(i + 1) % n][0]) / 2 * cell), 4),
                   round(float(low[1] + (loop[i][1] + loop[(i + 1) % n][1]) / 2 * cell), 4)) for i in range(n)]
        if polygon_area(metres) < minimum_area:  # a piece too small, or a hole's edge (clockwise)
            continue
        simple = simplify_loop(metres, tolerance)
        if len(simple) >= 3:
            polygons.append(simple)
    polygons.sort(key=polygon_area, reverse=True)
    return polygons


def outline_document(polygons, name, nose=None, ground_m=None, ground_from=None, up_range=None, source=None, cell=DEFAULT_CELL,
                     tolerance=DEFAULT_TOLERANCE, warnings=()):
    """The file Polaris Cam reads (format_version 1). nose: (right, forward, up) of the foremost point."""
    if not polygons:
        raise OutlineError("no outline")
    xs = [p[0] for poly in polygons for p in poly]
    ys = [p[1] for poly in polygons for p in poly]
    document = {
        "format": FORMAT,
        "format_version": FORMAT_VERSION,
        "name": name,
        "units": "m",
        "axes": "x right, y forward, from the aircraft's reference point, seen from above",
        "note": "drawn from a model on this computer: for this computer only, never put it in a repository",
        "polygons": [[[round(x, 3), round(y, 3)] for x, y in poly] for poly in polygons],
        "bounds": {"right": [round(min(xs), 3), round(max(xs), 3)], "forward": [round(min(ys), 3), round(max(ys), 3)]},
        "cell_m": cell,
        "tolerance_m": tolerance,
        "made_by": "polaris_cam_topdown_outline.py",
        "made_at": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
    }
    if nose is not None:
        document["nose_forward_m"] = round(float(nose[1]), 3)
        document["nose_tip"] = [round(float(v), 3) for v in nose]
    if up_range is not None:
        document["bounds"]["up"] = [round(float(up_range[0]), 3), round(float(up_range[1]), 3)]
    if ground_m is not None:
        document["ground_m"] = round(float(ground_m), 3)
        document["ground_from"] = ground_from or ""
    if source:
        document["source"] = source
    if warnings:
        document["warnings"] = list(warnings)
    return document


# --- in Blender -------------------------------------------------------------------------------------


def _holdout_module():
    import importlib.util

    sys.dont_write_bytecode = True
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "polaris_cam_a350_holdout.py")
    spec = importlib.util.spec_from_file_location("polaris_cam_a350_holdout", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def mesh_triangles(objects, depsgraph):
    """Every triangle of the objects, evaluated, in the world's (x, y, z): n x 3 x 3."""
    out = []
    for obj in objects:
        if obj.type != "MESH":
            continue
        evaluated = obj.evaluated_get(depsgraph)
        mesh = evaluated.to_mesh()
        try:
            mesh.calc_loop_triangles()
            count = len(mesh.loop_triangles)
            if not count:
                continue
            co = np.empty(len(mesh.vertices) * 3)
            mesh.vertices.foreach_get("co", co)
            co = co.reshape(-1, 3)
            corners = np.empty(count * 3, dtype=np.int64)
            mesh.loop_triangles.foreach_get("vertices", corners)
            m = np.array(evaluated.matrix_world)
            world = co @ m[:3, :3].T + m[:3, 3]
            out.append(world[corners.reshape(-1, 3)])
        finally:
            evaluated.to_mesh_clear()
    return np.concatenate(out) if out else np.zeros((0, 3, 3))


def build_outline(context, aircraft_dir, preset, lod=0, cell=DEFAULT_CELL, tolerance=DEFAULT_TOLERANCE):
    """The aircraft built as the holdout builds it (no take: the gear on static_cg_height), read as
    triangles, outlined; the stand-in taken away again. Returns the document."""
    _need_numpy()
    holdout = _holdout_module()
    if bpy.data.objects.get(holdout.REFERENCE_POINT) is not None:
        raise OutlineError("this scene has a take's '%s': run on an empty scene (--factory-startup), not a take's" % holdout.REFERENCE_POINT)
    built = holdout.build_holdout(context, aircraft_dir, preset, lod, mode="ghost", check=False)
    try:
        triangles = mesh_triangles(built.objects, context.evaluated_depsgraph_get())
        if not len(triangles):
            raise OutlineError("the aircraft has no triangles (%s, %s)" % (aircraft_dir, preset))
        flat = triangles.reshape(-1, 3)
        nose = flat[int(np.argmax(flat[:, 1]))]
        polygons = outline_from_triangles(triangles[:, :, :2], cell, tolerance)
        static = holdout.static_cg_height(aircraft_dir, preset)
        ground_m = static * FEET if static is not None else None
        name = preset
        document = outline_document(polygons, name, nose=(nose[0], nose[1], nose[2]), ground_m=ground_m,
                                    ground_from="flight_model.cfg static_cg_height" if ground_m is not None else None,
                                    up_range=(flat[:, 2].min(), flat[:, 2].max()), source=os.path.abspath(aircraft_dir), cell=cell,
                                    tolerance=tolerance, warnings=built.warnings)
        document["triangles"] = int(len(triangles))
        return document
    finally:
        holdout.remove_holdout(bpy.data.collections.get(holdout.COLLECTION))


def make_parser():
    import argparse

    parser = argparse.ArgumentParser(prog="polaris_cam_topdown_outline.py")
    parser.add_argument("--aircraft", default=r"D:\2024\Community\inibuilds-aircraft-a350\SimObjects\Airplanes\A350")
    parser.add_argument("--preset", default="A350-1000_Default_Cabin")
    parser.add_argument("--lod", type=int, default=0)
    parser.add_argument("--out", default=None, help="the JSON written (default %%LOCALAPPDATA%%\\Polaris Cam\\aircraft_outline.json)")
    parser.add_argument("--cell", type=float, default=DEFAULT_CELL, help="metres: the grid the outline is traced on")
    parser.add_argument("--tolerance", type=float, default=DEFAULT_TOLERANCE, help="metres: how far the simplified outline may stray")
    return parser


def summary(document, path):
    b = document["bounds"]
    points = sum(len(p) for p in document["polygons"])
    lines = ["written %s" % path,
             "  %d polygon(s), %d points, right %.2f .. %.2f m, forward %.2f .. %.2f m" % (
                 len(document["polygons"]), points, b["right"][0], b["right"][1], b["forward"][0], b["forward"][1])]
    if "nose_forward_m" in document:
        lines.append("  nose tip %.2f m ahead of the reference point" % document["nose_forward_m"])
    if "ground_m" in document:
        lines.append("  ground %.3f m below the reference point (%s)" % (document["ground_m"], document.get("ground_from", "")))
    for warning in document.get("warnings", []):
        lines.append("WARNING: " + warning)
    return lines


def _command_line(argv):
    a = make_parser().parse_args(argv)
    out = a.out or default_out_path()
    document = build_outline(bpy.context, a.aircraft, a.preset, a.lod, a.cell, a.tolerance)
    path = write_json_atomic(out, document)
    for line in summary(document, path):
        print(line)
    return document


if __name__ == "__main__" and bpy is not None:
    arguments = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    _command_line(arguments)
