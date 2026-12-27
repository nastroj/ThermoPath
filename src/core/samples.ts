import type { BoundingBox, PartContour, Point2D, SampleSet } from '../types/cad';
import {
  createPartContour,
  getBoundingBox,
  getWorldPoints,
  polygonsOverlapOrTooClose,
} from './geometry';
import { getNotoLetterContours } from './notoFont';

function starPoints(outerR: number, innerR: number, spikes = 5): Point2D[] {
  const pts: Point2D[] = [];
  for (let i = 0; i < spikes * 2; i++) {
    const r = i % 2 === 0 ? outerR : innerR;
    const a = (i * Math.PI) / spikes - Math.PI / 2;
    pts.push({ x: Math.cos(a) * r, y: Math.sin(a) * r });
  }
  return pts;
}

function arcPoints(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  startRad: number,
  endRad: number,
  segments: number,
): Point2D[] {
  const pts: Point2D[] = [];
  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    const a = startRad + (endRad - startRad) * t;
    pts.push({ x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry });
  }
  return pts;
}

function ellipsePoints(cx: number, cy: number, rx: number, ry: number, segments = 36): Point2D[] {
  const pts: Point2D[] = [];
  for (let i = 0; i < segments; i++) {
    const a = (i * 2 * Math.PI) / segments;
    pts.push({ x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry });
  }
  return pts;
}

function circlePoints(cx: number, cy: number, r: number, segments = 32): Point2D[] {
  return ellipsePoints(cx, cy, r, r, segments);
}

function roundedRectPoints(
  cx: number,
  cy: number,
  w: number,
  h: number,
  r: number,
  arcSegs = 7,
): Point2D[] {
  const cr = Math.min(r, w * 0.49, h * 0.49);
  const hw = w * 0.5;
  const hh = h * 0.5;
  return [
    ...arcPoints(cx + hw - cr, cy - hh + cr, cr, cr, -Math.PI / 2, 0, arcSegs),
    ...arcPoints(cx + hw - cr, cy + hh - cr, cr, cr, 0, Math.PI / 2, arcSegs),
    ...arcPoints(cx - hw + cr, cy + hh - cr, cr, cr, Math.PI / 2, Math.PI, arcSegs),
    ...arcPoints(cx - hw + cr, cy - hh + cr, cr, cr, Math.PI, Math.PI * 1.5, arcSegs),
  ];
}

function stadiumPoints(cx: number, cy: number, width: number, height: number, arcSegs = 14): Point2D[] {
  const r = height * 0.5;
  const halfStraight = Math.max(0, width * 0.5 - r);
  return [
    ...arcPoints(cx + halfStraight, cy, r, r, -Math.PI / 2, Math.PI / 2, arcSegs),
    ...arcPoints(cx - halfStraight, cy, r, r, Math.PI / 2, Math.PI * 1.5, arcSegs),
  ];
}

function roundedTrianglePoints(radius: number, filletR: number, arcSegs = 8): Point2D[] {
  const verts: Point2D[] = [0, 1, 2].map((i) => {
    const a = (i * 2 * Math.PI) / 3 + Math.PI / 2;
    return { x: Math.cos(a) * radius, y: Math.sin(a) * radius };
  });
  const pts: Point2D[] = [];
  for (let i = 0; i < 3; i++) {
    const prev = verts[(i + 2) % 3];
    const curr = verts[i];
    const next = verts[(i + 1) % 3];
    const toPrev = Math.atan2(prev.y - curr.y, prev.x - curr.x);
    const toNext = Math.atan2(next.y - curr.y, next.x - curr.x);
    const mid = Math.atan2(
      Math.sin(toPrev) + Math.sin(toNext),
      Math.cos(toPrev) + Math.cos(toNext),
    );
    const cx = curr.x + Math.cos(mid) * (filletR * 2);
    const cy = curr.y + Math.sin(mid) * (filletR * 2);
    const startA = (i * 2 * Math.PI) / 3 + Math.PI / 2 - Math.PI / 3;
    const endA = startA + (2 * Math.PI) / 3;
    pts.push(...arcPoints(cx, cy, filletR, filletR, startA, endA, arcSegs));
  }
  return pts;
}

function teardropPoints(length: number, bellyR: number, arcSegs = 22): Point2D[] {
  const cx = -length * 0.22;
  const tipX = cx + length * 0.72;
  const distToTip = tipX - cx;
  const tangentSin = Math.min(0.95, bellyR / distToTip);
  const tangentAngle = Math.asin(tangentSin);
  return [
    { x: tipX, y: 0 },
    ...arcPoints(cx, 0, bellyR, bellyR, Math.PI / 2 - tangentAngle, Math.PI * 1.5 + tangentAngle, arcSegs),
  ];
}

function makePart(
  id: string,
  name: string,
  pts: Point2D[],
  x: number,
  y: number,
  rotationDeg: number,
  order: number,
  minCornerAngleDeg: number,
  rawHoles?: Point2D[][],
): PartContour {
  return createPartContour({
    id,
    name,
    source: 'Sample',
    rawPoints: pts,
    rawHoles,
    order,
    minCornerAngleDeg,
    overrideTransform: { x, y, rotationDeg, flipX: false, flipY: false },
  });
}

