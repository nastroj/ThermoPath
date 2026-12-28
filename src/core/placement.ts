import type { BoundingBox, PartContour, Point2D } from '../types/cad';
import {
  getBoundingBoxFlat,
  getLocalPointsFlat,
  polygonsOverlapOrTooCloseFlat,
  transformPointsFlat,
} from './geometry';
import { FlatBoxRTree } from './spatialIndex';

interface PlacementShape {
  flat: Float64Array;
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

function mergeBounds(boxes: BoundingBox[]): BoundingBox {
  if (boxes.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i];
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
  }
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
  };
}

function getPlacementBounds(parts: PartContour[], obstacleShapes: PlacementShape[]): BoundingBox[] {
  const groupedBounds = new Map<string, BoundingBox[]>();
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const key = part.importGroupId ? `group:${part.importGroupId}` : `part:${part.id}`;
    const list = groupedBounds.get(key) ?? [];
    list.push(obstacleShapes[i].bounds);
    groupedBounds.set(key, list);
  }
  return Array.from(groupedBounds.values(), mergeBounds);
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
    const flat = transformPointsFlat(getLocalPointsFlat(part.localPoints), part.transform);
    return { flat, bounds: getBoundingBoxFlat(flat) };
  });
  const groupBounds = mergeBounds(newShapes.map((shape) => shape.bounds));
  const obstacles: PlacementShape[] = existingParts.map((part) => {
    const flat = transformPointsFlat(getLocalPointsFlat(part.localPoints), part.transform);
    return { flat, bounds: getBoundingBoxFlat(flat) };
  });
  const obstacleIndex = FlatBoxRTree.fromItems(obstacles, (o) => o.bounds);
  const obstacleBounds = getPlacementBounds(existingParts, obstacles);
  const clearance = Math.max(0, clearanceMm);

  const canPlaceAt = (offX: number, offY: number): boolean => {
    const bounds = translateBounds(groupBounds, offX, offY);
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
      const movedBb = translateBounds(shape.bounds, offX, offY);
      const blocked = obstacleIndex.someBoxHit(
        movedBb.minX - clearance,
        movedBb.minY - clearance,
        movedBb.maxX + clearance,
        movedBb.maxY + clearance,
        (obstacle) =>
          polygonsOverlapOrTooCloseFlat(
            shape.flat,
            shape.flat.length,
            offX,
            offY,
            movedBb,
            obstacle.flat,
            obstacle.flat.length,
            0,
            0,
            obstacle.bounds,
            clearance,
          ),
      );
      if (blocked) return false;
    }
    return true;
  };

  if (preferredOffset && canPlaceAt(preferredOffset.x, preferredOffset.y)) {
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
        if (canPlaceAt(x, y)) return { x, y };
      }
    }
    start = end;
  }

  return null;
}
