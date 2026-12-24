import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoundingBox } from '../types/cad';
import { BoundingBoxSpatialIndex } from './spatialIndex';

function box(minX: number, minY: number, maxX: number, maxY: number): BoundingBox {
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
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
  index.clear();
  assert.deepEqual(index.query(box(0, 0, 1, 1)), []);
  assert.throws(() => new BoundingBoxSpatialIndex(0), RangeError);
  assert.throws(() => index.query(box(0, 0, 1, 1), -1), RangeError);
});

test('randomized queries never omit a brute-force expanded-AABB match', () => {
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
