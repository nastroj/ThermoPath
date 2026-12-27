import type { BoundingBox } from '../types/cad';

const CELL_OFFSET = 1_048_576;
const CELL_STRIDE = 2_097_152;
const RTREE_NODE_SIZE = 16;

function segmentIntersectsBox(
  ax: number,
  ay: number,
  dx: number,
  dy: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): boolean {
  let t0 = 0;
  let t1 = 1;
  if (dx === 0) {
    if (ax < minX || ax > maxX) return false;
  } else {
    const invX = 1 / dx;
    let tx0 = (minX - ax) * invX;
    let tx1 = (maxX - ax) * invX;
    if (tx0 > tx1) {
      const tmp = tx0;
      tx0 = tx1;
      tx1 = tmp;
    }
    if (tx0 > t0) t0 = tx0;
    if (tx1 < t1) t1 = tx1;
    if (t0 > t1) return false;
  }
  if (dy === 0) {
    if (ay < minY || ay > maxY) return false;
  } else {
    const invY = 1 / dy;
    let ty0 = (minY - ay) * invY;
    let ty1 = (maxY - ay) * invY;
    if (ty0 > ty1) {
      const tmp = ty0;
      ty0 = ty1;
      ty1 = tmp;
    }
    if (ty0 > t0) t0 = ty0;
    if (ty1 < t1) t1 = ty1;
    if (t0 > t1) return false;
  }
  return true;
}

/**
 * High-speed uniform-grid broad-phase index for axis-aligned bounding boxes.
 *
 * Uses numeric cell keys, parallel AABB arrays, and integer stamp deduplication
 * so `some()` / `forEach()` hot paths perform zero per-query allocations.
 */
export class BoundingBoxSpatialIndex<T> {
  private readonly cells = new Map<number, number[]>();
  private readonly items: T[] = [];
  private readonly minXs: number[] = [];
  private readonly minYs: number[] = [];
  private readonly maxXs: number[] = [];
  private readonly maxYs: number[] = [];
  private readonly visitStamps: number[] = [];
  private queryStamp = 0;
  private readonly cellSize: number;

  constructor(cellSize = 64) {
    if (!Number.isFinite(cellSize) || cellSize <= 0) {
      throw new RangeError('Spatial-index cell size must be a positive finite number.');
    }
    this.cellSize = cellSize;
  }

  get size(): number {
    return this.items.length;
  }

  insert(item: T, bounds: BoundingBox): void {
    const id = this.items.length;
    this.items.push(item);
    this.minXs.push(bounds.minX);
    this.minYs.push(bounds.minY);
    this.maxXs.push(bounds.maxX);
    this.maxYs.push(bounds.maxY);
    this.visitStamps.push(0);

    const minCX = Math.floor(bounds.minX / this.cellSize);
    const maxCX = Math.floor(bounds.maxX / this.cellSize);
    const minCY = Math.floor(bounds.minY / this.cellSize);
    const maxCY = Math.floor(bounds.maxY / this.cellSize);

    for (let x = minCX; x <= maxCX; x++) {
      const rowBase = (x + CELL_OFFSET) * CELL_STRIDE + CELL_OFFSET;
      for (let y = minCY; y <= maxCY; y++) {
        const key = rowBase + y;
        let bucket = this.cells.get(key);
        if (!bucket) {
          bucket = [id];
          this.cells.set(key, bucket);
        } else {
          bucket.push(id);
        }
      }
    }
  }

  query(bounds: BoundingBox, margin = 0): T[] {
    const found: T[] = [];
    this.forEach(bounds, margin, (item) => {
      found.push(item);
    });
    return found;
  }

