import type { PartContour, Point2D, SampleSet } from '../types/cad';
import { createPartContour } from './geometry';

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
    // Offset center inward by filletR / sin(30°) = 2 * filletR
    const cx = curr.x + Math.cos(mid) * (filletR * 2);
    const cy = curr.y + Math.sin(mid) * (filletR * 2);
    const startA = (i * 2 * Math.PI) / 3 + Math.PI / 2 - Math.PI / 3;
    const endA = startA + (2 * Math.PI) / 3;
    pts.push(...arcPoints(cx, cy, filletR, filletR, startA, endA, arcSegs));
  }
  return pts;
}

function teardropPoints(length: number, bellyR: number, arcSegs = 22): Point2D[] {
  // Smooth rounded left belly tangent to a single crisp apex tip on the right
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

function buildSignageSample(minCornerAngleDeg: number): PartContour[] {
  // Bold extruded block letters "HOT" + arrow + star — intentionally scattered/rotated so Optimize shines!
  const letterH: Point2D[] = [
    { x: 0, y: 0 }, { x: 38, y: 0 }, { x: 38, y: 88 }, { x: 102, y: 88 },
    { x: 102, y: 0 }, { x: 140, y: 0 }, { x: 140, y: 210 }, { x: 102, y: 210 },
    { x: 102, y: 124 }, { x: 38, y: 124 }, { x: 38, y: 210 }, { x: 0, y: 210 },
  ];

  // Letter T
  const letterT: Point2D[] = [
    { x: 51, y: 0 }, { x: 89, y: 0 }, { x: 89, y: 172 }, { x: 140, y: 172 },
    { x: 140, y: 210 }, { x: 0, y: 210 }, { x: 0, y: 172 }, { x: 51, y: 172 },
  ];

  // Lightning bolt sign icon
  const bolt: Point2D[] = [
    { x: 68, y: 220 }, { x: 142, y: 220 }, { x: 96, y: 124 }, { x: 146, y: 124 },
    { x: 30, y: 0 }, { x: 62, y: 94 }, { x: 12, y: 94 },
  ];

  // Directional shop arrow
  const arrow: Point2D[] = [
    { x: 0, y: 40 }, { x: 95, y: 40 }, { x: 95, y: 0 }, { x: 165, y: 72 },
    { x: 95, y: 144 }, { x: 95, y: 104 }, { x: 0, y: 104 },
  ];

  // Hex plaque
  const hex: Point2D[] = [];
  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI) / 3;
    hex.push({ x: Math.cos(a) * 86, y: Math.sin(a) * 86 });
  }

  return [
    makePart('sig_arrow', 'Arrow Badge', arrow, 840, 390, 32, 0, minCornerAngleDeg),
    makePart('sig_h', 'Letter H', letterH, 210, 300, 24, 1, minCornerAngleDeg),
    makePart('sig_bolt', 'Heat Bolt', bolt, 575, 195, -18, 2, minCornerAngleDeg),
    makePart('sig_t', 'Letter T', letterT, 960, 195, -40, 3, minCornerAngleDeg),
    makePart('sig_star', '5-Point Star', starPoints(88, 38, 5), 405, 415, 19, 4, minCornerAngleDeg),
    makePart('sig_hex', 'Hex Plaque', hex, 665, 420, 15, 5, minCornerAngleDeg),
  ];
}

