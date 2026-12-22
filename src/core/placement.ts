import type { BoundingBox, PartContour, Point2D } from '../types/cad';
import {
  getBoundingBox,
  getWorldPoints,
  polygonsOverlapOrTooClose,
} from './geometry';

interface PlacementShape {
  points: Point2D[];
  bounds: BoundingBox;
}

function translateBounds(bounds: BoundingBox, x: number, y: number): BoundingBox {
  return {
    minX: bounds.minX + x,
    minY: bounds.minY + y,
    maxX: bounds.maxX + x,
    maxY: bounds.maxY + y,
    width: bounds.width,
    height: bounds.height,
  };
}

function getPlacementBounds(parts: PartContour[]): BoundingBox[] {
  const groupedBounds = new Map<string, Point2D[]>();
  for (const part of parts) {
    const key = part.importGroupId ? `group:${part.importGroupId}` : `part:${part.id}`;
    const points = groupedBounds.get(key) ?? [];
    points.push(...getWorldPoints(part));
    groupedBounds.set(key, points);
  }
  return Array.from(groupedBounds.values(), getBoundingBox);
}

export function findImportPlacement(
  groupParts: PartContour[],
  existingParts: PartContour[],
  bedWidth: number,
  bedHeight: number,
  clearanceMm: number,
  preferredOffset?: Point2D,
): Point2D | null {
  if (groupParts.length === 0) return null;

  const newShapes: PlacementShape[] = groupParts.map((part) => {
    const points = getWorldPoints(part);
    return { points, bounds: getBoundingBox(points) };
  });
  const groupBounds = getBoundingBox(newShapes.flatMap((shape) => shape.points));
  const obstacles: PlacementShape[] = existingParts.map((part) => {
    const points = getWorldPoints(part);
    return { points, bounds: getBoundingBox(points) };
  });
  const obstacleBounds = getPlacementBounds(existingParts);
  const clearance = Math.max(0, clearanceMm);

  const canPlaceAt = (offset: Point2D): boolean => {
    const bounds = translateBounds(groupBounds, offset.x, offset.y);
    if (
      bounds.minX < -0.1 ||
      bounds.minY < -0.1 ||
      bounds.maxX > bedWidth + 0.1 ||
      bounds.maxY > bedHeight + 0.1
    ) {
      return false;
    }

    const translatedShapes = newShapes.map((shape) => ({
      points: shape.points.map((point) => ({ x: point.x + offset.x, y: point.y + offset.y })),
      bounds: translateBounds(shape.bounds, offset.x, offset.y),
    }));
    for (const shape of translatedShapes) {
      for (const obstacle of obstacles) {
        if (
          polygonsOverlapOrTooClose(
            shape.points,
            shape.bounds,
            obstacle.points,
            obstacle.bounds,
            clearance,
          )
        ) {
          return false;
        }
      }
    }
    return true;
  };

  if (preferredOffset && canPlaceAt(preferredOffset)) {
    return { ...preferredOffset };
  }

  const xOffsets = new Set<number>([-groupBounds.minX]);
  const yOffsets = new Set<number>([-groupBounds.minY]);

  for (const bounds of obstacleBounds) {
    xOffsets.add(bounds.maxX + clearance - groupBounds.minX);
    xOffsets.add(bounds.minX - clearance - groupBounds.maxX);
    xOffsets.add(bounds.minX - groupBounds.minX);
    xOffsets.add(bounds.maxX - groupBounds.maxX);
    yOffsets.add(bounds.maxY + clearance - groupBounds.minY);
    yOffsets.add(bounds.minY - clearance - groupBounds.maxY);
    yOffsets.add(bounds.minY - groupBounds.minY);
    yOffsets.add(bounds.maxY - groupBounds.maxY);
  }

  const existingMaxX = Math.max(0, ...obstacleBounds.map((bounds) => bounds.maxX));
  const existingMaxY = Math.max(0, ...obstacleBounds.map((bounds) => bounds.maxY));
  const candidates = Array.from(xOffsets).flatMap((x) =>
    Array.from(yOffsets).map((y) => {
      const bounds = translateBounds(groupBounds, x, y);
      return {
        x,
        y,
        bounds,
        rightmost: Math.max(existingMaxX, bounds.maxX),
        topmost: Math.max(existingMaxY, bounds.maxY),
      };
    }),
  );

  candidates.sort((a, b) =>
    a.rightmost - b.rightmost ||
    b.topmost - a.topmost ||
    a.y - b.y ||
    a.x - b.x,
  );

  for (const candidate of candidates) {
    if (canPlaceAt(candidate)) return { x: candidate.x, y: candidate.y };
  }

  return null;
}