  forEach(bounds: BoundingBox, margin: number, visitor: (item: T) => void): void {
    if (!Number.isFinite(margin) || margin < 0) {
      throw new RangeError('Spatial-index query margin must be a non-negative finite number.');
    }
    const total = this.items.length;
    if (total === 0) return;

    const qMinX = bounds.minX - margin;
    const qMinY = bounds.minY - margin;
    const qMaxX = bounds.maxX + margin;
    const qMaxY = bounds.maxY + margin;

    const minCX = Math.floor(qMinX / this.cellSize);
    const maxCX = Math.floor(qMaxX / this.cellSize);
    const minCY = Math.floor(qMinY / this.cellSize);
    const maxCY = Math.floor(qMaxY / this.cellSize);
    const cellSpan = (maxCX - minCX + 1) * (maxCY - minCY + 1);

    if (cellSpan > total * 2) {
      for (let id = 0; id < total; id++) {
        if (
          this.maxXs[id] < qMinX ||
          this.minXs[id] > qMaxX ||
          this.maxYs[id] < qMinY ||
          this.minYs[id] > qMaxY
        ) {
          continue;
        }
        visitor(this.items[id]);
      }
      return;
    }

    const stamp = ++this.queryStamp;
    for (let x = minCX; x <= maxCX; x++) {
      const rowBase = (x + CELL_OFFSET) * CELL_STRIDE + CELL_OFFSET;
      for (let y = minCY; y <= maxCY; y++) {
        const bucket = this.cells.get(rowBase + y);
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const id = bucket[i];
          if (this.visitStamps[id] === stamp) continue;
          this.visitStamps[id] = stamp;
          if (
            this.maxXs[id] < qMinX ||
            this.minXs[id] > qMaxX ||
            this.maxYs[id] < qMinY ||
            this.minYs[id] > qMaxY
          ) {
            continue;
          }
          visitor(this.items[id]);
        }
      }
    }
  }

  some(bounds: BoundingBox, margin: number, predicate: (item: T) => boolean): boolean {
    if (!Number.isFinite(margin) || margin < 0) {
      throw new RangeError('Spatial-index query margin must be a non-negative finite number.');
    }
    const total = this.items.length;
    if (total === 0) return false;

    const qMinX = bounds.minX - margin;
    const qMinY = bounds.minY - margin;
    const qMaxX = bounds.maxX + margin;
    const qMaxY = bounds.maxY + margin;

    const minCX = Math.floor(qMinX / this.cellSize);
    const maxCX = Math.floor(qMaxX / this.cellSize);
    const minCY = Math.floor(qMinY / this.cellSize);
    const maxCY = Math.floor(qMaxY / this.cellSize);
    const cellSpan = (maxCX - minCX + 1) * (maxCY - minCY + 1);

    if (cellSpan > total * 2) {
      for (let id = 0; id < total; id++) {
        if (
          this.maxXs[id] < qMinX ||
          this.minXs[id] > qMaxX ||
          this.maxYs[id] < qMinY ||
          this.minYs[id] > qMaxY
        ) {
          continue;
        }
        if (predicate(this.items[id])) return true;
      }
      return false;
    }

    const stamp = ++this.queryStamp;
    for (let x = minCX; x <= maxCX; x++) {
      const rowBase = (x + CELL_OFFSET) * CELL_STRIDE + CELL_OFFSET;
      for (let y = minCY; y <= maxCY; y++) {
        const bucket = this.cells.get(rowBase + y);
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const id = bucket[i];
          if (this.visitStamps[id] === stamp) continue;
          this.visitStamps[id] = stamp;
          if (
            this.maxXs[id] < qMinX ||
            this.minXs[id] > qMaxX ||
            this.maxYs[id] < qMinY ||
            this.minYs[id] > qMaxY
          ) {
            continue;
          }
          if (predicate(this.items[id])) return true;
        }
      }
    }
    return false;
  }

  clear(): void {
    this.cells.clear();
    this.items.length = 0;
    this.minXs.length = 0;
    this.minYs.length = 0;
    this.maxXs.length = 0;
    this.maxYs.length = 0;
    this.visitStamps.length = 0;
  }
}