function buildLettersWithHolesSample(minCornerAngleDeg: number): PartContour[] {
  // Bold extruded foam typography "A B O R" — tests triangular, dual D-shaped, oval & rounded counter holes
  const letterAOuter: Point2D[] = [
    { x: 0, y: 0 },
    { x: 38, y: 0 },
    { x: 54, y: 48 },
    { x: 116, y: 48 },
    { x: 132, y: 0 },
    { x: 170, y: 0 },
    { x: 108, y: 210 },
    { x: 62, y: 210 },
  ];
  const letterAHole: Point2D[] = [
    { x: 65, y: 82 },
    { x: 105, y: 82 },
    { x: 85, y: 156 },
  ];

  // Letter B with smooth upper and lower rounded lobes and 2 inner D-holes
  const letterBOuter: Point2D[] = [
    { x: 0, y: 0 },
    { x: 92, y: 0 },
    ...arcPoints(92, 56, 58, 56, -Math.PI / 2, Math.PI * 0.38, 14),
    ...arcPoints(90, 159, 52, 51, -Math.PI * 0.35, Math.PI / 2, 14),
    { x: 0, y: 210 },
  ];
  const letterBHoleBottom: Point2D[] = [
    { x: 36, y: 30 },
    { x: 88, y: 30 },
    ...arcPoints(88, 58, 28, 28, -Math.PI / 2, Math.PI / 2, 12),
    { x: 36, y: 86 },
  ];
  const letterBHoleTop: Point2D[] = [
    { x: 36, y: 120 },
    { x: 82, y: 120 },
    ...arcPoints(82, 149, 29, 29, -Math.PI / 2, Math.PI / 2, 12),
    { x: 36, y: 178 },
  ];

  // Letter O: completely smooth outer ellipse + inner oval hole (zero sharp corners)
  const letterOOuter = ellipsePoints(0, 0, 82, 105, 42);
  const letterOHole = ellipsePoints(0, 0, 42, 64, 32);

  // Letter R: smooth upper lobe + angled right leg + D-shaped counter hole
  const letterROuter: Point2D[] = [
    { x: 0, y: 0 },
    { x: 38, y: 0 },
    { x: 38, y: 84 },
    { x: 76, y: 84 },
    { x: 118, y: 0 },
    { x: 162, y: 0 },
    { x: 116, y: 92 },
    ...arcPoints(90, 147, 63, 63, -Math.PI * 0.34, Math.PI / 2, 16),
    { x: 0, y: 210 },
  ];
  const letterRHole: Point2D[] = [
    { x: 38, y: 118 },
    { x: 86, y: 118 },
    ...arcPoints(86, 148, 30, 30, -Math.PI / 2, Math.PI / 2, 12),
    { x: 38, y: 178 },
  ];

  return [
    makePart('ltr_a', 'Letter A (1h)', letterAOuter, 175, 290, -14, 0, minCornerAngleDeg, [letterAHole]),
    makePart('ltr_b', 'Letter B (2h)', letterBOuter, 440, 275, 16, 1, minCornerAngleDeg, [letterBHoleBottom, letterBHoleTop]),
    makePart('ltr_o', 'Letter O (1h)', letterOOuter, 720, 300, -18, 2, minCornerAngleDeg, [letterOHole]),
    makePart('ltr_r', 'Letter R (1h)', letterROuter, 995, 275, 14, 3, minCornerAngleDeg, [letterRHole]),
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
  // Circular pipe flange: 1 center bore + 4 perimeter bolt holes (tests radial slit avoiding bolt holes!)
  const flangeOuter = circlePoints(0, 0, 96, 48);
  const flangeBore = circlePoints(0, 0, 32, 28);
  const boltR = 68;
  const flangeBolts = [0, 90, 180, 270].map((deg) => {
    const a = (deg * Math.PI) / 180;
    return circlePoints(Math.cos(a) * boltR, Math.sin(a) * boltR, 12, 18);
  });

  // Hex nut with circular bore
  const hexOuter: Point2D[] = [];
  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI) / 3;
    hexOuter.push({ x: Math.cos(a) * 78, y: Math.sin(a) * 78 });
  }
  const hexHole = circlePoints(0, 0, 36, 28);

  // Rounded L-bracket with 2 mounting holes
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

  // Chain link with 2 oval pin cutouts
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
  // Architectural EPS facade molding profiles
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
  // Aeromodeling beveled/faceted wing sections, tail fin & gussets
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

function buildRepeatedLetterParts(
  letter: string,
  letterKey: string,
  outline: Point2D[],
  positions: Point2D[],
  minCornerAngleDeg: number,
  holes?: Point2D[][],
): PartContour[] {
  return positions.map((position, index) =>
    makePart(
      `letter_${letterKey}_${index + 1}`,
      `Letter ${letter} ${index + 1}`,
      outline,
      position.x,
      position.y,
      0,
      index,
      minCornerAngleDeg,
      holes,
    ),
  );
}

const repeatedLetterPositions = [
  { x: 160, y: 135 },
  { x: 430, y: 135 },
  { x: 700, y: 135 },
  { x: 970, y: 135 },
  { x: 235, y: 405 },
  { x: 505, y: 405 },
  { x: 775, y: 405 },
  { x: 1045, y: 405 },
];

