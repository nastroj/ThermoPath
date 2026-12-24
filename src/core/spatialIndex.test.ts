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