interface BuildNode {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  cx: number;
  cy: number;
  start: number;
  count: number;
  isLeaf: number;
}

function strSort<N extends { cx: number; cy: number }>(list: N[], nodeSize: number): void {
  const len = list.length;
  if (len <= nodeSize) return;
  const leafGroups = Math.ceil(len / nodeSize);
  const numSlices = Math.ceil(Math.sqrt(leafGroups));
  const sliceCap = numSlices * nodeSize;
  list.sort((a, b) => a.cx - b.cx);
  for (let start = 0; start < len; start += sliceCap) {
    const end = Math.min(len, start + sliceCap);
    if (end - start <= 1) continue;
    const slice = list.slice(start, end);
    slice.sort((a, b) => a.cy - b.cy);
    for (let i = 0; i < slice.length; i++) {
      list[start + i] = slice[i];
    }
  }
}

/**
 * Static Sort-Tile-Recursive (STR) packed R-tree stored in flat typed arrays.
 *
 * Excels for fixed obstacle/part sets queried by AABBs or diagonal ray/bridge segments
 * (via Liang-Barsky slab intersection), avoiding cell bloat on long diagonal travels.
 */
export class FlatBoxRTree<T> {
  private readonly orderedItems: T[];
  private readonly itemBoxes: Float64Array;
  private readonly nodeBoxes: Float64Array;
  private readonly nodeStart: Int32Array;
  private readonly nodeCount: Int32Array;
  private readonly nodeIsLeaf: Uint8Array;
  private readonly rootIdx: number;

  private constructor(items: readonly T[], getBb: (item: T) => BoundingBox) {
    const n = items.length;
    if (n === 0) {
      this.orderedItems = [];
      this.itemBoxes = new Float64Array(0);
      this.nodeBoxes = new Float64Array(0);
      this.nodeStart = new Int32Array(0);
      this.nodeCount = new Int32Array(0);
      this.nodeIsLeaf = new Uint8Array(0);
      this.rootIdx = -1;
      return;
    }

    const leafRecords = new Array<{
      item: T;
      bb: BoundingBox;
      cx: number;
      cy: number;
    }>(n);
    for (let i = 0; i < n; i++) {
      const item = items[i];
      const bb = getBb(item);
      leafRecords[i] = {
        item,
        bb,
        cx: (bb.minX + bb.maxX) * 0.5,
        cy: (bb.minY + bb.maxY) * 0.5,
      };
    }
    strSort(leafRecords, RTREE_NODE_SIZE);

    this.orderedItems = new Array<T>(n);
    this.itemBoxes = new Float64Array(n * 4);
    for (let i = 0; i < n; i++) {
      const rec = leafRecords[i];
      this.orderedItems[i] = rec.item;
      const base = i * 4;
      this.itemBoxes[base] = rec.bb.minX;
      this.itemBoxes[base + 1] = rec.bb.minY;
      this.itemBoxes[base + 2] = rec.bb.maxX;
      this.itemBoxes[base + 3] = rec.bb.maxY;
    }

    let currLevel: BuildNode[] = [];
    for (let start = 0; start < n; start += RTREE_NODE_SIZE) {
      const end = Math.min(n, start + RTREE_NODE_SIZE);
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let i = start; i < end; i++) {
        const base = i * 4;
        const bx0 = this.itemBoxes[base];
        const by0 = this.itemBoxes[base + 1];
        const bx1 = this.itemBoxes[base + 2];
        const by1 = this.itemBoxes[base + 3];
        if (bx0 < minX) minX = bx0;
        if (by0 < minY) minY = by0;
        if (bx1 > maxX) maxX = bx1;
        if (by1 > maxY) maxY = by1;
      }
      currLevel.push({
        minX,
        minY,
        maxX,
        maxY,
        cx: (minX + maxX) * 0.5,
        cy: (minY + maxY) * 0.5,
        start,
        count: end - start,
        isLeaf: 1,
      });
    }

