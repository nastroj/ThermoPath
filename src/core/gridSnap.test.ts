import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_GRID_SNAP_MM,
  MIN_GRID_SNAP_MM,
  clampGridSnapMm,
  computeGridDisplayStep,
  computeGridSnapMove,
  formatGridStepLabel,
  snapCoordinate,
  snapPointToGrid,
} from './gridSnap';

describe('gridSnap core utilities', () => {
  it('clamps and formats grid interval values within 0.5–250 mm', () => {
    assert.equal(clampGridSnapMm(0.1), MIN_GRID_SNAP_MM);
    assert.equal(clampGridSnapMm(0), 5);
    assert.equal(clampGridSnapMm(-10), 5);
    assert.equal(clampGridSnapMm(Number.NaN), 5);
    assert.equal(clampGridSnapMm(300), MAX_GRID_SNAP_MM);
    assert.equal(clampGridSnapMm(2.5), 2.5);
    assert.equal(clampGridSnapMm(12.345), 12.35);

    assert.equal(formatGridStepLabel(5), '5');
    assert.equal(formatGridStepLabel(2.5), '2.5');
    assert.equal(formatGridStepLabel(0.5), '0.5');
  });

  it('snaps scalar coordinates and points cleanly to configured grid intervals', () => {
    assert.equal(snapCoordinate(12.4, 5), 10);
    assert.equal(snapCoordinate(12.6, 5), 15);
    assert.equal(snapCoordinate(3.3, 0.5), 3.5);
    assert.equal(snapCoordinate(-0.1, 5), 0);
    assert.equal(Object.is(snapCoordinate(-0.1, 5), -0), false);

    assert.deepEqual(snapPointToGrid({ x: 37.2, y: 18.8 }, 10), { x: 40, y: 20 });
    assert.deepEqual(snapPointToGrid({ x: 11.4, y: 6.2 }, 2.5), { x: 12.5, y: 5 });
  });

  it('computes harmonic minor/major display steps tied to gridSnapMm across zoom scales', () => {
    // At high zoom (2 px/mm) with 5 mm snap interval, minor equals exact snapStep (5 mm >= 7 px)
    const zoomedIn = computeGridDisplayStep(2, 5);
    assert.equal(zoomedIn.snapStep, 5);
    assert.equal(zoomedIn.minor, 5);
    assert.equal(zoomedIn.major, 50); // 50 * 2 = 100 >= 56
    assert.equal(zoomedIn.showSnapDots, false); // 5 * 2 = 10 < 12

    // At 3 px/mm, 5 mm grid dots reach 15 px >= 12 px
    const dotZoom = computeGridDisplayStep(3, 5);
    assert.equal(dotZoom.showSnapDots, true);

    // Custom 25 mm interval uses clean 25x / 100x metric cadence
    const quarterMetric = computeGridDisplayStep(1, 25);
    assert.equal(quarterMetric.minor, 25);
    assert.equal(quarterMetric.major, 100);
    assert.equal(quarterMetric.showSnapDots, true);

    // Zoomed far out (0.4 px/mm) with 1 mm interval scales up minor by a multiple so lines don't crowd
    const zoomedOut = computeGridDisplayStep(0.4, 1);
    assert.ok(zoomedOut.minor * 0.4 >= 7);
    assert.ok(zoomedOut.major * 0.4 >= 56);
    assert.equal(zoomedOut.minor % zoomedOut.snapStep, 0);
    assert.equal(zoomedOut.major % zoomedOut.minor, 0);
    assert.equal(zoomedOut.showSnapDots, false);
  });

  it('snaps moves by center, bounding edges, or closest reference', () => {
    // Part centered at (50, 50) with bounds [20..80, 35..65]
    const anchorOrig = { x: 50, y: 50 };
    const origBounds = { minX: 20, maxX: 80, minY: 35, maxY: 65 };

    // Center align: raw delta (12, 7) -> center raw (62, 57) -> snaps center to (60, 60) -> delta (10, 10)
    const centerSnap = computeGridSnapMove({
      rawDeltaX: 12,
      rawDeltaY: 7,
      anchorOrig,
      origBounds,
      gridSnapMm: 10,
      alignMode: 'center',
    });
    assert.equal(centerSnap.deltaX, 10);
    assert.equal(centerSnap.deltaY, 10);
    assert.deepEqual(centerSnap.guideX, { coordMm: 60, kind: 'center' });
    assert.deepEqual(centerSnap.guideY, { coordMm: 60, kind: 'center' });

    // Edges align: raw delta (12, 4) -> minX raw = 32 -> snaps to 30 (delta 10); minY raw = 39 -> snaps to 40 (delta 5)
    const edgeSnap = computeGridSnapMove({
      rawDeltaX: 12,
      rawDeltaY: 4,
      anchorOrig,
      origBounds,
      gridSnapMm: 10,
      alignMode: 'edges',
    });
    assert.equal(edgeSnap.deltaX, 10);
    assert.equal(edgeSnap.deltaY, 5);
    assert.deepEqual(edgeSnap.guideX, { coordMm: 30, kind: 'min' });
    assert.deepEqual(edgeSnap.guideY, { coordMm: 40, kind: 'min' });

    // Both align picks whichever is closest between center and edges
    // Move deltaY = 4: center Y = 54 (err 4 to 50), minY = 39 (err 1 to 40) -> edge wins!
    const bothSnap = computeGridSnapMove({
      rawDeltaX: 0.4, // center X = 50.4 (err 0.4 to 50)
      rawDeltaY: 4, // minY = 39 (err 1 to 40)
      anchorOrig,
      origBounds,
      gridSnapMm: 10,
      alignMode: 'both',
    });
    assert.equal(bothSnap.guideX?.kind, 'center');
    assert.equal(bothSnap.guideY?.kind, 'min');
    assert.equal(bothSnap.deltaY, 5);
  });
});