function makeNotoPart(
  id: string,
  name: string,
  letter: string,
  capHeightMm: number,
  x: number,
  y: number,
  rotationDeg: number,
  order: number,
  minCornerAngleDeg: number,
): PartContour {
  const glyph = getNotoLetterContours(letter, capHeightMm);
  return makePart(id, name, glyph.outer, x, y, rotationDeg, order, minCornerAngleDeg, glyph.holes);
}

function buildNotoRowSample(
  prefix: string,
  items: Array<{ ch: string; rot?: number } | string>,
  minCornerAngleDeg: number,
  gapMm = 24,
  capHeightMm = 430,
  sheetWidth = 1150,
  centerY = 275,
): PartContour[] {
  const entries = items.map((item) => {
    const ch = typeof item === 'string' ? item : item.ch;
    const rot = typeof item === 'string' ? 0 : item.rot ?? 0;
    const glyph = getNotoLetterContours(ch, capHeightMm);
    const effectiveWidth = rot % 180 !== 0 ? glyph.height : glyph.width;
    return { ch, rot, glyph, effectiveWidth };
  });
  const totalWidth =
    entries.reduce((sum, e) => sum + e.effectiveWidth, 0) + gapMm * Math.max(0, entries.length - 1);
  let cursorX = (sheetWidth - totalWidth) * 0.5;
  return entries.map((e, idx) => {
    const cx = cursorX + e.effectiveWidth * 0.5;
    cursorX += e.effectiveWidth + gapMm;
    const holeTag = e.glyph.holes.length > 0 ? ` (${e.glyph.holes.length}h)` : '';
    return makePart(
      `${prefix}_${e.ch.toLowerCase()}_${idx + 1}`,
      `Letter ${e.ch}${holeTag}`,
      e.glyph.outer,
      cx,
      centerY,
      e.rot,
      idx,
      minCornerAngleDeg,
      e.glyph.holes,
    );
  });
}

function buildNestedNotoSample(
  prefix: string,
  items: Array<{ ch: string; rot?: number } | string>,
  minCornerAngleDeg: number,
  gapMm = 10,
  capHeightMm = 430,
  sheetWidth = 1150,
  centerY = 275,
): PartContour[] {
  const placed: { pts: Point2D[]; bb: BoundingBox }[] = [];
  const built: PartContour[] = [];
  let minX = Infinity;
  let maxX = -Infinity;

  items.forEach((item, idx) => {
    const ch = typeof item === 'string' ? item : item.ch;
    const rot = typeof item === 'string' ? 0 : item.rot ?? 0;
    const glyph = getNotoLetterContours(ch, capHeightMm);
    const holeTag = glyph.holes.length > 0 ? ` (${glyph.holes.length}h)` : '';
    const part = makePart(
      `${prefix}_${ch.toLowerCase()}_${idx + 1}`,
      `Letter ${ch}${holeTag}`,
      glyph.outer,
      0,
      centerY,
      rot,
      idx,
      minCornerAngleDeg,
      glyph.holes,
    );
    const zeroT = { ...part.transform, x: 0, y: centerY };
    const zeroPts = getWorldPoints(part, zeroT);
    const zeroBb = getBoundingBox(zeroPts);

    let cx = 10 - zeroBb.minX;
    for (; cx < sheetWidth * 2; cx += 1) {
      const candidateT = { ...zeroT, x: cx, y: centerY };
      const pts = getWorldPoints(part, candidateT);
      const bb = getBoundingBox(pts);
      const overlaps = placed.some((other) =>
        polygonsOverlapOrTooClose(pts, bb, other.pts, other.bb, gapMm),
      );
      if (!overlaps) {
        part.transform = { ...candidateT };
        part.originalTransform = { ...candidateT };
        placed.push({ pts, bb });
        if (bb.minX < minX) minX = bb.minX;
        if (bb.maxX > maxX) maxX = bb.maxX;
        break;
      }
    }
    built.push(part);
  });

  const usedWidth = maxX - minX;
  const shiftX = (sheetWidth - usedWidth) * 0.5 - minX;
  for (const part of built) {
    part.transform = { ...part.transform, x: part.transform.x + shiftX };
    part.originalTransform = { ...part.transform };
  }
  return built;
}

