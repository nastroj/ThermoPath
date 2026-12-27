import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoundingBox } from '../types/cad';
import { BoundingBoxSpatialIndex, FlatBoxRTree } from './spatialIndex';

function box(minX: number, minY: number, maxX: number, maxY: number): BoundingBox {
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

function segmentIntersectsExpandedBox(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  b: BoundingBox,
  margin: number,
): boolean {
  const minX = b.minX - margin;
  const minY = b.minY - margin;
  const maxX = b.maxX + margin;
  const maxY = b.maxY + margin;
  const dx = bx - ax;
  const dy = by - ay;
  let t0 = 0;
  let t1 = 1;
  for (const [p, q] of [
    [-dx, ax - minX],
    [dx, maxX - ax],
    [-dy, ay - minY],
    [dy, maxY - ay],
  ]) {
    if (p === 0) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

test('spatial index returns items in all occupied cells without duplicates', () => {
  const index = new BoundingBoxSpatialIndex<{ id: string }>(10);
  const a = { id: 'a' };
  const b = { id: 'b' };
  index.insert(a, box(2, 2, 24, 24));
  index.insert(b, box(31, 31, 39, 39));

  const result = index.query(box(8, 8, 12, 12));
  assert.deepEqual(result, [a]);
  assert.equal(index.query(box(8, 8, 12, 12)).length, 1);

  const visited: string[] = [];
  index.forEach(box(0, 0, 40, 40), 0, (item) => visited.push(item.id));
  assert.deepEqual(visited.sort(), ['a', 'b']);

  let calls = 0;
  const found = index.some(box(0, 0, 40, 40), 0, () => {
    calls++;
    return true;
  });
  assert.equal(found, true);
  assert.equal(calls, 1, 'some() must short-circuit on the first match');
});

test('query margin includes nearby boxes across cell boundaries', () => {
  const index = new BoundingBoxSpatialIndex<{ id: string }>(10);
  const nearby = { id: 'nearby' };
  const far = { id: 'far' };
  index.insert(nearby, box(11, 0, 15, 5));
  index.insert(far, box(30, 0, 35, 5));

  assert.deepEqual(index.query(box(0, 0, 8, 5), 3), [nearby]);
  assert.deepEqual(index.query(box(0, 0, 8, 5)), []);
});

test('negative coordinates and cell edges are handled consistently', () => {
  const index = new BoundingBoxSpatialIndex(10);
  const item = { id: 'negative' };
  index.insert(item, box(-10, -10, 0, 0));

  assert.deepEqual(index.query(box(-1, -1, 1, 1)), [item]);
  assert.deepEqual(index.query(box(10.1, 0.1, 12, 2)), []);
});

test('clear removes all indexed items and invalid inputs are rejected', () => {
  const index = new BoundingBoxSpatialIndex(10);
  const item = { id: 'one' };
  index.insert(item, box(0, 0, 1, 1));
  assert.equal(index.size, 1);
  index.clear();
  assert.equal(index.size, 0);
  assert.deepEqual(index.query(box(0, 0, 1, 1)), []);
  assert.throws(() => new BoundingBoxSpatialIndex(0), RangeError);
  assert.throws(() => index.query(box(0, 0, 1, 1), -1), RangeError);
});

test('randomized grid queries never omit a brute-force expanded-AABB match', () => {
  const index = new BoundingBoxSpatialIndex<{ id: number }>(37);
  const items = Array.from({ length: 250 }, (_, id) => {
    const x = ((id * 73) % 997) - 120;
    const y = ((id * 191) % 811) - 90;
    const width = 2 + ((id * 17) % 85);
    const height = 2 + ((id * 29) % 65);
    const item = { id };
    index.insert(item, box(x, y, x + width, y + height));
    return { item, bounds: box(x, y, x + width, y + height) };
  });

  for (let queryIndex = 0; queryIndex < 120; queryIndex++) {
    const minX = ((queryIndex * 131) % 1050) - 150;
    const minY = ((queryIndex * 89) % 900) - 120;
    const queryBounds = box(minX, minY, minX + 45, minY + 38);
    const margin = queryIndex % 7;
    const actual = new Set(index.query(queryBounds, margin));

    for (const candidate of items) {
      const expectedOverlap =
        candidate.bounds.minX <= queryBounds.maxX + margin &&
        candidate.bounds.maxX >= queryBounds.minX - margin &&
        candidate.bounds.minY <= queryBounds.maxY + margin &&
        candidate.bounds.maxY >= queryBounds.minY - margin;
      if (expectedOverlap) {
        assert.ok(actual.has(candidate.item), `query ${queryIndex} omitted item ${candidate.item.id}`);
      }
    }
  }
});

test('FlatBoxRTree matches brute-force box and segment intersections across multi-level trees', () => {
  const emptyTree = FlatBoxRTree.fromItems([], (x: { bb: BoundingBox }) => x.bb);
  assert.equal(emptyTree.size, 0);
  assert.equal(emptyTree.someBoxHit(0, 0, 100, 100, () => true), false);
  assert.equal(emptyTree.someSegmentHit(0, 0, 100, 100, 0, () => true), false);

  const items = Array.from({ length: 340 }, (_, id) => {
    const x = ((id * 97) % 1100) - 100;
    const y = ((id * 163) % 700) - 50;
    const w = 3 + ((id * 23) % 70);
    const h = 3 + ((id * 31) % 55);
    return { id, bb: box(x, y, x + w, y + h) };
  });

  const tree = FlatBoxRTree.fromItems(items, (entry) => entry.bb);
  assert.equal(tree.size, items.length);

  for (let q = 0; q < 100; q++) {
    const qMinX = ((q * 113) % 1200) - 150;
    const qMinY = ((q * 149) % 800) - 100;
    const qMaxX = qMinX + 40 + (q % 90);
    const qMaxY = q === 0 ? Infinity : qMinY + 35 + (q % 60);

    const hits = new Set<number>();
    tree.forEachBoxHit(qMinX, qMinY, qMaxX, qMaxY, (entry) => hits.add(entry.id));

    for (const item of items) {
      const expected =
        item.bb.maxX >= qMinX &&
        item.bb.minX <= qMaxX &&
        item.bb.maxY >= qMinY &&
        item.bb.minY <= qMaxY;
      assert.equal(
        hits.has(item.id),
        expected,
        `box query ${q} mismatch on item ${item.id}`,
      );
    }
    assert.equal(
      tree.someBoxHit(qMinX, qMinY, qMaxX, qMaxY, () => true),
      hits.size > 0,
    );
  }

  for (let s = 0; s < 100; s++) {
    const ax = ((s * 179) % 1200) - 120;
    const ay = ((s * 223) % 800) - 80;
    const bx = s % 10 === 0 ? ax : ((s * 271 + 400) % 1200) - 120;
    const by = s % 10 === 1 ? ay : ((s * 307 + 250) % 800) - 80;
    const margin = (s % 5) * 0.5;

    const segHits = new Set<number>();
    tree.forEachSegmentHit(ax, ay, bx, by, margin, (entry) => segHits.add(entry.id));

    for (const item of items) {
      const expected = segmentIntersectsExpandedBox(ax, ay, bx, by, item.bb, margin);
      assert.equal(
        segHits.has(item.id),
        expected,
        `segment query ${s} mismatch on item ${item.id}`,
      );
    }
    assert.equal(
      tree.someSegmentHit(ax, ay, bx, by, margin, () => true),
      segHits.size > 0,
    );
  }
});
