import type { BoundingBox } from '../types/cad';

/**
 * Uniform-grid broad-phase index for axis-aligned bounding boxes.
 *
 * The index deliberately returns a superset of possible intersections. Callers
 * must still run their existing exact AABB/polygon checks before accepting a
 * placement. Query results are de-duplicated when an item spans multiple cells.
 */
export class BoundingBoxSpatialIndex<T> {
  private readonly cells = new Map<string, Set<T>>();
  private readonly cellSize: number;

  constructor(cellSize = 64) {
    if (!Number.isFinite(cellSize) || cellSize <= 0) {
      throw new RangeError('Spatial-index cell size must be a positive finite number.');
    }
    this.cellSize = cellSize;
  }

  insert(item: T, bounds: BoundingBox): void {
    this.forEachCell(bounds, 0, (key) => {
      let bucket = this.cells.get(key);
      if (!bucket) {
        bucket = new Set<T>();
        this.cells.set(key, bucket);
      }
      bucket.add(item);
    });
  }

  query(bounds: BoundingBox, margin = 0): T[] {
    if (!Number.isFinite(margin) || margin < 0) {
      throw new RangeError('Spatial-index query margin must be a non-negative finite number.');
    }

    const found = new Set<T>();
    this.forEachCell(bounds, margin, (key) => {
      const bucket = this.cells.get(key);
      if (!bucket) return;
      for (const item of bucket) found.add(item);
    });
    return Array.from(found);
  }

  clear(): void {
    this.cells.clear();
  }

  private forEachCell(bounds: BoundingBox, margin: number, visit: (key: string) => void): void {
    const minX = Math.floor((bounds.minX - margin) / this.cellSize);
    const maxX = Math.floor((bounds.maxX + margin) / this.cellSize);
    const minY = Math.floor((bounds.minY - margin) / this.cellSize);
    const maxY = Math.floor((bounds.maxY + margin) / this.cellSize);

    for (let x = minX; x <= maxX; x++) {
      for (let y = minY; y <= maxY; y++) {
        visit(`${x}:${y}`);
      }
    }
  }
}
