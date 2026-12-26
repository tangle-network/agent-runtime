"""Run the STEP measurement probes on independently specified geometric controls."""
import argparse
import json
import math
import tempfile
from pathlib import Path

import cadquery as cq

from step_geometry import (
    circle_section, estimate_axis_xy, helix_angle, normal_flank_angle,
    overlap_volume, read_step_solids, same_placed_solids,
)


def calibrate(directory):
    # Rotating a square gives four known arcs on circles between its inscribed
    # and circumscribed radii. Their angular width follows directly from cos(theta).
    half_side = 5.0
    height = 10.0
    twist_degrees = 20.0
    center = (15.0, -3.0)
    block = cq.Workplane("XY").rect(2 * half_side, 2 * half_side).twistExtrude(height, twist_degrees).val()
    block = block.translate((*center, 0))
    block_path = directory / "twisted-square.step"
    cq.exporters.export(block, str(block_path))
    solid, = read_step_solids(block_path)

    radius = 5.5
    delta = 0.01
    axis = estimate_axis_xy(solid)
    low = circle_section(solid, axis, radius, 2.0)
    high = circle_section(solid, axis, radius, 8.0)
    expected_helix = math.atan(radius * math.radians(twist_degrees) / height)
    measured_helix = helix_angle(low, high, radius, 6.0)
    expected_occupancy = 1 - 4 * math.acos(half_side / radius) / math.pi
    inner = circle_section(solid, axis, radius - delta, 5.0)
    outer = circle_section(solid, axis, radius + delta, 5.0)
    measured_flank = normal_flank_angle(inner, outer, radius, delta, expected_helix, internal=False)
    expected_flank = math.degrees(math.atan(half_side * math.cos(expected_helix) /
                                            math.sqrt(radius**2 - half_side**2)))

    # Two equal cubes overlap a quarter of their width. STEP reimport preserves
    # both solids even where their volumes intersect.
    cubes = [cq.Solid.makeBox(4, 4, 4, (x, 0, 0)) for x in (0, 3)]
    cube_path = directory / "placed-cubes.step"
    cq.exporters.export(cq.Compound.makeCompound(cubes), str(cube_path))
    recovered = read_step_solids(cube_path)
    tolerances = {"absolute_volume": 1e-5, "relative_volume": 1e-7, "center_distance": 1e-4}
    common = overlap_volume(*recovered)
    shifted = [recovered[0], recovered[1].translate((0.5, 0, 0))]
    checks = {
        "center": [math.dist(center, axis) < 0.01, list(axis)],
        "sections": [low["count"] == high["count"] == 4 and
                     all(abs(s["occupied"] - expected_occupancy) < 0.002 and s["regularity"] > 0.99
                         for s in (low, high)), [low, high]],
        "helix_degrees": [measured_helix is not None and
                          abs(measured_helix - math.degrees(expected_helix)) < 0.2, measured_helix],
        "flank_degrees": [measured_flank is not None and abs(measured_flank - expected_flank) < 0.3, measured_flank],
        "intersection_mm3": [abs(common - 16) < 1e-5, common],
        "matches_reordered": [same_placed_solids(reversed(cubes), recovered, **tolerances), len(recovered)],
        "rejects_shifted": [not same_placed_solids(cubes, shifted, **tolerances), 0.5],
    }
    return {"passed": all(passed for passed, _ in checks.values()),
            "checks": {name: {"passed": passed, "observed": observed} for name, (passed, observed) in checks.items()}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, help="New directory in which to retain STEP controls and report")
    args = parser.parse_args()
    if args.output is None:
        with tempfile.TemporaryDirectory() as temporary:
            report = calibrate(Path(temporary))
    else:
        args.output.mkdir(parents=True)
        report = calibrate(args.output)
        (args.output / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report, allow_nan=False))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
