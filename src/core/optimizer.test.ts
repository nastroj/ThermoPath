import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_MACHINE_SETTINGS, type MachineSettings } from '../types/cad';
import {
  createPartContour,
  dist,
  getBoundingBox,
  getPartCenterOfGravity,
  getWorldHoles,
  getWorldPoints,
  isPointInPolygon,
  segmentsIntersect,
  signedPolygonArea,
} from './geometry';
import { autoOptimizeParts, computeToolpath, validateLayoutAndToolpath } from './optimizer';
import { SAMPLE_SETS } from './samples';

function makeSettings(patch: Partial<MachineSettings>): MachineSettings {
  return {
    ...DEFAULT_MACHINE_SETTINGS,
    ...patch,
  };
}

function regularHexagon(cx: number, cy: number, radius: number) {
  const pts = [];
  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI) / 3;
    pts.push({ x: cx + Math.cos(a) * radius, y: cy + Math.sin(a) * radius });
  }
  return createPartContour({
    id: 'hex',
    name: 'Hex',
    source: 'Sample',
    rawPoints: pts,
    order: 0,
    minCornerAngleDeg: 28,
  });
}

function rectangle(cx: number, cy: number, width: number, height: number) {
  const hw = width * 0.5;
  const hh = height * 0.5;
  return createPartContour({
    id: 'rect',
    name: 'Rect',
    source: 'Sample',
    rawPoints: [
      { x: cx - hw, y: cy - hh },
      { x: cx + hw, y: cy - hh },
      { x: cx + hw, y: cy + hh },
      { x: cx - hw, y: cy + hh },
    ],
    order: 0,
    minCornerAngleDeg: 28,
  });
}

function lShape(cx: number, cy: number) {
  return createPartContour({
    id: 'lshape',
    name: 'L-Shape',
    source: 'Sample',
    rawPoints: [
      { x: cx - 50, y: cy - 50 },
      { x: cx + 50, y: cy - 50 },
      { x: cx + 50, y: cy - 10 },
      { x: cx - 10, y: cy - 10 },
      { x: cx - 10, y: cy + 50 },
      { x: cx - 50, y: cy + 50 },
    ],
    order: 0,
    minCornerAngleDeg: 28,
  });
}

test('cornerLoopMode filters sharp vs flat vs all angles properly', () => {
  const rect = rectangle(200, 300, 100, 80);
  const hex = regularHexagon(200, 300, 70);

  // Off -> no loop segments
  const rectNone = computeToolpath([rect], makeSettings({ cornerLoopMode: 'none' }));
  assert.equal(rectNone.segments.filter((s) => s.kind === 'loop').length, 0);

  // Rectangle (90° corners -> sharp): all=3, sharp=3, flat=0
  const rectAll = computeToolpath([rect], makeSettings({ cornerLoopMode: 'all' }));
  const rectSharp = computeToolpath([rect], makeSettings({ cornerLoopMode: 'sharp' }));
  const rectFlat = computeToolpath([rect], makeSettings({ cornerLoopMode: 'flat' }));
  assert.equal(rectAll.segments.filter((s) => s.kind === 'loop').length, 3);
  assert.equal(rectSharp.segments.filter((s) => s.kind === 'loop').length, 3);
  assert.equal(rectFlat.segments.filter((s) => s.kind === 'loop').length, 0);

  // Hexagon (120° interior corners -> flat): all=5, sharp=0, flat=5
  const hexAll = computeToolpath([hex], makeSettings({ cornerLoopMode: 'all' }));
  const hexSharp = computeToolpath([hex], makeSettings({ cornerLoopMode: 'sharp' }));
  const hexFlat = computeToolpath([hex], makeSettings({ cornerLoopMode: 'flat' }));
  assert.equal(hexAll.segments.filter((s) => s.kind === 'loop').length, 5);
  assert.equal(hexSharp.segments.filter((s) => s.kind === 'loop').length, 0);
  assert.equal(hexFlat.segments.filter((s) => s.kind === 'loop').length, 5);
});

