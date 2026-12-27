import assert from 'node:assert/strict';
import test from 'node:test';
import { createPartContour, getBoundingBox, getWorldPoints } from './geometry';
import { findImportPlacement } from './placement';

function rectangle(id: string, x: number, y: number, width = 10, height = 10) {
  return createPartContour({
    id,
    name: id,
    source: 'Sample',
    rawPoints: [
      { x, y },
      { x: x + width, y },
      { x: x + width, y: y + height },
      { x, y: y + height },
    ],
    order: 0,
    minCornerAngleDeg: 28,
  });
}

test('keeps a resized shape at its current position when that position is valid', () => {
  const part = rectangle('resized', 40, 30);
  const placement = findImportPlacement([part], [], 100, 100, 2, { x: 0, y: 0 });

  assert.deepEqual(placement, { x: 0, y: 0 });
  assert.deepEqual(getBoundingBox(getWorldPoints(part)), {
    minX: 40,
    minY: 30,
    maxX: 50,
    maxY: 40,
    width: 10,
    height: 10,
  });
});

test('falls back to a free bed position when the preferred position is out of bounds', () => {
  const part = rectangle('resized', 95, 30);
  const placement = findImportPlacement([part], [], 100, 100, 2, { x: 0, y: 0 });

  assert.ok(placement);
  const placedBounds = getBoundingBox(
    getWorldPoints(part).map((point) => ({
      x: point.x + placement.x,
      y: point.y + placement.y,
    })),
  );
  assert.ok(placedBounds.minX >= -0.1);
  assert.ok(placedBounds.minY >= -0.1);
  assert.ok(placedBounds.maxX <= 100.1);
  assert.ok(placedBounds.maxY <= 100.1);
});

test('prefers the highest available position without increasing the rightmost extent', () => {
  const part = rectangle('new', 0, 0);
  const obstacle = rectangle('existing', 0, 0, 20, 20);
  assert.deepEqual(findImportPlacement([part], [obstacle], 100, 100, 2), { x: 0, y: 22 });
});

test('returns null when the group cannot fit in the bed', () => {
  const part = rectangle('oversized', 0, 0, 120, 10);
  assert.equal(findImportPlacement([part], [], 100, 100, 2), null);
});