function buildLowercaseGridSample(
  prefix: string,
  rows: Array<Array<{ ch: string; rot?: number } | string>>,
  minCornerAngleDeg: number,
  capHeightMm: number,
  options: {
    colGapMm?: number;
    rowGapMm?: number;
    sheetWidth?: number;
    sheetHeight?: number;
  } = {},
): PartContour[] {
  const {
    colGapMm = 36,
    rowGapMm = 44,
    sheetWidth = 1200,
    sheetHeight = 600,
  } = options;

  const builtRows = rows.map((row) => {
    const entries = row.map((item) => {
      const ch = typeof item === 'string' ? item : item.ch;
      const rot = typeof item === 'string' ? 0 : item.rot ?? 0;
      const glyph = getNotoLetterContours(ch, capHeightMm);
      const isQuarterTurn = Math.abs(rot % 180) === 90;
      const effectiveWidth = isQuarterTurn ? glyph.height : glyph.width;
      const effectiveHeight = isQuarterTurn ? glyph.width : glyph.height;
      return { ch, rot, glyph, effectiveWidth, effectiveHeight };
    });
    const rowWidth =
      entries.reduce((sum, e) => sum + e.effectiveWidth, 0) +
      colGapMm * Math.max(0, entries.length - 1);
    const rowHeight = entries.reduce((maxH, e) => Math.max(maxH, e.effectiveHeight), 0);
    return { entries, rowWidth, rowHeight };
  });

  const totalHeight =
    builtRows.reduce((sum, r) => sum + r.rowHeight, 0) +
    rowGapMm * Math.max(0, builtRows.length - 1);
  // Top row placed first (higher Y), bottom row placed lower
  let cursorTopY = (sheetHeight + totalHeight) * 0.5;
  const parts: PartContour[] = [];
  let order = 0;

  for (const row of builtRows) {
    const cy = cursorTopY - row.rowHeight * 0.5;
    cursorTopY -= row.rowHeight + rowGapMm;
    let cursorX = (sheetWidth - row.rowWidth) * 0.5;
    for (const e of row.entries) {
      const cx = cursorX + e.effectiveWidth * 0.5;
      cursorX += e.effectiveWidth + colGapMm;
      const holeTag = e.glyph.holes.length > 0 ? ` (${e.glyph.holes.length}h)` : '';
      order += 1;
      parts.push(
        makePart(
          `${prefix}_${e.ch}_${order}`,
          `Lower ${e.ch}${holeTag}`,
          e.glyph.outer,
          cx,
          cy,
          e.rot,
          order - 1,
          minCornerAngleDeg,
          e.glyph.holes,
        ),
      );
    }
  }

  return parts;
}

function buildRepeatedASample(minCornerAngleDeg: number): PartContour[] {
  // Three proportional 430 mm Noto Bold As nested alternating 0 / 180 / 0 across 1150 mm
  const placements = [
    { x: 265, y: 275, rot: 0 },
    { x: 575, y: 275, rot: 180 },
    { x: 885, y: 275, rot: 0 },
  ];
  return placements.map((p, idx) =>
    makeNotoPart(`noto_a_${idx + 1}`, `Letter A ${idx + 1}`, 'A', 430, p.x, p.y, p.rot, idx, minCornerAngleDeg),
  );
}

function buildRepeatedVSample(minCornerAngleDeg: number): PartContour[] {
  // Three proportional 430 mm Noto Bold Vs nested alternating 0 / 180 / 0 across 1150 mm
  const placements = [
    { x: 265, y: 275, rot: 0 },
    { x: 575, y: 275, rot: 180 },
    { x: 885, y: 275, rot: 0 },
  ];
  return placements.map((p, idx) =>
    makeNotoPart(`noto_v_${idx + 1}`, `Letter V ${idx + 1}`, 'V', 430, p.x, p.y, p.rot, idx, minCornerAngleDeg),
  );
}

function buildRepeatedESample(minCornerAngleDeg: number): PartContour[] {
  return buildNotoRowSample('noto_e', ['E', 'E', 'E', 'E'], minCornerAngleDeg, 20).map((part, idx) => ({
    ...part,
    name: `Letter E ${idx + 1}`,
  }));
}

function buildSignageSample(minCornerAngleDeg: number): PartContour[] {
  // Proportional 430 mm Noto Bold "H T" paired with shop display icons
  const letterH = getNotoLetterContours('H', 430);
  const letterT = getNotoLetterContours('T', 430);

  const bolt: Point2D[] = [
    { x: 68, y: 220 }, { x: 142, y: 220 }, { x: 96, y: 124 }, { x: 146, y: 124 },
    { x: 30, y: 0 }, { x: 62, y: 94 }, { x: 12, y: 94 },
  ];

  const arrow: Point2D[] = [
    { x: 0, y: 40 }, { x: 95, y: 40 }, { x: 95, y: 0 }, { x: 165, y: 72 },
    { x: 95, y: 144 }, { x: 95, y: 104 }, { x: 0, y: 104 },
  ];

  const hex: Point2D[] = [];
  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI) / 3;
    hex.push({ x: Math.cos(a) * 84, y: Math.sin(a) * 84 });
  }

  return [
    makePart('sig_h', 'Letter H', letterH.outer, 200, 275, 0, 0, minCornerAngleDeg, letterH.holes),
    makePart('sig_t', 'Letter T', letterT.outer, 560, 275, 0, 1, minCornerAngleDeg, letterT.holes),
    makePart('sig_bolt', 'Heat Bolt', bolt, 815, 405, -14, 2, minCornerAngleDeg),
    makePart('sig_arrow', 'Arrow Badge', arrow, 820, 150, 16, 3, minCornerAngleDeg),
    makePart('sig_star', '5-Point Star', starPoints(84, 36, 5), 1040, 395, 19, 4, minCornerAngleDeg),
    makePart('sig_hex', 'Hex Plaque', hex, 1040, 160, 15, 5, minCornerAngleDeg),
  ];
}

