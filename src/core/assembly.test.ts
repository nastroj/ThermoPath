import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { PartContour } from '../types/cad';
import { DEFAULT_MACHINE_SETTINGS } from '../types/cad';
import { detectCorners, getBoundingBox, getWorldPoints } from './geometry';
import {
  doesMarqueeIntersectPart,
  expandSelectionWithGroups,
  flipSelectedPartsAroundCenter,
  getCommonGroupInfo,
  getSelectionBounds,
  groupSelectedParts,
  rotateSelectedPartsAroundCenter,
  scaleSelectedPartsAroundCenter,
  toggleSelectionTarget,
  translateSelectedParts,
  ungroupSelectedParts,
} from './assembly';

function makeRectPart(id: string, x: number, y: number, w = 40, h = 20, rotationDeg = 0): PartContour {
  const hw = w / 2;
  const hh = h / 2;
  const localPoints = [
    { x: -hw, y: -hh },
    { x: hw, y: -hh },
    { x: hw, y: hh },
    { x: -hw, y: hh },
  ];
  return {
    id,
    name: `Part ${id}`,
    source: 'Sample',
    localPoints,
    originalTransform: { x, y, rotationDeg, flipX: false, flipY: false },
    transform: { x, y, rotationDeg, flipX: false, flipY: false },
    order: 0,
    locked: false,
    pinnedEntryCornerIndex: null,
    pinnedExitCornerIndex: null,
    corners: detectCorners(localPoints, DEFAULT_MACHINE_SETTINGS.minCornerAngleDeg),
  };
}