test('corner loops only appear on convex corners in the waste and pass validation in both cut modes', () => {
  const shape = lShape(220, 280);
  const worldPoly = getWorldPoints(shape);
  const concaveCorner = { x: 220 - 10, y: 280 - 10 };

  for (const cutStrategy of ['single_corner', 'split_pass'] as const) {
    const settings = makeSettings({
      cutStrategy,
      cornerLoopMode: 'all',
      cornerLoopSizeMm: 3,
    });
    const tp = computeToolpath([shape], settings);
    const loops = tp.segments.filter((s) => s.kind === 'loop');
    assert.ok(loops.length >= 3, `expected corner loops in ${cutStrategy} mode`);

    // Every loop interior point must lie outside the solid part (in the waste) and never at the concave corner
    for (const seg of loops) {
      assert.ok(dist(seg.points[0], concaveCorner) > 1, 'must not place waste loop at concave corner');
      assert.ok(dist(seg.points[0], seg.points[seg.points.length - 1]) < 1e-4, 'loop must close back to corner');
      for (let i = 1; i < seg.points.length - 1; i++) {
        assert.equal(isPointInPolygon(seg.points[i], worldPoly), false, 'loop point must stay in waste');
      }
    }

    // Continuous polyline with zero breaks
    for (let i = 1; i < tp.segments.length; i++) {
      const prevEnd = tp.segments[i - 1].points[tp.segments[i - 1].points.length - 1];
      const currStart = tp.segments[i].points[0];
      assert.ok(dist(prevEnd, currStart) < 1e-3, 'toolpath segments must stay continuous');
    }

    const validation = validateLayoutAndToolpath([shape], tp, settings);
    assert.equal(validation.isValid, true, `expected valid toolpath in ${cutStrategy} mode`);
  }
});

test('prefers highest corner on part for top-edge-last precision', () => {
  const rect = rectangle(200, 150, 100, 180);
  const tp = computeToolpath([rect], makeSettings({ startEdge: 'bottom-left' }));
  // Top edge of rect is at y = 240; entry point must be at y = 240 even when starting from bottom-left
  assert.ok(Math.abs(tp.partReports[0].entryPoint.y - 240) < 1e-3);
});

test('all letter samples are 430 mm tall with valid geometry and toolpaths', () => {
  const hasSelfIntersection = (pts: { x: number; y: number }[]) => {
    const n = pts.length;
    for (let i = 0; i < n; i++) {
      const a1 = pts[i];
      const a2 = pts[(i + 1) % n];
      for (let j = i + 2; j < n; j++) {
        if (i === 0 && j === n - 1) continue;
        if (segmentsIntersect(a1, a2, pts[j], pts[(j + 1) % n], true)) {
          return true;
        }
      }
    }
    return false;
  };

  for (const sample of SAMPLE_SETS) {
    const parts = sample.buildParts(DEFAULT_MACHINE_SETTINGS.minCornerAngleDeg);
    assert.equal(parts.length, sample.partCount, `${sample.id} partCount mismatch`);

    let totalHoles = 0;
    for (const part of parts) {
      const wPts = getWorldPoints(part);
      const bb = getBoundingBox(wPts);
      assert.ok(signedPolygonArea(wPts) > 0, `${part.name} must be CCW`);
      assert.equal(hasSelfIntersection(wPts), false, `${part.name} must not self-intersect`);

      if (part.name.startsWith('Letter ')) {
        const ch = part.name.replace('Letter ', '').charAt(0);
        const rot90 = Math.abs(part.transform.rotationDeg % 180) === 90;
        const measuredSpan = rot90 ? bb.width : bb.height;
        const expectedSpan =
          ch === 'J'
            ? 556.5
            : ch === 'Q'
              ? 539.0
              : ch === 'O'
                ? 442.6
                : ['C', 'G', 'S'].includes(ch)
                  ? 442.0
                  : ch === 'U'
                    ? 436.0
                    : ch === 'A'
                      ? 431.8
                      : 430;
        assert.ok(
          Math.abs(measuredSpan - expectedSpan) < 1.0,
          `${sample.id} / ${part.name} height should be ~${expectedSpan} mm, got ${measuredSpan.toFixed(2)}`,
        );
      }

      const holes = getWorldHoles(part);
      totalHoles += holes.length;
      for (const h of holes) {
        assert.equal(hasSelfIntersection(h), false, `${part.name} hole must not self-intersect`);
        for (const hp of h) {
          assert.equal(isPointInPolygon(hp, wPts), true, `${part.name} hole vertex must lie inside outer contour`);
        }
      }
    }
    assert.equal(totalHoles, sample.holeCount ?? 0, `${sample.id} holeCount mismatch`);

    const settings = makeSettings({
      bedWidth: sample.bedPreset.width,
      bedHeight: sample.bedPreset.height,
    });
    const rawTp = computeToolpath(parts, settings);
    const rawValidation = validateLayoutAndToolpath(parts, rawTp, settings);
    assert.equal(rawValidation.isValid, true, `${sample.id} raw layout must be valid`);

    if (sample.id.startsWith('letters_') || sample.id.startsWith('repeated_') || sample.id === 'signage') {
      const opt = autoOptimizeParts(parts, settings);
      const optTp = computeToolpath(opt.parts, settings);
      const optValidation = validateLayoutAndToolpath(opt.parts, optTp, settings);
      assert.equal(optValidation.isValid, true, `${sample.id} optimized layout must be valid`);
    }
  }
});

