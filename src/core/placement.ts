import type { BoundingBox, PartContour, Point2D } from '../types/cad';
import {
  getBoundingBox,
  getWorldPoints,
  polygonsOverlapOrTooClose,
} from './geometry';
import { FlatBoxRTree } from './spatialIndex';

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
  const obstacleIndex = FlatBoxRTree.fromItems(obstacles, (o) => o.bounds);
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

    for (let i = 0; i < newShapes.length; i++) {
      const shape = newShapes[i];
      const movedBb = translateBounds(shape.bounds, offset.x, offset.y);
      let movedPts: Point2D[] | null = null;
      const blocked = obstacleIndex.someBoxHit(
        movedBb.minX - clearance,
        movedBb.minY - clearance,
        movedBb.maxX + clearance,
        movedBb.maxY + clearance,
        (obstacle) => {
          if (!movedPts) {
            movedPts = shape.points.map((point) => ({
              x: point.x + offset.x,
              y: point.y + offset.y,
            }));
          }
          return polygonsOverlapOrTooClose(
            movedPts,
            movedBb,
            obstacle.points,
            obstacle.bounds,
            clearance,
          );
        },
      );
      if (blocked) return false;
    }
    return true;
  };

  if (preferredOffset && canPlaceAt(preferredOffset)) {
    return { ...preferredOffset };
  }

  const minAllowedX = -0.1 - groupBounds.minX;
  const maxAllowedX = bedWidth + 0.1 - groupBounds.maxX;
  const minAllowedY = -0.1 - groupBounds.minY;
  const maxAllowedY = bedHeight + 0.1 - groupBounds.maxY;

  const xSet = new Set<number>();
  const ySet = new Set<number>();
  const addX = (x: number) => {
    if (x >= minAllowedX && x <= maxAllowedX) xSet.add(x);
  };
  const addY = (y: number) => {
    if (y >= minAllowedY && y <= maxAllowedY) ySet.add(y);
  };

  addX(-groupBounds.minX);
  addY(-groupBounds.minY);

  for (const bounds of obstacleBounds) {
    addX(bounds.maxX + clearance - groupBounds.minX);
    addX(bounds.minX - clearance - groupBounds.maxX);
    addX(bounds.minX - groupBounds.minX);
    addX(bounds.maxX - groupBounds.maxX);
    addY(bounds.maxY + clearance - groupBounds.minY);
    addY(bounds.minY - clearance - groupBounds.maxY);
    addY(bounds.minY - groupBounds.minY);
    addY(bounds.maxY - groupBounds.maxY);
  }

  const validXs = Array.from(xSet);
  const validYs = Array.from(ySet);
  if (validXs.length === 0 || validYs.length === 0) return null;

  let existingMaxX = 0;
  let existingMaxY = 0;
  for (const bounds of obstacleBounds) {
    existingMaxX = Math.max(existingMaxX, bounds.maxX);
    existingMaxY = Math.max(existingMaxY, bounds.maxY);
  }
  const xs = validXs.map((x) => ({ x, rightmost: Math.max(existingMaxX, groupBounds.maxX + x) }));
  const ys = validYs.map((y) => ({ y, topmost: Math.max(existingMaxY, groupBounds.maxY + y) }));
  xs.sort((a, b) => a.rightmost - b.rightmost || a.x - b.x);
  ys.sort((a, b) => b.topmost - a.topmost || a.y - b.y);

  // Visit the same priority order without materializing the Cartesian product.
  for (let start = 0; start < xs.length;) {
    let end = start + 1;
    while (end < xs.length && xs[end].rightmost === xs[start].rightmost) end++;
    for (const { y } of ys) {
      for (let i = start; i < end; i++) {
        const x = xs[i].x;
        if (canPlaceAt({ x, y })) return { x, y };
      }
    }
    start = end;
  }

  return null;
}