describe('assembly multi-select and grouping helpers', () => {
  it('groups and ungroups parts, expanding selection across group members', () => {
    const p1 = makeRectPart('p1', 100, 100);
    const p2 = makeRectPart('p2', 200, 100);
    const p3 = makeRectPart('p3', 300, 100);
    const initial = [p1, p2, p3];

    const grouped = groupSelectedParts(initial, ['p1', 'p2']);
    assert.ok(grouped, 'Expected grouping result');
    assert.equal(grouped.groupName, 'Group 1');
    assert.equal(grouped.parts[0].groupId, grouped.groupId);
    assert.equal(grouped.parts[1].groupId, grouped.groupId);
    assert.equal(grouped.parts[2].groupId, undefined);

    // Expanding selection on p1 pulls in p2 automatically
    assert.deepEqual(expandSelectionWithGroups(grouped.parts, ['p1']), ['p1', 'p2']);
    const info = getCommonGroupInfo(grouped.parts, ['p1', 'p2']);
    assert.equal(info.groupId, grouped.groupId);
    assert.equal(info.isWholeGroupSelected, true);

    // Toggling p1 when grouped toggles the whole group in/out
    assert.deepEqual(toggleSelectionTarget(grouped.parts, ['p3'], 'p1', true), ['p3', 'p1', 'p2']);
    assert.deepEqual(toggleSelectionTarget(grouped.parts, ['p3', 'p1', 'p2'], 'p2', true), ['p3']);

    // Ungrouping clears group metadata
    const ungrouped = ungroupSelectedParts(grouped.parts, ['p1', 'p2']);
    assert.equal(ungrouped[0].groupId, undefined);
    assert.equal(ungrouped[1].groupId, undefined);
  });

  it('translates, rotates, and flips selected parts rigidly around assembly center', () => {
    const p1 = makeRectPart('p1', 100, 100, 40, 20, 0);
    const p2 = makeRectPart('p2', 200, 100, 40, 20, 0);
    const parts = [p1, p2];

    const bounds = getSelectionBounds(parts, ['p1', 'p2'])!;
    assert.equal(bounds.center.x, 150);
    assert.equal(bounds.center.y, 100);
    assert.equal(bounds.width, 140);
    assert.equal(bounds.height, 20);

    const moved = translateSelectedParts(parts, ['p1', 'p2'], 25, -15);
    assert.equal(moved[0].transform.x, 125);
    assert.equal(moved[0].transform.y, 85);
    assert.equal(moved[1].transform.x, 225);
    assert.equal(moved[1].transform.y, 85);

    const rotated = rotateSelectedPartsAroundCenter(parts, ['p1', 'p2'], bounds.center, 90);
    assert.ok(Math.abs(rotated[0].transform.x - 150) < 1e-6);
    assert.ok(Math.abs(rotated[0].transform.y - 50) < 1e-6);
    assert.equal(rotated[0].transform.rotationDeg, 90);
    assert.ok(Math.abs(rotated[1].transform.x - 150) < 1e-6);
    assert.ok(Math.abs(rotated[1].transform.y - 150) < 1e-6);
    assert.equal(rotated[1].transform.rotationDeg, 90);

    // Flip horizontal swaps left/right centers and toggles flipX
    const flipped = flipSelectedPartsAroundCenter(parts, ['p1', 'p2'], bounds.center, 'x');
    assert.equal(flipped[0].transform.x, 200);
    assert.equal(flipped[1].transform.x, 100);
    assert.equal(flipped[0].transform.flipX, true);
    assert.equal(flipped[1].transform.flipX, true);
  });

  it('scales assemblies uniformly (preserving rotations) and non-uniformly (baking & clamping to bed)', () => {
    const p1 = makeRectPart('p1', 100, 100, 40, 20, 30);
    const p2 = makeRectPart('p2', 200, 100, 40, 20, 0);
    const parts = [p1, p2];
    const bounds = getSelectionBounds(parts, ['p1', 'p2'])!;

    // Uniform 2x scale
    const uniformRes = scaleSelectedPartsAroundCenter(
      parts,
      ['p1', 'p2'],
      bounds.width * 2,
      bounds.height * 2,
      30,
      1150,
      550,
    );
    assert.ok(uniformRes.parts);
    const uniformBounds = getSelectionBounds(uniformRes.parts, ['p1', 'p2'])!;
    assert.ok(Math.abs(uniformBounds.width - bounds.width * 2) < 0.05);
    assert.ok(Math.abs(uniformBounds.height - bounds.height * 2) < 0.05);
    assert.equal(uniformRes.parts[0].transform.rotationDeg, 30);

    // Non-uniform scale (2x X, 1.5x Y) bakes rotated geometry accurately
    const nonUniformRes = scaleSelectedPartsAroundCenter(
      parts,
      ['p1', 'p2'],
      bounds.width * 2,
      bounds.height * 1.5,
      30,
      1150,
      550,
    );
    assert.ok(nonUniformRes.parts);
    const nonUniformBounds = getSelectionBounds(nonUniformRes.parts, ['p1', 'p2'])!;
    assert.ok(Math.abs(nonUniformBounds.width - bounds.width * 2) < 0.05);
    assert.ok(Math.abs(nonUniformBounds.height - bounds.height * 1.5) < 0.05);

    // Oversize rejected
    const tooBig = scaleSelectedPartsAroundCenter(parts, ['p1', 'p2'], 2000, 100, 30, 1150, 550);
    assert.equal(tooBig.parts, null);
    assert.ok(tooBig.error?.includes('exceeds'));
  });

  it('detects marquee intersection for enclosed, overlapping, and edge-crossing rectangles', () => {
    const part = makeRectPart('p1', 100, 100, 60, 40); // world [70..130] x [80..120]
    const pts = getWorldPoints(part);
    const bb = getBoundingBox(pts);

    // Enclosed inside box
    assert.equal(doesMarqueeIntersectPart(pts, bb, 50, 50, 150, 150), true);
    // Box completely inside part
    assert.equal(doesMarqueeIntersectPart(pts, bb, 90, 95, 110, 105), true);
    // Crosses edges without any vertex inside
    assert.equal(doesMarqueeIntersectPart(pts, bb, 60, 95, 140, 105), true);
    // Disjoint
    assert.equal(doesMarqueeIntersectPart(pts, bb, 140, 80, 180, 120), false);
  });
});
