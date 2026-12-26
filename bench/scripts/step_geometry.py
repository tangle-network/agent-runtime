"""Measurements on assembled STEP geometry in millimetres, using CadQuery and Open CASCADE."""

import cmath
import math
from pathlib import Path
from typing import TypedDict

import cadquery as cq
from OCP.BRepAdaptor import BRepAdaptor_Surface


class StepArtifactError(ValueError):
    """The requested file is missing, unreadable, empty, or contains invalid solids."""


def read_step_solids(path: Path) -> list[cq.Solid]:
    if not path.is_file():
        raise StepArtifactError(f"Missing {path.name}")
    try:
        solids = cq.importers.importStep(str(path)).solids().vals()
    except (RuntimeError, ValueError) as error:
        raise StepArtifactError(f"Unreadable STEP {path.name}: {error}") from error
    if not solids or any(not solid.isValid() or not solid.Volume() > 0 for solid in solids):
        raise StepArtifactError(f"Invalid or empty solid in {path.name}")
    return solids


def overlap_volume(first: cq.Solid, second: cq.Solid) -> float:
    """Return common solid volume. Face, edge, and point contact have zero volume."""
    a, b = first.BoundingBox(), second.BoundingBox()
    for axis in "xyz":
        lower = max(getattr(a, axis + "min"), getattr(b, axis + "min"))
        upper = min(getattr(a, axis + "max"), getattr(b, axis + "max"))
        if upper <= lower:
            return 0.0
    return sum(solid.Volume() for solid in first.intersect(second).Solids())


def same_placed_solids(parts, assembly, *, absolute_volume, relative_volume, center_distance):
    """One-to-one solid agreement within caller-supplied tolerances, independent of ordering."""
    if min(absolute_volume, relative_volume, center_distance) < 0:
        raise ValueError("Tolerances must be nonnegative")
    parts = list(parts)
    assembly = list(assembly)
    if len(parts) != len(assembly):
        return False
    candidates = []
    for part in parts:
        accepted = []
        volume = part.Volume()
        center = part.Center()
        for index, other in enumerate(assembly):
            other_volume = other.Volume()
            tolerance = max(absolute_volume, max(volume, other_volume) * relative_volume)
            if abs(volume - other_volume) > tolerance or (center - other.Center()).Length > center_distance:
                continue
            if max(volume, other_volume) - overlap_volume(part, other) <= tolerance:
                accepted.append(index)
        if not accepted:
            return False
        candidates.append(accepted)

    # Two almost identical solids may both match a third. Give the earlier match
    # a different partner if it would otherwise prevent a complete assignment.
    owners = {}
    def assign(part_index, visited):
        for index in candidates[part_index]:
            if index in visited:
                continue
            visited.add(index)
            if index not in owners or assign(owners[index], visited):
                owners[index] = part_index
                return True
        return False

    return all(assign(i, set()) for i in range(len(parts)))


def estimate_axis_xy(solid: cq.Solid) -> tuple[float, float]:
    """Use the vertical cylinder nearest the mass centre, or the mass centre if none exists."""
    center = solid.Center()
    candidates = []
    for face in solid.Faces():
        if face.geomType() == "CYLINDER":
            axis = BRepAdaptor_Surface(face.wrapped).Cylinder().Axis()
            if abs(axis.Direction().Z()) > 0.999999:
                point = axis.Location()
                candidates.append((point.X(), point.Y()))
    return min(candidates, key=lambda p: math.dist(p, (center.x, center.y)), default=(center.x, center.y))


class CircleSection(TypedDict):
    count: int
    phase: float | None
    regularity: float
    occupied: float


def circle_section(solid: cq.Solid, center: tuple[float, float], radius: float, height: float) -> CircleSection:
    """Measure occupied arcs of a horizontal circle. Phase is count times physical angle in radians."""
    if not math.isfinite(radius) or radius <= 0:
        raise ValueError("Circle radius must be finite and positive")
    x, y = center
    circle = cq.Edge.makeCircle(radius, (x, y, height))
    intervals = []
    for arc in circle.intersect(solid).Edges():
        middle = arc.positionAt(0.5)
        phase = math.atan2(middle.y - y, middle.x - x)
        width = arc.Length() / radius
        start = (phase - width / 2) % math.tau
        end = start + width
        if end > math.tau:
            intervals.extend([(start, math.tau), (0.0, end - math.tau)])
        else:
            intervals.append((start, end))

    merged = []
    for lo, hi in sorted(intervals):
        if hi - lo <= 1e-8:
            continue
        if merged and lo <= merged[-1][1] + 1e-6:
            merged[-1] = (merged[-1][0], max(hi, merged[-1][1]))
        else:
            merged.append((lo, hi))
    if len(merged) > 1 and merged[0][0] < 1e-6 and merged[-1][1] > math.tau - 1e-6:
        last_start, _ = merged.pop()
        merged[0] = (last_start - math.tau, merged[0][1])

    count = len(merged)
    occupied = sum(hi - lo for lo, hi in merged) / math.tau
    if count == 0 or occupied >= 1 - 1e-8:
        return {"count": count, "phase": None, "regularity": 0.0, "occupied": occupied}
    harmonic = sum(cmath.exp(1j * count * ((lo + hi) / 2)) for lo, hi in merged) / count
    return {"count": count, "phase": cmath.phase(harmonic), "regularity": abs(harmonic), "occupied": occupied}


def helix_angle(first: CircleSection, second: CircleSection, radius: float, dz: float) -> float | None:
    """Signed angle in degrees. Adjacent sections must be less than half a pattern period apart in phase."""
    if radius <= 0 or dz == 0:
        raise ValueError("Expected a positive radius and nonzero section spacing")
    count = first["count"]
    if not count or count != second["count"] or first["phase"] is None or second["phase"] is None:
        return None
    phase_delta = math.remainder(second["phase"] - first["phase"], math.tau)
    return math.degrees(math.atan(radius * phase_delta / (count * dz)))


def normal_flank_angle(inner: CircleSection, outer: CircleSection, radius: float, radial_step: float,
                       helix_radians: float, *, internal: bool) -> float | None:
    """Estimate local angle from angular material thickness at radius ± radial_step, in degrees."""
    if not 0 < radial_step < radius:
        raise ValueError("Expected radial step strictly between zero and the central radius")
    count = inner["count"]
    if count < 2 or count != outer["count"]:
        return None
    derivative = math.tau * (outer["occupied"] - inner["occupied"]) / (count * 2 * radial_step)
    tangent = (1 if internal else -1) * radius * derivative / 2
    return math.degrees(math.atan(tangent * math.cos(helix_radians)))