test('getPartCenterOfGravity computes exact area centroid and subtracts inner holes', () => {
  // L-shape: union of left column [-50,-10]x[-50,50] (area 4000, center (-30,0))
  // and bottom right wing [-10,50]x[-50,-10] (area 2400, center (20,-30))
  // Combined CoG shifted from bounding-box center (200, 200):
  // x = 200 + (4000*(-30) + 2400*20)/6400 = 200 - 11.25 = 188.75
  // y = 200 + (4000*0 + 2400*(-30))/6400 = 200 - 11.25 = 188.75
  const shape = lShape(200, 200);
  const lCog = getPartCenterOfGravity(shape);
  assert.ok(Math.abs(lCog.x - 188.75) < 1e-3, `expected CoG x=188.75, got ${lCog.x}`);
  assert.ok(Math.abs(lCog.y - 188.75) < 1e-3, `expected CoG y=188.75, got ${lCog.y}`);

  // 100x100 square centered at (300, 300) with a 40x40 hole shifted right to x in [310, 350]?
  // Keep hole strictly inside: [305, 345] x [280, 320] (center (325, 300), area 1600 vs outer 10000)
  // Expected CoG x = (10000*300 - 1600*325) / 8400 = 2480000 / 8400 = 295.238
  const holed = createPartContour({
    id: 'holed-sq',
    name: 'Holed',
    source: 'Sample',
    rawPoints: [
      { x: 250, y: 250 },
      { x: 350, y: 250 },
      { x: 350, y: 350 },
      { x: 250, y: 350 },
    ],
    rawHoles: [
      [
        { x: 305, y: 280 },
        { x: 345, y: 280 },
        { x: 345, y: 320 },
        { x: 305, y: 320 },
      ],
    ],
    order: 0,
    minCornerAngleDeg: 28,
  });
  const hCog = getPartCenterOfGravity(holed);
  assert.ok(Math.abs(hCog.x - 2480000 / 8400) < 1e-2, `expected CoG x~295.24, got ${hCog.x}`);
  assert.ok(Math.abs(hCog.y - 300) < 1e-2, `expected CoG y=300, got ${hCog.y}`);
});

test('autoOptimizeParts aligns CoG underneath the finish point when balanceGravityRotation is enabled', () => {
  const shape = lShape(300, 260);
  const balancedSettings = makeSettings({
    rotationMode: 'free',
    balanceGravityRotation: true,
    startEdge: 'top-left',
  });
  const opt = autoOptimizeParts([shape], balancedSettings);
  const tp = computeToolpath(opt.parts, balancedSettings);
  const report = tp.partReports[0];
  const cog = report.centerOfGravity;
  const finish = report.entryPoint;

  assert.ok(
    Math.abs(cog.x - finish.x) < 12,
    `expected balanced CoG close to plumb under finish corner, got |ΔX|=${Math.abs(cog.x - finish.x).toFixed(2)}`,
  );
  assert.ok(
    cog.y <= finish.y + 1e-3,
    `expected CoG below finish corner (cog.y=${cog.y.toFixed(1)}, finish.y=${finish.y.toFixed(1)})`,
  );

  // Locked rotation must preserve the exact user angle even when balanceGravityRotation is enabled
  const lockedSettings = makeSettings({
    rotationMode: 'locked',
    balanceGravityRotation: true,
  });
  const lockedOpt = autoOptimizeParts([shape], lockedSettings);
  assert.equal(lockedOpt.parts[0].transform.rotationDeg, shape.transform.rotationDeg);
});


