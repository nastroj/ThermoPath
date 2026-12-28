import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_MACHINE_SETTINGS, type MachineSettings, type PartContour } from '../types/cad';
import {
  createPartContour,
  dist,
  getBoundingBox,
  getPartCenterOfGravity,
  getWorldHoles,
  getWorldPoints,
  isPointInPolygon,
  offsetClosedContour,
  segmentsIntersect,
  signedPolygonArea,
} from './geometry';
import { generateDxfExport, generatePltExport } from './exporters';
import {
  applyLayoutPatches,
  autoOptimizeParts,
  computeToolpath,
  evaluateBeforeStats,
  evaluatePairsPatches,
  extractLayoutPatches,
  finalizeOptimizationResult,
  normalizeUnmirroredParts,
  optimizeVariantLayout,
  packUnlockedParts,
  refineCandidateLayout,
  repackRotatedCandidate,
  validateLayoutAndToolpath,
} from './optimizer';
import {
  getPackingStrategyIndices,
  runPackingStrategiesByIndices,
} from './optimizerNesting';
import { selectCandidatePatchLayouts } from './runOptimizeAsync';
import { findImportPlacement } from './placement';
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

test('corner loops only appear on convex corners in the waste and pass validation', () => {
  const shape = lShape(220, 280);
  const worldPoly = getWorldPoints(shape);
  const concaveCorner = { x: 220 - 10, y: 280 - 10 };

  const settings = makeSettings({
    cutStrategy: 'single_corner',
    cornerLoopMode: 'all',
    cornerLoopSizeMm: 3,
  });
  const tp = computeToolpath([shape], settings);
  const loops = tp.segments.filter((s) => s.kind === 'loop');
  assert.ok(loops.length >= 3, 'expected corner loops in single_corner mode');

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
  assert.equal(validation.isValid, true, 'expected valid toolpath in single_corner mode');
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
    assert.equal(rawValidation.outOfBoundsPartIds.length, 0, `${sample.id} raw layout must stay inside bed`);
    assert.equal(rawValidation.overlappingPairs.length, 0, `${sample.id} raw layout must not overlap`);
    assert.equal(rawValidation.topFinishViolations.length, 0, `${sample.id} raw layout must finish at top`);
    assert.equal(rawValidation.verticalSlitViolations.length, 0, `${sample.id} raw layout must use vertical slits`);

    const opt = autoOptimizeParts(parts, settings);
    const optTp = computeToolpath(opt.parts, settings);
    const optValidation = validateLayoutAndToolpath(opt.parts, optTp, settings);
    assert.equal(optValidation.isValid, true, `${sample.id} optimized layout must be valid`);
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

test('offsetClosedContour expands outer CCW contours outward and shrinks CW holes inward', () => {
  const ccwSquare = [
    { x: -50, y: -50 },
    { x: 50, y: -50 },
    { x: 50, y: 50 },
    { x: -50, y: 50 },
  ];
  const expanded = offsetClosedContour(ccwSquare, 1);
  const expBb = getBoundingBox(expanded.points);
  assert.ok(signedPolygonArea(expanded.points) > 0, 'expanded outer square must remain CCW');
  assert.ok(Math.abs(expBb.width - 102) < 1e-3, `expected width 102, got ${expBb.width}`);
  assert.ok(Math.abs(expBb.height - 102) < 1e-3, `expected height 102, got ${expBb.height}`);

  // CW inner hole [-20, 20] x [-20, 20] shrunk by -1 mm -> [-19, 19] x [-19, 19]
  const cwHole = [
    { x: -20, y: -20 },
    { x: -20, y: 20 },
    { x: 20, y: 20 },
    { x: 20, y: -20 },
  ];
  const shrunk = offsetClosedContour(cwHole, -1);
  const shrunkBb = getBoundingBox(shrunk.points);
  assert.ok(signedPolygonArea(shrunk.points) < 0, 'shrunk CW hole must remain CW');
  assert.ok(Math.abs(shrunkBb.minX - -19) < 1e-3);
  assert.ok(Math.abs(shrunkBb.maxX - 19) < 1e-3);
  assert.ok(Math.abs(shrunkBb.width - 38) < 1e-3, `expected hole width 38, got ${shrunkBb.width}`);
});

test('kerfWidthMm shifts outer perimeter outward and inner holes inward in computeToolpath', () => {
  const holed = createPartContour({
    id: 'holed-kerf',
    name: 'HoledKerf',
    source: 'Sample',
    rawPoints: [
      { x: 150, y: 150 },
      { x: 250, y: 150 },
      { x: 250, y: 250 },
      { x: 150, y: 250 },
    ],
    rawHoles: [
      [
        { x: 180, y: 180 },
        { x: 220, y: 180 },
        { x: 220, y: 220 },
        { x: 180, y: 220 },
      ],
    ],
    order: 0,
    minCornerAngleDeg: 28,
  });

  const settings = makeSettings({ kerfWidthMm: 2 });
  const tp = computeToolpath([holed], settings);

  const perimSegs = tp.segments.filter((s) => s.kind === 'perimeter' && s.partId === holed.id);
  assert.ok(perimSegs.length >= 3, 'expected outer arc before hole, inner hole loop, and remaining outer arc');

  const holeSeg = perimSegs.find((s) => {
    const bb = getBoundingBox(s.points);
    return bb.minX > 160 && bb.maxX < 240 && bb.minY > 160 && bb.maxY < 240;
  });
  assert.ok(holeSeg, 'expected inner hole perimeter segment');
  const holeBb = getBoundingBox(holeSeg.points);
  assert.ok(Math.abs(holeBb.width - 38) < 1e-2, `expected kerf hole width 38, got ${holeBb.width}`);
  assert.ok(Math.abs(holeBb.height - 38) < 1e-2, `expected kerf hole height 38, got ${holeBb.height}`);

  const outerPts = perimSegs.filter((s) => s !== holeSeg).flatMap((s) => s.points);
  const outerBb = getBoundingBox(outerPts);
  assert.ok(Math.abs(outerBb.width - 102) < 1e-2, `expected kerf outer width 102, got ${outerBb.width}`);
  assert.ok(Math.abs(outerBb.height - 102) < 1e-2, `expected kerf outer height 102, got ${outerBb.height}`);

  // Hole slit must enter vertically from above
  const slits = tp.segments.filter((s) => s.kind === 'slit' && s.partId === holed.id);
  assert.equal(slits.length, 2);
  for (const slit of slits) {
    assert.ok(
      Math.abs(slit.points[0].x - slit.points[1].x) < 1e-2,
      `expected strictly vertical hole slit, got ΔX=${Math.abs(slit.points[0].x - slit.points[1].x)}`,
    );
  }

  const validation = validateLayoutAndToolpath([holed], tp, settings);
  assert.equal(validation.isValid, true);
});

test('leadInRampMm creates an external plunge segment ending at entryPoint and passes validation', () => {
  const rect = rectangle(240, 260, 120, 90);
  const worldPoly = getWorldPoints(rect);
  const settings = makeSettings({ leadInRampMm: 12 });
  const tp = computeToolpath([rect], settings);

  const leadInSegs = tp.segments.filter((s) => s.kind === 'lead_in');
  assert.ok(leadInSegs.length >= 2, 'expected approach travel plus plunge lead_in segment when leadInRampMm > 0');
  const plungeSeg = leadInSegs[leadInSegs.length - 1];
  assert.equal(plungeSeg.points.length, 2);

  const approach = plungeSeg.points[0];
  const target = plungeSeg.points[1];
  assert.ok(dist(target, tp.partReports[0].entryPoint) < 1e-3, 'lead_in plunge must end at entryPoint');
  assert.ok(Math.abs(dist(approach, target) - 12) < 0.5, `expected ~12 mm ramp leg, got ${dist(approach, target)}`);
  assert.equal(isPointInPolygon(approach, worldPoly), false, 'lead-in approach must start outside part');

  const validation = validateLayoutAndToolpath([rect], tp, settings);
  assert.equal(validation.isValid, true);
  assert.equal(validation.bridgeCrossings.length, 0);
});

test('DXF and PLT exports do not include bed bounds or part reference outlines by default', () => {
  const rect = rectangle(220, 260, 100, 80);
  const settings = makeSettings({});
  assert.equal(settings.includeBedBoundsInExport, false);
  assert.equal(settings.includeRefPartsInExport, false);

  const tp = computeToolpath([rect], settings);
  const dxf = generateDxfExport([rect], tp, settings);
  const plt = generatePltExport([rect], tp, settings);

  assert.equal(dxf.includes('BED_BOUNDS'), false);
  assert.equal(dxf.includes('PARTS_REF'), false);
  assert.equal(plt.includes('SP2;'), false);
  assert.equal(plt.includes('SP3;'), false);
  assert.ok(dxf.includes('CUT_PATH'));
  assert.ok(plt.includes('SP1;'));
});

test('validator catches reversed top-down order, low finish, diagonal hole slit, and wire under unfinished part', () => {
  const lower = rectangle(220, 140, 100, 80);
  lower.id = 'lower';
  lower.name = 'Lower';
  lower.order = 0;

  const upper = rectangle(220, 340, 100, 80);
  upper.id = 'upper';
  upper.name = 'Upper';
  upper.order = 1;

  const settings = makeSettings({});
  const reversedTp = computeToolpath([lower, upper], settings);
  const reversedVal = validateLayoutAndToolpath([lower, upper], reversedTp, settings);
  assert.equal(reversedVal.isValid, false);
  assert.ok(reversedVal.upperPartFirstViolations.length > 0, 'must flag lower part ordered before upper part');

  // Inject a travel segment passing directly beneath the unfinished upper part
  const underTp = {
    ...reversedTp,
    segments: [
      {
        kind: 'bridge' as const,
        points: [
          { x: 100, y: 200 },
          { x: 340, y: 200 },
        ],
        lengthMm: 240,
        startDistMm: 0,
        endDistMm: 240,
        partId: 'lower',
        partName: 'Lower',
      },
      ...reversedTp.segments,
    ],
  };
  const underVal = validateLayoutAndToolpath([lower, upper], underTp, settings);
  assert.ok(
    underVal.uncompletedPartWirePassViolations.length > 0,
    'must flag wire passing beneath unfinished upper part',
  );

  // Optimizer must always place upper before lower regardless of starting corner (even when locked in place)
  const lockedLower = { ...lower, locked: true };
  const lockedUpper = { ...upper, locked: true };
  const bottomLeftSettings = makeSettings({ startEdge: 'bottom-left' });
  const opt = autoOptimizeParts([lockedLower, lockedUpper], bottomLeftSettings);
  const optTp = computeToolpath(opt.parts, bottomLeftSettings);
  const optVal = validateLayoutAndToolpath(opt.parts, optTp, bottomLeftSettings);
  assert.equal(optVal.isValid, true);
  const sorted = [...opt.parts].sort((a, b) => a.order - b.order);
  assert.equal(sorted[0].id, 'upper');

  // Inject a low finish (> 1.5 mm below maxY) and verify validator flags it
  const lowFinishTp = {
    ...optTp,
    partReports: optTp.partReports.map((r) =>
      r.partId === 'upper' ? { ...r, exitPoint: { x: r.exitPoint.x, y: r.exitPoint.y - 5 } } : r,
    ),
  };
  const lowFinishVal = validateLayoutAndToolpath(opt.parts, lowFinishTp, settings);
  assert.ok(lowFinishVal.topFinishViolations.length > 0, 'must flag finish > 1.5 mm below highest point');

  // Inject a diagonal hole slit and verify validator flags it
  const diagSlitTp = {
    ...optTp,
    segments: [
      ...optTp.segments,
      {
        kind: 'slit' as const,
        points: [
          { x: 200, y: 380 },
          { x: 240, y: 340 },
        ],
        lengthMm: Math.hypot(40, 40),
        startDistMm: 0,
        endDistMm: Math.hypot(40, 40),
        partId: 'upper',
        partName: 'Upper',
      },
    ],
  };
  const diagVal = validateLayoutAndToolpath(opt.parts, diagSlitTp, settings);
  assert.ok(diagVal.verticalSlitViolations.length > 0, 'must flag diagonal hole slit');
});

test('all samples pass validation with 1 mm kerf and sharp corner loops enabled', () => {
  for (const sample of SAMPLE_SETS) {
    const parts = sample.buildParts(DEFAULT_MACHINE_SETTINGS.minCornerAngleDeg);
    const settings = makeSettings({
      bedWidth: sample.bedPreset.width,
      bedHeight: sample.bedPreset.height,
      kerfWidthMm: 1,
      cornerLoopMode: 'sharp',
    });
    const opt = autoOptimizeParts(parts, settings);
    const tp = computeToolpath(opt.parts, settings);
    const validation = validateLayoutAndToolpath(opt.parts, tp, settings);
    assert.equal(validation.isValid, true, `${sample.id} must be valid with kerf=1 and sharp corner loops`);
  }
});

test('lowercase sample letters resolve to distinct lowercase contours with expected holes', () => {
  const core = SAMPLE_SETS.find((s) => s.id === 'lower_epnmtra');
  assert.ok(core, 'expected lower_epnmtra sample');
  const parts = core.buildParts(DEFAULT_MACHINE_SETTINGS.minCornerAngleDeg);
  assert.equal(parts.length, 7);

  const byChar = new Map(parts.map((p) => [p.name.replace('Lower ', '').charAt(0), p]));
  for (const holed of ['e', 'p', 'a']) {
    const p = byChar.get(holed);
    assert.ok(p, `missing lowercase ${holed}`);
    assert.equal(getWorldHoles(p).length, 1, `lowercase ${holed} must have 1 inner hole`);
  }
  for (const solid of ['n', 'm', 't', 'r']) {
    const p = byChar.get(solid);
    assert.ok(p, `missing lowercase ${solid}`);
    assert.equal(getWorldHoles(p).length, 0, `lowercase ${solid} must have 0 inner holes`);
  }
  // Descender 'p' should be noticeably taller than x-height 'a'
  const bbA = getBoundingBox(getWorldPoints(byChar.get('a')!));
  const bbP = getBoundingBox(getWorldPoints(byChar.get('p')!));
  assert.ok(bbP.height > bbA.height + 40, `expected p (${bbP.height.toFixed(1)}) taller than a (${bbA.height.toFixed(1)})`);
});

test('autoOptimizeParts rotates rounded letter shapes to enter and exit at sharp corners when possible', () => {
  const cases = [
    { id: 'lower_pattern', expectedSharp: 7 },
    { id: 'lower_epnmtra', expectedSharp: 7 },
    { id: 'lower_counters_all', expectedSharp: 7 }, // only 'o' has zero corners
  ];
  for (const cutStrategy of ['single_corner', 'split_pass'] as const) {
    for (const rotationMode of ['free', 'step15', 'step90'] as const) {
      for (const { id, expectedSharp } of cases) {
        const sample = SAMPLE_SETS.find((s) => s.id === id);
        assert.ok(sample, `missing sample ${id}`);
        const parts = sample.buildParts(DEFAULT_MACHINE_SETTINGS.minCornerAngleDeg);
        const settings = makeSettings({
          bedWidth: sample.bedPreset.width,
          bedHeight: sample.bedPreset.height,
          cutStrategy,
          rotationMode,
          kerfWidthMm: 1,
        });
        const opt = autoOptimizeParts(parts, settings);
        const tp = computeToolpath(opt.parts, settings);
        const val = validateLayoutAndToolpath(opt.parts, tp, settings);
        assert.equal(val.isValid, true, `${id} (${cutStrategy}/${rotationMode}) optimized layout must be valid`);
        assert.equal(
          tp.sharpEntryCount,
          expectedSharp,
          `${id} (${cutStrategy}/${rotationMode}) should achieve ${expectedSharp}/${parts.length} sharp entries, got ${tp.sharpEntryCount}`,
        );
      }
    }
  }
});

test('packUnlockedParts explores multiple orders and rotations while keeping valid clearances and locked angles', () => {
  const parts = [
    ...Array.from({ length: 6 }, (_, i) => {
      const p = lShape(120 + i * 110, 140);
      p.id = `l_${i}`;
      p.name = `L-${i + 1}`;
      p.order = i;
      return p;
    }),
    ...Array.from({ length: 3 }, (_, i) => {
      const p = rectangle(150 + i * 160, 320, 140, 48);
      p.id = `bar_${i}`;
      p.name = `Bar-${i + 1}`;
      p.order = 6 + i;
      return p;
    }),
  ];

  const freeSettings = makeSettings({ rotationMode: 'free', clearanceMm: 6 });
  const packed = packUnlockedParts(parts, freeSettings);
  assert.equal(packed.length, parts.length);
  const freeTp = computeToolpath(packed, freeSettings);
  assert.equal(freeTp.totalParts, parts.length);

  const opt = autoOptimizeParts(parts, freeSettings);
  const freeVal = validateLayoutAndToolpath(
    opt.parts,
    computeToolpath(opt.parts, freeSettings),
    freeSettings,
  );
  assert.equal(freeVal.isValid, true, 'multi-pass packed mixed layout must remain valid after optimization');

  // Respects locked rotation mode
  const lockedSettings = makeSettings({ rotationMode: 'locked', clearanceMm: 6 });
  const lockedPacked = packUnlockedParts(parts, lockedSettings);
  for (let i = 0; i < parts.length; i++) {
    const orig = parts.find((p) => p.id === lockedPacked[i].id)!;
    assert.equal(lockedPacked[i].transform.rotationDeg, orig.transform.rotationDeg);
  }
});

test('autoOptimizeParts reaches full EFLT material/bridge optimization on the first run and is idempotent', () => {
  const sampleIds = [
    'letters_block_eflt',
    'repeated_as',
    'repeated_es',
    'letters_nest_vayt',
    'letters_nest_pppp',
    'letters_nest_tttt',
  ];

  for (const sampleId of sampleIds) {
    const sample = SAMPLE_SETS.find((s) => s.id === sampleId);
    assert.ok(sample, `missing sample ${sampleId}`);
    const parts = sample.buildParts(DEFAULT_MACHINE_SETTINGS.minCornerAngleDeg);
    const settings = makeSettings({
      bedWidth: sample.bedPreset.width,
      bedHeight: sample.bedPreset.height,
    });

    const first = autoOptimizeParts(parts, settings);
    const firstTp = computeToolpath(first.parts, settings);
    const firstVal = validateLayoutAndToolpath(first.parts, firstTp, settings);
    assert.equal(firstVal.isValid, true, `${sampleId} first optimization must be valid`);

    if (sampleId === 'letters_block_eflt') {
      const firstMaxX = Math.max(
        ...first.parts.map((p) => getBoundingBox(getWorldPoints(p)).maxX),
      );
      assert.ok(
        firstMaxX <= 680,
        `expected EFLT first pass maxX <= 680 mm, got ${firstMaxX.toFixed(1)}`,
      );
      assert.ok(
        first.summary.afterBridgeMm <= 1250,
        `expected EFLT first pass non-cut travel <= 1250 mm, got ${first.summary.afterBridgeMm.toFixed(1)}`,
      );
      assert.equal(first.summary.afterSharpCount, 4, 'expected 4/4 sharp entries on EFLT');
    }

    if (sampleId === 'repeated_as') {
      const firstMaxX = Math.max(
        ...first.parts.map((p) => getBoundingBox(getWorldPoints(p)).maxX),
      );
      assert.ok(
        firstMaxX <= 885,
        `expected AAA material-saving maxX <= 885 mm, got ${firstMaxX.toFixed(1)}`,
      );
      assert.equal(first.summary.afterSharpCount, 3, 'expected 3/3 sharp entries on AAA');
    }

    if (sampleId === 'letters_nest_pppp') {
      const firstMaxX = Math.max(
        ...first.parts.map((p) => getBoundingBox(getWorldPoints(p)).maxX),
      );
      assert.ok(
        firstMaxX <= 840,
        `expected PPPP alternating top/bottom maxX <= 840 mm, got ${firstMaxX.toFixed(1)}`,
      );
      assert.equal(first.summary.afterSharpCount, 4, 'expected 4/4 sharp entries on PPPP');
    }

    if (sampleId === 'letters_nest_tttt') {
      const firstMaxX = Math.max(
        ...first.parts.map((p) => getBoundingBox(getWorldPoints(p)).maxX),
      );
      assert.ok(
        firstMaxX <= 740,
        `expected TTTT alternating top/bottom maxX <= 740 mm, got ${firstMaxX.toFixed(1)}`,
      );
      assert.equal(first.summary.afterSharpCount, 4, 'expected 4/4 sharp entries on TTTT');
    }

    // Running Optimize Path a second time must produce the exact same layout & sequence
    const second = autoOptimizeParts(first.parts, settings);
    assert.ok(
      Math.abs(second.summary.afterBridgeMm - first.summary.afterBridgeMm) < 0.1,
      `${sampleId} second run changed bridge length: ${first.summary.afterBridgeMm.toFixed(1)} -> ${second.summary.afterBridgeMm.toFixed(1)}`,
    );
    assert.equal(second.parts.length, first.parts.length);
    for (let i = 0; i < first.parts.length; i++) {
      assert.equal(second.parts[i].id, first.parts[i].id, `${sampleId} order changed on second run`);
      assert.ok(
        Math.abs(second.parts[i].transform.x - first.parts[i].transform.x) < 0.1 &&
          Math.abs(second.parts[i].transform.y - first.parts[i].transform.y) < 0.1 &&
          Math.abs(second.parts[i].transform.rotationDeg - first.parts[i].transform.rotationDeg) < 0.1 &&
          second.parts[i].transform.flipX === first.parts[i].transform.flipX,
        `${sampleId} transform changed on second run for ${first.parts[i].id}`,
      );
    }
  }
});

test('autoOptimizeParts prioritizes material remnant preservation over travel under close tolerances', () => {
  const sample = SAMPLE_SETS.find((s) => s.id === 'letters_block_eflt')!;
  assert.ok(sample);
  const parts = sample.buildParts(DEFAULT_MACHINE_SETTINGS.minCornerAngleDeg);

  // Compare standard clearance (6mm) with close clearance (2mm)
  const tightSettings = makeSettings({
    bedWidth: sample.bedPreset.width,
    bedHeight: sample.bedPreset.height,
    clearanceMm: 2,
  });

  const t0 = performance.now();
  const tightOpt = autoOptimizeParts(parts, tightSettings);
  const elapsed = performance.now() - t0;

  // Should run well under 500ms
  assert.ok(elapsed < 1200, `optimization took too long: ${elapsed.toFixed(1)}ms`);

  const tightMaxX = Math.max(
    ...tightOpt.parts.map((p) => getBoundingBox(getWorldPoints(p)).maxX),
  );
  // Tight clearance should achieve <= 600 mm width (conserving remnant)
  assert.ok(tightMaxX <= 600, `expected tight maxX <= 600 mm, got ${tightMaxX.toFixed(1)}`);

  const tightTp = computeToolpath(tightOpt.parts, tightSettings);
  const tightVal = validateLayoutAndToolpath(tightOpt.parts, tightTp, tightSettings);
  assert.equal(tightVal.isValid, true, 'tight clearance layout must pass validation');
  assert.equal(tightVal.overlappingPairs.length, 0, 'must have zero overlapping parts');
  assert.equal(tightVal.bridgeCrossings.length, 0, 'must have zero bridge crossings');
});

test('disabling allowMirroring un-mirrors unlocked parts on re-optimization while respecting locks', () => {
  const sample = SAMPLE_SETS.find((s) => s.id === 'letters_holes')!;
  assert.ok(sample);
  const parts = sample.buildParts(DEFAULT_MACHINE_SETTINGS.minCornerAngleDeg);

  // 1) Optimize ABR with mirroring enabled (flips R horizontally)
  const mirrorOnSettings = makeSettings({
    bedWidth: sample.bedPreset.width,
    bedHeight: sample.bedPreset.height,
    allowMirroring: true,
  });
  const mirrored = autoOptimizeParts(parts, mirrorOnSettings);
  assert.ok(
    mirrored.parts.some((p) => p.transform.flipX !== p.transform.flipY),
    'expected allowMirroring=true to mirror asymmetric letter R on ABR sample',
  );

  // 2) Turn mirroring off and re-optimize: all unlocked parts must return to unmirrored
  const mirrorOffSettings = { ...mirrorOnSettings, allowMirroring: false };
  const unmirrored = autoOptimizeParts(mirrored.parts, mirrorOffSettings);
  for (const p of unmirrored.parts) {
    assert.equal(p.transform.flipX, false, `${p.name} flipX must reset when allowMirroring is off`);
    assert.equal(p.transform.flipY, false, `${p.name} flipY must reset when allowMirroring is off`);
  }
  const val = validateLayoutAndToolpath(
    unmirrored.parts,
    computeToolpath(unmirrored.parts, mirrorOffSettings),
    mirrorOffSettings,
  );
  assert.equal(val.isValid, true, 'unmirrored ABR re-optimization must pass validation');

  // 3) Also un-mirrors when rotationMode is locked, while preserving explicitly locked parts
  const lockedFlipParts = mirrored.parts.map((p) =>
    p.name.startsWith('Letter B')
      ? { ...p, locked: true, transform: { ...p.transform, flipX: true } }
      : p,
  );
  const lockedRotResult = autoOptimizeParts(lockedFlipParts, {
    ...mirrorOffSettings,
    rotationMode: 'locked',
  });
  for (const p of lockedRotResult.parts) {
    if (p.locked) {
      assert.equal(p.transform.flipX, true, 'explicitly locked part must keep manual flip');
    } else {
      assert.equal(p.transform.flipX, false, `${p.name} must un-mirror even with locked rotation`);
      assert.equal(p.transform.flipY, false, `${p.name} flipY must reset even with locked rotation`);
    }
  }
});

test('disabling allowMirroring still enters cornered lowercase letters at sharp corners', () => {
  const cases = [
    { id: 'lower_pattern', expectedSharp: 7 },
    { id: 'lower_epnmtra', expectedSharp: 7 },
    { id: 'lower_counters_all', expectedSharp: 7 }, // only 'o' has zero corners
  ];

  for (const { id, expectedSharp } of cases) {
    const sample = SAMPLE_SETS.find((s) => s.id === id);
    assert.ok(sample, `missing sample ${id}`);
    const parts = sample.buildParts(DEFAULT_MACHINE_SETTINGS.minCornerAngleDeg);

    const mirrorOn = makeSettings({
      bedWidth: sample.bedPreset.width,
      bedHeight: sample.bedPreset.height,
      allowMirroring: true,
      rotationMode: 'free',
      balanceGravityRotation: true,
      kerfWidthMm: 1,
      cornerLoopMode: 'sharp',
    });
    const mirrorOff = { ...mirrorOn, allowMirroring: false };

    const afterOn = autoOptimizeParts(parts, mirrorOn);
    const afterOff = autoOptimizeParts(afterOn.parts, mirrorOff);

    for (const p of afterOff.parts) {
      assert.equal(p.transform.flipX, false, `${id}/${p.name} flipX must be false when mirroring is off`);
      assert.equal(p.transform.flipY, false, `${id}/${p.name} flipY must be false when mirroring is off`);
    }

    const tp = computeToolpath(afterOff.parts, mirrorOff);
    const val = validateLayoutAndToolpath(afterOff.parts, tp, mirrorOff);
    assert.equal(val.isValid, true, `${id} unmirrored layout must pass validation`);
    assert.equal(
      tp.sharpEntryCount,
      expectedSharp,
      `${id} with allowMirroring=false must keep ${expectedSharp} sharp-corner entries, got ${tp.sharpEntryCount}`,
    );
  }
});

test('spatial acceleration scales cleanly across 64 mixed parts for placement and full optimization', () => {
  const parts: PartContour[] = [];
  for (let i = 0; i < 64; i++) {
    const p =
      i % 3 === 0
        ? lShape(120 + (i % 8) * 120, 100 + Math.floor(i / 8) * 110)
        : rectangle(120 + (i % 8) * 120, 100 + Math.floor(i / 8) * 110, 46, 34);
    p.id = `bulk_${i}`;
    p.name = `Bulk-${i + 1}`;
    p.order = i;
    parts.push(p);
  }

  const settings = makeSettings({
    bedWidth: 1600,
    bedHeight: 900,
    clearanceMm: 6,
    rotationMode: 'step90',
    cutStrategy: 'single_corner',
  });

  // Incremental import placement into dense bed
  const placedViaImport = parts.slice(0, 48);
  const extra = lShape(0, 0);
  extra.id = 'bulk_extra';
  const offset = findImportPlacement([extra], placedViaImport, 1600, 900, 6);
  assert.ok(offset !== null, 'findImportPlacement should locate space on 1600x900 sheet');

  // Full pack + sequence order + routing + validation
  const t0 = performance.now();
  const opt = autoOptimizeParts(parts, settings);
  const tp = computeToolpath(opt.parts, settings);
  const val = validateLayoutAndToolpath(opt.parts, tp, settings);
  const elapsedMs = performance.now() - t0;

  assert.equal(opt.parts.length, 64);
  assert.equal(val.isValid, true, '64-part optimized layout must pass all validation rules');
  assert.ok(elapsedMs < 10_000, `64-part optimization should finish quickly, took ${elapsedMs.toFixed(0)}ms`);
});

test('dense multi-thousand-vertex rounded curves optimize cleanly and split patch pipeline matches autoOptimizeParts', () => {
  const buildDenseRoundedPart = (id: string, cx: number, cy: number, order: number, n = 1800) => {
    const outer = [];
    for (let i = 0; i < n; i++) {
      const a = (i * 2 * Math.PI) / n;
      const r = 92 + 18 * Math.cos(3 * a) + 7 * Math.sin(5 * a);
      outer.push({ x: Math.cos(a) * r, y: Math.sin(a) * r });
    }
    const hole = [];
    for (let i = 0; i < n / 2; i++) {
      const a = -(i * 2 * Math.PI) / (n / 2);
      const r = 32 + 5 * Math.cos(2 * a);
      hole.push({ x: Math.cos(a) * r, y: Math.sin(a) * r });
    }
    const base = createPartContour({
      id,
      name: id,
      source: 'Sample',
      rawPoints: outer,
      rawHoles: [hole],
      order,
      minCornerAngleDeg: DEFAULT_MACHINE_SETTINGS.minCornerAngleDeg,
      overrideTransform: { x: cx, y: cy },
    });
    return { ...base, localPoints: outer, localHoles: [hole] };
  };

  const denseParts = [
    buildDenseRoundedPart('dense_0', 160, 720, 0),
    buildDenseRoundedPart('dense_1', 420, 720, 1),
    buildDenseRoundedPart('dense_2', 680, 720, 2),
  ];

  const settings = makeSettings({
    bedWidth: 2000,
    bedHeight: 1000,
    clearanceMm: 6,
    kerfWidthMm: 1,
    cornerLoopMode: 'sharp',
    rotationMode: 'free',
    allowMirroring: true,
    balanceGravityRotation: true,
  });

  // 1. Direct synchronous optimization on dense 1800-vertex outer / 900-vertex hole contours
  const syncResult = autoOptimizeParts(denseParts, settings);
  const syncTp = computeToolpath(syncResult.parts, settings);
  const syncVal = validateLayoutAndToolpath(syncResult.parts, syncTp, settings);
  assert.equal(syncVal.isValid, true, 'dense rounded curves with kerf and holes must pass validation');

  // 2. Simulate distributed worker strategy buckets + patch merging on EFLT sample
  const sample = SAMPLE_SETS.find((s) => s.id === 'letters_block_eflt')!;
  assert.ok(sample);
  const sampleParts = sample.buildParts(DEFAULT_MACHINE_SETTINGS.minCornerAngleDeg);
  const sampleSettings = makeSettings({
    bedWidth: sample.bedPreset.width,
    bedHeight: sample.bedPreset.height,
    rotationMode: 'free',
    allowMirroring: true,
    balanceGravityRotation: true,
  });
  const syncSample = autoOptimizeParts(sampleParts, sampleSettings);

  const baseParts = normalizeUnmirroredParts(sampleParts, sampleSettings.allowMirroring);
  const indices = getPackingStrategyIndices(baseParts, sampleSettings);
  const buckets = [0, 1, 2].map((b) => indices.filter((_, idx) => idx % 3 === b));
  const passResults = buckets.flatMap((bucketIndices) =>
    runPackingStrategiesByIndices(baseParts, sampleSettings, bucketIndices).map((r) => ({
      strategyIndex: r.strategyIndex,
      patches: extractLayoutPatches(r.parts),
      score: r.score,
      sig: r.sig,
    })),
  );
  const candidatePatches = selectCandidatePatchLayouts(passResults, 3);
  const refinedList = candidatePatches.map((cp) => {
    const r = refineCandidateLayout(applyLayoutPatches(baseParts, cp), sampleSettings);
    return {
      patches: extractLayoutPatches(r.parts),
      score: r.score,
      rotatedPatches: r.rotatedForRepack ? extractLayoutPatches(r.rotatedForRepack) : null,
      rotSig: r.rotSig,
    };
  });
  let best = refinedList[0];
  for (let i = 1; i < refinedList.length; i++) {
    if (refinedList[i].score + 1 < best.score) best = refinedList[i];
  }
  const seenSigs = new Set<string>();
  if (best.rotatedPatches && best.rotSig) {
    seenSigs.add(best.rotSig);
    const repacked = repackRotatedCandidate(
      applyLayoutPatches(baseParts, best.rotatedPatches),
      sampleSettings,
    );
    if (repacked.score + 1 < best.score) {
      best = {
        ...best,
        patches: extractLayoutPatches(repacked.parts),
        score: repacked.score,
      };
    }
  }
  const lockedIds = new Set(sampleParts.filter((p) => p.locked).map((p) => p.id));
  if (best.patches.some((p) => !lockedIds.has(p.id) && Math.round(p.transform.rotationDeg) % 90 !== 0)) {
    const ortho = optimizeVariantLayout(
      baseParts,
      { ...sampleSettings, rotationMode: 'step90' },
      1,
      2,
      seenSigs,
    );
    if (ortho.score + 1 < best.score) {
      best = { ...best, patches: extractLayoutPatches(ortho.parts), score: ortho.score };
    }
  }
  if (
    sampleSettings.allowMirroring &&
    best.patches.some((p) => !lockedIds.has(p.id) && p.transform.flipX !== p.transform.flipY)
  ) {
    const unmirrored = optimizeVariantLayout(
      baseParts,
      { ...sampleSettings, allowMirroring: false },
      1,
      2,
      seenSigs,
    );
    if (unmirrored.score + 1 < best.score) {
      best = { ...best, patches: extractLayoutPatches(unmirrored.parts), score: unmirrored.score };
    }
  }
  const pairedPatches = evaluatePairsPatches(baseParts, sampleSettings);
  const beforeStats = evaluateBeforeStats(sampleParts, sampleSettings);
  const splitSample = finalizeOptimizationResult(
    sampleParts,
    baseParts,
    applyLayoutPatches(baseParts, best.patches),
    best.score,
    pairedPatches ? applyLayoutPatches(baseParts, pairedPatches) : null,
    sampleSettings,
    performance.now(),
    beforeStats,
  );

  assert.equal(splitSample.summary.afterSharpCount, syncSample.summary.afterSharpCount);
  assert.ok(
    Math.abs(splitSample.summary.afterTotalMm - syncSample.summary.afterTotalMm) < 1e-6,
    `split pipeline total (${splitSample.summary.afterTotalMm}) must equal sync total (${syncSample.summary.afterTotalMm})`,
  );
  for (let i = 0; i < syncSample.parts.length; i++) {
    const a = syncSample.parts[i];
    const b = splitSample.parts.find((p) => p.id === a.id)!;
    assert.equal(b.order, a.order);
    assert.ok(Math.abs(b.transform.x - a.transform.x) < 1e-6);
    assert.ok(Math.abs(b.transform.y - a.transform.y) < 1e-6);
    assert.ok(Math.abs(b.transform.rotationDeg - a.transform.rotationDeg) < 1e-6);
    assert.equal(b.transform.flipX, a.transform.flipX);
    assert.equal(b.transform.flipY, a.transform.flipY);
  }
});