function buildRoundedShapesSample(minCornerAngleDeg: number): PartContour[] {
  const ringOuter = circlePoints(0, 0, 86, 44);
  const ringHole = circlePoints(0, 0, 44, 32);

  const stadiumOuter = stadiumPoints(0, 0, 210, 96, 16);
  const stadiumHole = stadiumPoints(0, 0, 122, 42, 14);

  const triCamOuter = roundedTrianglePoints(92, 22, 9);
  const triCamHole = circlePoints(0, 0, 26, 28);

  const bezelOuter = roundedRectPoints(0, 0, 152, 152, 24, 8);
  const bezelHole = roundedRectPoints(0, 0, 84, 84, 14, 7);

  const teardrop = teardropPoints(185, 60, 24);

  return [
    makePart('rnd_ring', 'Circular Ring (1h)', ringOuter, 200, 360, 0, 0, minCornerAngleDeg, [ringHole]),
    makePart('rnd_stad', 'Stadium Slot (1h)', stadiumOuter, 520, 430, 16, 1, minCornerAngleDeg, [stadiumHole]),
    makePart('rnd_tri', 'Tri Cam (1h)', triCamOuter, 495, 180, -24, 2, minCornerAngleDeg, [triCamHole]),
    makePart('rnd_bez', 'Rounded Bezel (1h)', bezelOuter, 835, 385, 22, 3, minCornerAngleDeg, [bezelHole]),
    makePart('rnd_drop', 'Teardrop Cam', teardrop, 1040, 185, -18, 4, minCornerAngleDeg),
  ];
}

function buildFlangesSample(minCornerAngleDeg: number): PartContour[] {
  const flangeOuter = circlePoints(0, 0, 96, 48);
  const flangeBore = circlePoints(0, 0, 32, 28);
  const boltR = 68;
  const flangeBolts = [0, 90, 180, 270].map((deg) => {
    const a = (deg * Math.PI) / 180;
    return circlePoints(Math.cos(a) * boltR, Math.sin(a) * boltR, 12, 18);
  });

  const hexOuter: Point2D[] = [];
  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI) / 3;
    hexOuter.push({ x: Math.cos(a) * 78, y: Math.sin(a) * 78 });
  }
  const hexHole = circlePoints(0, 0, 36, 28);

  const bracketOuter: Point2D[] = [
    ...arcPoints(22, 22, 22, 22, Math.PI, Math.PI * 1.5, 7),
    ...arcPoints(168, 22, 22, 22, -Math.PI / 2, 0, 7),
    ...arcPoints(168, 42, 22, 22, 0, Math.PI / 2, 7),
    { x: 76, y: 64 },
    ...arcPoints(76, 76, 12, 12, -Math.PI / 2, -Math.PI, 6),
    ...arcPoints(42, 146, 22, 22, 0, Math.PI / 2, 7),
    ...arcPoints(22, 146, 22, 22, Math.PI / 2, Math.PI, 7),
  ];
  const bracketHoles = [
    circlePoints(142, 32, 13, 20),
    circlePoints(32, 124, 13, 20),
  ];

  const linkOuter = stadiumPoints(0, 0, 220, 108, 16);
  const linkHoles = [
    ellipsePoints(-56, 0, 26, 22, 24),
    ellipsePoints(56, 0, 26, 22, 24),
  ];

  return [
    makePart('flg_pipe', 'Pipe Flange (5h)', flangeOuter, 215, 310, 18, 0, minCornerAngleDeg, [flangeBore, ...flangeBolts]),
    makePart('flg_hex', 'Hex Nut (1h)', hexOuter, 535, 415, -15, 1, minCornerAngleDeg, [hexHole]),
    makePart('flg_brk', 'L-Bracket (2h)', bracketOuter, 615, 170, 10, 2, minCornerAngleDeg, bracketHoles),
    makePart('flg_lnk', 'Chain Link (2h)', linkOuter, 985, 330, -20, 3, minCornerAngleDeg, linkHoles),
  ];
}