function buildRepeatedESample(minCornerAngleDeg: number): PartContour[] {
  const letterE: Point2D[] = [
    { x: 0, y: 0 },
    { x: 130, y: 0 },
    { x: 130, y: 26 },
    { x: 34, y: 26 },
    { x: 34, y: 67 },
    { x: 112, y: 67 },
    { x: 112, y: 93 },
    { x: 34, y: 93 },
    { x: 34, y: 134 },
    { x: 130, y: 134 },
    { x: 130, y: 160 },
    { x: 0, y: 160 },
  ];
  return buildRepeatedLetterParts(
    'E',
    'e',
    letterE,
    repeatedLetterPositions,
    minCornerAngleDeg,
  );
}

function buildRepeatedASample(minCornerAngleDeg: number): PartContour[] {
  const letterA: Point2D[] = [
    { x: 0, y: 0 },
    { x: 30, y: 0 },
    { x: 40, y: 46 },
    { x: 80, y: 46 },
    { x: 90, y: 0 },
    { x: 120, y: 0 },
    { x: 80, y: 170 },
    { x: 40, y: 170 },
  ];
  const counter: Point2D[] = [
    { x: 47, y: 66 },
    { x: 73, y: 66 },
    { x: 60, y: 122 },
  ];
  return buildRepeatedLetterParts(
    'A',
    'a',
    letterA,
    [
      { x: 200, y: 145 },
      { x: 575, y: 145 },
      { x: 950, y: 145 },
      { x: 200, y: 405 },
      { x: 575, y: 405 },
      { x: 950, y: 405 },
    ],
    minCornerAngleDeg,
    [counter],
  );
}

function buildRepeatedVSample(minCornerAngleDeg: number): PartContour[] {
  const letterV: Point2D[] = [
    { x: 0, y: 170 },
    { x: 34, y: 170 },
    { x: 60, y: 68 },
    { x: 86, y: 170 },
    { x: 120, y: 170 },
    { x: 78, y: 0 },
    { x: 42, y: 0 },
  ];
  return buildRepeatedLetterParts(
    'V',
    'v',
    letterV,
    [
      { x: 200, y: 145 },
      { x: 575, y: 145 },
      { x: 950, y: 145 },
      { x: 200, y: 405 },
      { x: 575, y: 405 },
      { x: 950, y: 405 },
    ],
    minCornerAngleDeg,
  );
}

export const SAMPLE_SETS: SampleSet[] = [
  {
    id: 'repeated_as',
    title: 'Repeated Letter A Layout',
    category: 'Signage & Typography',
    description:
      'Six identical block As with triangular counters, arranged in two rows to test hole slits and safe transitions between repeated letters.',
    partCount: 6,
    holeCount: 6,
    bedPreset: { width: 1150, height: 550 },
    buildParts: buildRepeatedASample,
  },
  {
    id: 'repeated_vs',
    title: 'Repeated Letter V Layout',
    category: 'Signage & Typography',
    description:
      'Six identical block Vs arranged in two rows for testing cut order, corner selection, and routed travel between repeated parts.',
    partCount: 6,
    holeCount: 0,
    bedPreset: { width: 1150, height: 550 },
    buildParts: buildRepeatedVSample,
  },
  {
    id: 'repeated_es',
    title: 'Repeated Letter E Layout',
    category: 'Signage & Typography',
    description:
      'Eight identical block Es arranged in two rows. Optimize the cut order and inspect every routed transition in a dense multi-part lettering job.',
    partCount: 8,
    holeCount: 0,
    bedPreset: { width: 1150, height: 550 },
    buildParts: buildRepeatedESample,
  },
  {
    id: 'letters_holes',
    title: 'Letters with Holes (A, B, O, R)',
    category: 'Signage & Typography',
    description:
      'Rounded extruded letters with triangular, dual D-shaped, and oval inner counters — tests automatic zero-width hot-wire slit routing and smooth curve entry.',
    partCount: 4,
    holeCount: 5,
    bedPreset: { width: 1150, height: 550 },
    buildParts: buildLettersWithHolesSample,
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
    title: 'Shop Signage Pack',
    category: 'Signage & Display',
    description:
      'Six extruded foam letters and graphic icons loaded slightly rotated and scattered — click Optimize Path to align sharp corners into a clean continuous chain.',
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