    const packedNodes: BuildNode[] = [];
    while (currLevel.length > 1) {
      strSort(currLevel, RTREE_NODE_SIZE);
      const baseIdx = packedNodes.length;
      for (let i = 0; i < currLevel.length; i++) {
        packedNodes.push(currLevel[i]);
      }

      const nextLevel: BuildNode[] = [];
      for (let i = 0; i < currLevel.length; i += RTREE_NODE_SIZE) {
        const end = Math.min(currLevel.length, i + RTREE_NODE_SIZE);
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (let j = i; j < end; j++) {
          const child = currLevel[j];
          if (child.minX < minX) minX = child.minX;
          if (child.minY < minY) minY = child.minY;
          if (child.maxX > maxX) maxX = child.maxX;
          if (child.maxY > maxY) maxY = child.maxY;
        }
        nextLevel.push({
          minX,
          minY,
          maxX,
          maxY,
          cx: (minX + maxX) * 0.5,
          cy: (minY + maxY) * 0.5,
          start: baseIdx + i,
          count: end - i,
          isLeaf: 0,
        });
      }
      currLevel = nextLevel;
    }

    this.rootIdx = packedNodes.length;
    packedNodes.push(currLevel[0]);

    const nodeLen = packedNodes.length;
    this.nodeBoxes = new Float64Array(nodeLen * 4);
    this.nodeStart = new Int32Array(nodeLen);
    this.nodeCount = new Int32Array(nodeLen);
    this.nodeIsLeaf = new Uint8Array(nodeLen);
    for (let i = 0; i < nodeLen; i++) {
      const node = packedNodes[i];
      const base = i * 4;
      this.nodeBoxes[base] = node.minX;
      this.nodeBoxes[base + 1] = node.minY;
      this.nodeBoxes[base + 2] = node.maxX;
      this.nodeBoxes[base + 3] = node.maxY;
      this.nodeStart[i] = node.start;
      this.nodeCount[i] = node.count;
      this.nodeIsLeaf[i] = node.isLeaf;
    }
  }

  static fromItems<T>(items: readonly T[], getBb: (item: T) => BoundingBox): FlatBoxRTree<T> {
    return new FlatBoxRTree(items, getBb);
  }

  get size(): number {
    return this.orderedItems.length;
  }

  forEachBoxHit(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    visitor: (item: T) => void,
  ): void {
    if (this.rootIdx < 0) return;
    const stack = [this.rootIdx];
    while (stack.length > 0) {
      const nodeIdx = stack.pop()!;
      const nBase = nodeIdx * 4;
      if (
        this.nodeBoxes[nBase + 2] < minX ||
        this.nodeBoxes[nBase] > maxX ||
        this.nodeBoxes[nBase + 3] < minY ||
        this.nodeBoxes[nBase + 1] > maxY
      ) {
        continue;
      }

      const start = this.nodeStart[nodeIdx];
      const end = start + this.nodeCount[nodeIdx];
      if (this.nodeIsLeaf[nodeIdx]) {
        for (let i = start; i < end; i++) {
          const iBase = i * 4;
          if (
            this.itemBoxes[iBase + 2] < minX ||
            this.itemBoxes[iBase] > maxX ||
            this.itemBoxes[iBase + 3] < minY ||
            this.itemBoxes[iBase + 1] > maxY
          ) {
            continue;
          }
          visitor(this.orderedItems[i]);
        }
      } else {
        for (let i = start; i < end; i++) {
          stack.push(i);
        }
      }
    }
  }

  someBoxHit(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    predicate: (item: T) => boolean,
  ): boolean {
    if (this.rootIdx < 0) return false;
    const stack = [this.rootIdx];
    while (stack.length > 0) {
      const nodeIdx = stack.pop()!;
      const nBase = nodeIdx * 4;
      if (
        this.nodeBoxes[nBase + 2] < minX ||
        this.nodeBoxes[nBase] > maxX ||
        this.nodeBoxes[nBase + 3] < minY ||
        this.nodeBoxes[nBase + 1] > maxY
      ) {
        continue;
      }

      const start = this.nodeStart[nodeIdx];
      const end = start + this.nodeCount[nodeIdx];
      if (this.nodeIsLeaf[nodeIdx]) {
        for (let i = start; i < end; i++) {
          const iBase = i * 4;
          if (
            this.itemBoxes[iBase + 2] < minX ||
            this.itemBoxes[iBase] > maxX ||
            this.itemBoxes[iBase + 3] < minY ||
            this.itemBoxes[iBase + 1] > maxY
          ) {
            continue;
          }
          if (predicate(this.orderedItems[i])) return true;
        }
      } else {
        for (let i = start; i < end; i++) {
          stack.push(i);
        }
      }
    }
    return false;
  }

  forEachSegmentHit(
    ax: number,
    ay: number,
    bx: number,
    by: number,
    margin: number,
    visitor: (item: T) => void,
  ): void {
    if (this.rootIdx < 0) return;
    const dx = bx - ax;
    const dy = by - ay;
    const stack = [this.rootIdx];
    while (stack.length > 0) {
      const nodeIdx = stack.pop()!;
      const nBase = nodeIdx * 4;
      if (
        !segmentIntersectsBox(
          ax,
          ay,
          dx,
          dy,
          this.nodeBoxes[nBase] - margin,
          this.nodeBoxes[nBase + 1] - margin,
          this.nodeBoxes[nBase + 2] + margin,
          this.nodeBoxes[nBase + 3] + margin,
        )
      ) {
        continue;
      }

      const start = this.nodeStart[nodeIdx];
      const end = start + this.nodeCount[nodeIdx];
      if (this.nodeIsLeaf[nodeIdx]) {
        for (let i = start; i < end; i++) {
          const iBase = i * 4;
          if (
            segmentIntersectsBox(
              ax,
              ay,
              dx,
              dy,
              this.itemBoxes[iBase] - margin,
              this.itemBoxes[iBase + 1] - margin,
              this.itemBoxes[iBase + 2] + margin,
              this.itemBoxes[iBase + 3] + margin,
            )
          ) {
            visitor(this.orderedItems[i]);
          }
        }
      } else {
        for (let i = start; i < end; i++) {
          stack.push(i);
        }
      }
    }
  }

  someSegmentHit(
    ax: number,
    ay: number,
    bx: number,
    by: number,
    margin: number,
    predicate: (item: T) => boolean,
  ): boolean {
    if (this.rootIdx < 0) return false;
    const dx = bx - ax;
    const dy = by - ay;
    const stack = [this.rootIdx];
    while (stack.length > 0) {
      const nodeIdx = stack.pop()!;
      const nBase = nodeIdx * 4;
      if (
        !segmentIntersectsBox(
          ax,
          ay,
          dx,
          dy,
          this.nodeBoxes[nBase] - margin,
          this.nodeBoxes[nBase + 1] - margin,
          this.nodeBoxes[nBase + 2] + margin,
          this.nodeBoxes[nBase + 3] + margin,
        )
      ) {
        continue;
      }

      const start = this.nodeStart[nodeIdx];
      const end = start + this.nodeCount[nodeIdx];
      if (this.nodeIsLeaf[nodeIdx]) {
        for (let i = start; i < end; i++) {
          const iBase = i * 4;
          if (
            segmentIntersectsBox(
              ax,
              ay,
              dx,
              dy,
              this.itemBoxes[iBase] - margin,
              this.itemBoxes[iBase + 1] - margin,
              this.itemBoxes[iBase + 2] + margin,
              this.itemBoxes[iBase + 3] + margin,
            ) &&
            predicate(this.orderedItems[i])
          ) {
            return true;
          }
        }
      } else {
        for (let i = start; i < end; i++) {
          stack.push(i);
        }
      }
    }
    return false;
  }
}