function buildCorniceSample(minCornerAngleDeg: number): PartContour[] {
  const crown: Point2D[] = [
    { x: 0, y: 0 }, { x: 175, y: 0 }, { x: 175, y: 26 }, { x: 142, y: 26 },
    { x: 132, y: 54 }, { x: 108, y: 72 }, { x: 94, y: 106 }, { x: 64, y: 120 },
    { x: 46, y: 150 }, { x: 0, y: 150 },
  ];

  const plinth: Point2D[] = [
    { x: 0, y: 0 }, { x: 190, y: 0 }, { x: 190, y: 34 }, { x: 164, y: 34 },
    { x: 148, y: 66 }, { x: 120, y: 72 }, { x: 108, y: 104 }, { x: 0, y: 104 },
  ];

  const keystone: Point2D[] = [
    { x: 26, y: 0 }, { x: 114, y: 0 }, { x: 140, y: 185 }, { x: 108, y: 205 },
    { x: 32, y: 205 }, { x: 0, y: 185 },
  ];

  const bracket: Point2D[] = [
    { x: 0, y: 0 }, { x: 36, y: 0 }, { x: 36, y: 42 }, { x: 74, y: 62 },
    { x: 112, y: 108 }, { x: 154, y: 128 }, { x: 154, y: 170 }, { x: 0, y: 170 },
  ];

  const bevelTrim: Point2D[] = [
    { x: 0, y: 0 }, { x: 145, y: 0 }, { x: 145, y: 44 }, { x: 110, y: 44 },
    { x: 64, y: 92 }, { x: 0, y: 92 },
  ];

  return [
    makePart('cor_crown', 'Crown Profile A', crown, 240, 290, -28, 0, minCornerAngleDeg),
    makePart('cor_key', 'Keystone Block', keystone, 670, 355, 22, 1, minCornerAngleDeg),
    makePart('cor_plinth', 'Base Plinth', plinth, 960, 220, -16, 2, minCornerAngleDeg),
    makePart('cor_brack', 'Corbel Bracket', bracket, 430, 405, 130, 3, minCornerAngleDeg),
    makePart('cor_trim', 'Chamfer Trim', bevelTrim, 885, 450, -38, 4, minCornerAngleDeg),
  ];
}

function buildWingRibSample(minCornerAngleDeg: number): PartContour[] {
  const foilA: Point2D[] = [
    { x: 0, y: 28 }, { x: 24, y: 50 }, { x: 78, y: 66 }, { x: 145, y: 60 },
    { x: 215, y: 42 }, { x: 270, y: 22 }, { x: 210, y: 10 }, { x: 115, y: 0 },
    { x: 35, y: 8 },
  ];

  const foilB: Point2D[] = [
    { x: 0, y: 22 }, { x: 22, y: 42 }, { x: 68, y: 54 }, { x: 126, y: 48 },
    { x: 185, y: 32 }, { x: 225, y: 16 }, { x: 170, y: 8 }, { x: 90, y: 0 },
    { x: 28, y: 6 },
  ];

  const fin: Point2D[] = [
    { x: 0, y: 0 }, { x: 135, y: 0 }, { x: 115, y: 195 }, { x: 60, y: 225 }, { x: 28, y: 145 },
  ];

  const gussetL: Point2D[] = [
    { x: 0, y: 0 }, { x: 128, y: 0 }, { x: 128, y: 32 }, { x: 36, y: 124 }, { x: 0, y: 124 },
  ];

  const bulkhead: Point2D[] = [
    { x: 26, y: 0 }, { x: 114, y: 0 }, { x: 140, y: 42 }, { x: 140, y: 128 },
    { x: 108, y: 158 }, { x: 32, y: 158 }, { x: 0, y: 128 }, { x: 0, y: 42 },
  ];

  return [
    makePart('rc_foilA', 'Main Rib R1', foilA, 305, 420, 14, 0, minCornerAngleDeg),
    makePart('rc_fin', 'Vertical Fin', fin, 780, 320, -25, 1, minCornerAngleDeg),
    makePart('rc_foilB', 'Tip Rib R2', foilB, 560, 185, 18, 2, minCornerAngleDeg),
    makePart('rc_gusset', 'Spar Gusset', gussetL, 1020, 420, 45, 3, minCornerAngleDeg),
    makePart('rc_bulk', 'Bulkhead F3', bulkhead, 260, 200, -12, 4, minCornerAngleDeg),
  ];
}

export const SAMPLE_SETS: SampleSet[] = [
  {
    id: 'repeated_as',
    title: 'Repeated Letter A · Noto (430 mm)',
    category: 'Signage & Typography',
    description:
      'Three proportional 430 mm Noto Sans Display Bold As with triangular counters nested alternatingly across the 1150 × 550 mm sheet.',
    partCount: 3,
    holeCount: 3,
    bedPreset: { width: 1150, height: 550 },
    buildParts: buildRepeatedASample,
  },
  {
    id: 'repeated_vs',
    title: 'Repeated Letter V · Noto (430 mm)',
    category: 'Signage & Typography',
    description:
      'Three proportional 430 mm Noto Sans Display Bold Vs nested alternatingly — ideal for testing triangle nesting, corner loops, and travel order.',
    partCount: 3,
    holeCount: 0,
    bedPreset: { width: 1150, height: 550 },
    buildParts: buildRepeatedVSample,
  },
  {
    id: 'repeated_es',
    title: 'Repeated Letter E · Noto (430 mm)',
    category: 'Signage & Typography',
    description:
      'Four proportional 430 mm Noto Sans Display Bold Es upright across the sheet — tests crisp 90° corner loops and efficient row cutting.',
    partCount: 4,
    holeCount: 0,
    bedPreset: { width: 1150, height: 550 },
    buildParts: buildRepeatedESample,
  },
  {
    id: 'letters_nest_llllll',
    title: 'Zero-Waste 6× L Pair Nest · Noto (430 mm)',
    category: 'Low-Waste Nesting',
    description:
      'Six 430 mm Noto Bold Ls paired 0°/180° into solid rectangles — saves 476 mm of sheet length vs upright rows (67% material density).',
    partCount: 6,
    holeCount: 0,
    bedPreset: { width: 1150, height: 550 },
    buildParts: (deg) =>
      buildNestedNotoSample(
        'nest_6l',
        ['L', { ch: 'L', rot: 180 }, 'L', { ch: 'L', rot: 180 }, 'L', { ch: 'L', rot: 180 }],
        deg,
        10,
      ),
  },
  {
    id: 'letters_nest_vayt',
    title: 'Slope-Interlocked V, A, Y, T · Noto (430 mm)',
    category: 'Low-Waste Nesting',
    description:
      'Diagonal-nested V, A, Y plus inverted T (180°) — saves 371 mm of foam sheet so four wide 430 mm letters fit in one pass.',
    partCount: 4,
    holeCount: 1,
    bedPreset: { width: 1150, height: 550 },
    buildParts: (deg) =>
      buildNestedNotoSample('nest_vayt', ['V', 'A', 'Y', { ch: 'T', rot: 180 }], deg, 10),
  },
  {
    id: 'letters_nest_yyyy',
    title: 'Interlocked 4× Y Fork Nest · Noto (430 mm)',
    category: 'Low-Waste Nesting',
    description:
      'Four 430 mm Noto Bold Ys alternating 0°/180° so stems tuck into neighboring Y-forks — saves 400 mm across one 1150 mm sheet.',
    partCount: 4,
    holeCount: 0,
    bedPreset: { width: 1150, height: 550 },
    buildParts: (deg) =>
      buildNestedNotoSample(
        'nest_4y',
        ['Y', { ch: 'Y', rot: 180 }, 'Y', { ch: 'Y', rot: 180 }],
        deg,
        10,
      ),
  },
  {
    id: 'letters_nest_avll',
    title: 'Nested A, V + L Pair · Noto (430 mm)',
    category: 'Low-Waste Nesting',
    description:
      'Complementary A + V slopes paired with an inverted L (180°) block — saves 292 mm and leaves a clean right-hand remnant.',
    partCount: 4,
    holeCount: 1,
    bedPreset: { width: 1150, height: 550 },
    buildParts: (deg) =>
      buildNestedNotoSample('nest_avll', ['A', 'V', 'L', { ch: 'L', rot: 180 }], deg, 10),
  },
  {
    id: 'letters_nest_wav',
    title: 'Tight Slope Trio: W, A, V · Noto (430 mm)',
    category: 'Low-Waste Nesting',
    description:
      'Full-width 430 mm W, A, and V interlocked along matching ~72° diagonals — fits 1361 mm of upright letters onto one 1150 mm sheet.',
    partCount: 3,
    holeCount: 1,
    bedPreset: { width: 1150, height: 550 },
    buildParts: (deg) => buildNestedNotoSample('nest_wav', ['W', 'A', 'V'], deg, 10),
  },
  {
    id: 'letters_nest_tttt',
    title: 'Interlocked 4× T Comb · Noto (430 mm)',
    category: 'Low-Waste Nesting',
    description:
      'Four 430 mm Noto Bold Ts alternating 0°/180° — saves 312 mm and preserves over 200 mm of full-height usable remnant.',
    partCount: 4,
    holeCount: 0,
    bedPreset: { width: 1150, height: 550 },
    buildParts: (deg) =>
      buildNestedNotoSample(
        'nest_4t',
        ['T', { ch: 'T', rot: 180 }, 'T', { ch: 'T', rot: 180 }],
        deg,
        10,
      ),
  },
  {
    id: 'letters_nest_pppp',
    title: 'High-Density 4× P (4h) · Noto (430 mm)',
    category: 'Low-Waste Nesting',
    description:
      'Four 430 mm Noto Bold Ps alternating 0°/180° so bowls nest into open stem bays — 73% sheet utilization with inner holes.',
    partCount: 4,
    holeCount: 4,
    bedPreset: { width: 1150, height: 550 },
    buildParts: (deg) =>
      buildNestedNotoSample(
        'nest_4p',
        ['P', { ch: 'P', rot: 180 }, 'P', { ch: 'P', rot: 180 }],
        deg,
        10,
      ),
  },
  {
    id: 'letters_holes',
    title: 'Letters with Holes: A, B, R · Noto (430 mm)',
    category: 'Signage & Typography',
    description:
      'Proportional 430 mm Noto Sans Display Bold letters with triangular, dual D-shaped, and semi-curved inner counters — tests vertical hole slits.',
    partCount: 3,
    holeCount: 4,
    bedPreset: { width: 1150, height: 550 },
    buildParts: (deg) => buildNotoRowSample('abr', ['A', 'B', 'R'], deg, 24),
  },
  {
    id: 'letters_holed_dpu',
    title: 'Letters D, P, U · Noto (430 mm)',
    category: 'Signage & Typography',
    description:
      'Proportional 430 mm Noto Sans Display Bold letters combining rounded counter holes (D, P) with an open U-channel.',
    partCount: 3,
    holeCount: 2,
    bedPreset: { width: 1150, height: 550 },
    buildParts: (deg) => buildNotoRowSample('dpu', ['D', 'P', 'U'], deg, 30),
  },
  {
    id: 'letters_round_ioq',
    title: 'Round Letters: I, O, Q · Noto (430 mm)',
    category: 'Signage & Typography',
    description:
      'Proportional 430 mm Noto Sans Display Bold I, O, and Q featuring oval inner counters on O and Q (with natural descending tail).',
    partCount: 3,
    holeCount: 2,
    bedPreset: { width: 1150, height: 550 },
    buildParts: (deg) => buildNotoRowSample('ioq', ['I', 'O', 'Q'], deg, 30),
  },
  {
    id: 'letters_curved_cgs',
    title: 'Curved Letters: C, G, S · Noto (430 mm)',
    category: 'Signage & Typography',
    description:
      'Proportional 430 mm Noto Sans Display Bold open-curve display letters with smooth arcs and optical overshoot.',
    partCount: 3,
    holeCount: 0,
    bedPreset: { width: 1150, height: 550 },
    buildParts: (deg) => buildNotoRowSample('cgs', ['C', 'G', 'S'], deg, 36),
  },
  {
    id: 'letters_angled_knz',
    title: 'Angled Letters: K, N, Z · Noto (430 mm)',
    category: 'Signage & Typography',
    description:
      'Proportional 430 mm Noto Sans Display Bold diagonal letters rich in acute and obtuse corners for testing sharp vs flat corner loops.',
    partCount: 3,
    holeCount: 0,
    bedPreset: { width: 1150, height: 550 },
    buildParts: (deg) => buildNotoRowSample('knz', ['K', 'N', 'Z'], deg, 30),
  },
  {
    id: 'letters_wide_mw',
    title: 'Wide Letters: M, W · Noto (430 mm)',
    category: 'Signage & Typography',
    description:
      'Full-width proportional 430 mm Noto Sans Display Bold M and W filling the 1150 × 550 mm sheet — great for multi-valley diagonal cuts.',
    partCount: 2,
    holeCount: 0,
    bedPreset: { width: 1150, height: 550 },
    buildParts: (deg) => buildNotoRowSample('mw', ['M', 'W'], deg, 40),
  },
  {
    id: 'letters_block_eflt',
    title: 'Block Letters: E, F, L, T · Noto (430 mm)',
    category: 'Signage & Typography',
    description:
      'Four proportional 430 mm Noto Sans Display Bold upright display letters arranged across one sheet.',
    partCount: 4,
    holeCount: 0,
    bedPreset: { width: 1150, height: 550 },
    buildParts: (deg) => buildNotoRowSample('eflt', ['E', 'F', 'L', 'T'], deg, 24),
  },
  {
    id: 'letters_descender_fjl',
    title: 'Descender J (90°), F, L · Noto (430 mm)',
    category: 'Signage & Typography',
    description:
      'Proportional 430 mm Noto Sans Display Bold J rotated 90° to fit horizontally beside upright F and L inside a 550 mm sheet.',
    partCount: 3,
    holeCount: 0,
    bedPreset: { width: 1150, height: 550 },
    buildParts: (deg) => buildNotoRowSample('fjl', ['F', { ch: 'J', rot: 90 }, 'L'], deg, 28),
  },
  {
    id: 'letters_diag_ixy',
    title: 'Letters I, X, Y · Noto (430 mm)',
    category: 'Signage & Typography',
    description:
      'Proportional 430 mm Noto Sans Display Bold I, X, and Y pairing a slab-serif vertical stroke with symmetric X and Y forks.',
    partCount: 3,
    holeCount: 0,
    bedPreset: { width: 1150, height: 550 },
    buildParts: (deg) => buildNotoRowSample('ixy', ['I', 'X', 'Y'], deg, 45),
  },
  {
    id: 'lower_epnmtra',
    title: 'Lowercase Core: e, p, n, m, t, r, a',
    category: 'Lowercase Typography',
    description:
      'Small proportional Noto Sans Display Bold lowercase letters (~155–223 mm) combining inner counters (e, p, a), arches (n, m), crossbar (t), and hook (r).',
    partCount: 7,
    holeCount: 3,
    bedPreset: { width: 1200, height: 600 },
    buildParts: (deg) =>
      buildLowercaseGridSample(
        'low_core',
        [
          ['e', 'p', 'n', 'm'],
          ['t', 'r', 'a'],
        ],
        deg,
        200,
        { colGapMm: 48, rowGapMm: 52 },
      ),
  },
  {
    id: 'lower_pattern',
    title: 'Word Set: "pattern" (Small)',
    category: 'Lowercase Typography',
    description:
      'Seven small lowercase letters spelling "pattern" (~165–234 mm) — tests repeated t crossbars, descender p, counters (a, e), hook r, and arch n.',
    partCount: 7,
    holeCount: 3,
    bedPreset: { width: 1200, height: 600 },
    buildParts: (deg) =>
      buildLowercaseGridSample(
        'low_pat',
        [
          ['p', 'a', 't', 't'],
          ['e', 'r', 'n'],
        ],
        deg,
        210,
        { colGapMm: 50, rowGapMm: 50 },
      ),
  },
  {
    id: 'lower_apartment',
    title: 'Word Set: "apartment" (Small)',
    category: 'Lowercase Typography',
    description:
      'Nine compact lowercase letters spelling "apartment" (~145–206 mm) with four counters (a, a, p, e), m/n arches, r, and twin ts.',
    partCount: 9,
    holeCount: 4,
    bedPreset: { width: 1200, height: 600 },
    buildParts: (deg) =>
      buildLowercaseGridSample(
        'low_apt',
        [
          ['a', 'p', 'a', 'r', 't'],
          ['m', 'e', 'n', 't'],
        ],
        deg,
        185,
        { colGapMm: 42, rowGapMm: 56 },
      ),
  },
  {
    id: 'lower_arches_nmru',
    title: 'Small Arches: m, n, r, u (Pairs)',
    category: 'Lowercase Typography',
    description:
      'Eight open-arch lowercase letters (two each of m, n, r, u) ideal for testing 180° pairing and interlocking curved cavities.',
    partCount: 8,
    holeCount: 0,
    bedPreset: { width: 1200, height: 600 },
    buildParts: (deg) =>
      buildLowercaseGridSample(
        'low_arch',
        [
          ['m', 'n', 'r', 'u'],
          ['u', 'r', 'n', 'm'],
        ],
        deg,
        200,
        { colGapMm: 52, rowGapMm: 62 },
      ),
  },
  {
    id: 'lower_counters_all',
    title: 'Small Counters: a, e, o, p, b, d, g, q',
    category: 'Lowercase Typography',
    description:
      'All eight holed lowercase Noto Sans Display Bold letters (~150–212 mm) — stress-tests inner counter slits and ascender/descender pairing.',
    partCount: 8,
    holeCount: 8,
    bedPreset: { width: 1200, height: 600 },
    buildParts: (deg) =>
      buildLowercaseGridSample(
        'low_cnt',
        [
          ['a', 'e', 'o', 'p'],
          ['b', 'd', 'g', 'q'],
        ],
        deg,
        190,
        { colGapMm: 52, rowGapMm: 52 },
      ),
  },
  {
    id: 'lower_compact_mix',
    title: 'Mini Letters Pack (12 Mixed)',
    category: 'Lowercase Typography',
    description:
      'Twelve small (~120–173 mm) lowercase letters (a, e, n, m, r, t, p, e, a, n, s, h) for testing dense alignment and multi-row toolpath chaining.',
    partCount: 12,
    holeCount: 5,
    bedPreset: { width: 1200, height: 600 },
    buildParts: (deg) =>
      buildLowercaseGridSample(
        'low_mix',
        [
          ['a', 'e', 'n', 'm', 'r', 't'],
          ['p', 'e', 'a', 'n', 's', 'h'],
        ],
        deg,
        155,
        { colGapMm: 38, rowGapMm: 64 },
      ),
  },
  {
    id: 'rounded_rings',
    title: 'Rounded Shapes & Rings',
    category: 'Curves & Profiles',
    description:
      'Circular donut ring, stadium slot, rounded triangle cam, filleted bezel, and teardrop profile for testing smooth shapes with few or zero sharp corners.',
    partCount: 5,
    holeCount: 4,
    bedPreset: { width: 1150, height: 550 },
    buildParts: buildRoundedShapesSample,
  },
  {
    id: 'flanges_gaskets',
    title: 'Flanges & Bolt-Hole Gaskets',
    category: 'Mechanical Parts',
    description:
      'Pipe flange with center bore and four bolt holes, hex nut, rounded L-bracket, and chain link — tests multi-hole slit routing that avoids clipping adjacent holes.',
    partCount: 4,
    holeCount: 10,
    bedPreset: { width: 1150, height: 550 },
    buildParts: buildFlangesSample,
  },
  {
    id: 'signage',
    title: 'Shop Signage Pack · Noto (430 mm H, T)',
    category: 'Signage & Display',
    description:
      'Proportional 430 mm Noto Sans Display Bold letters H and T paired with shop arrow, bolt, star, and hex icons.',
    partCount: 6,
    holeCount: 0,
    bedPreset: { width: 1150, height: 550 },
    buildParts: buildSignageSample,
  },
  {
    id: 'cornice',
    title: 'Architectural Cornice Profiles',
    category: 'EPS Facade Moldings',
    description:
      'Crown molding, base plinth, keystone block, corbel bracket, and chamfered trim ready for corner-to-corner EPS cutting.',
    partCount: 5,
    holeCount: 0,
    bedPreset: { width: 1150, height: 550 },
    buildParts: buildCorniceSample,
  },
  {
    id: 'wingribs',
    title: 'RC Wing Ribs & Gussets',
    category: 'Aeromodeling',
    description:
      'Faceted airfoil wing ribs, vertical tail fin, diagonal spar gusset, and fuselage bulkhead arranged for foam cutting.',
    partCount: 5,
    holeCount: 0,
    bedPreset: { width: 1150, height: 550 },
    buildParts: buildWingRibSample,
  },
];
