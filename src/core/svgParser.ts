import type { ImportUnit, PartContour, Point2D } from '../types/cad';
import {
  chainOpenPathsIntoContours,
  createPartContour,
  getBoundingBox,
  groupContoursIntoPartsWithHoles,
  signedPolygonArea,
} from './geometry';

type Matrix = [number, number, number, number, number, number]; // [a, b, c, d, e, f]

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

function mulMatrix(m1: Matrix, m2: Matrix): Matrix {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyMatrix(m: Matrix, p: Point2D): Point2D {
  return {
    x: m[0] * p.x + m[2] * p.y + m[4],
    y: m[1] * p.x + m[3] * p.y + m[5],
  };
}

function parseTransform(attr: string | null): Matrix {
  if (!attr) return IDENTITY;
  let mat: Matrix = IDENTITY;
  const regex = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(attr)) !== null) {
    const fn = match[1].toLowerCase();
    const nums = match[2]
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(Number);
    if (nums.some((v) => !Number.isFinite(v))) continue;

    let m: Matrix = IDENTITY;
    if (fn === 'matrix' && nums.length >= 6) {
      m = [nums[0], nums[1], nums[2], nums[3], nums[4], nums[5]];
    } else if (fn === 'translate') {
      m = [1, 0, 0, 1, nums[0] ?? 0, nums[1] ?? 0];
    } else if (fn === 'scale') {
      const sx = nums[0] ?? 1;
      const sy = nums[1] ?? sx;
      m = [sx, 0, 0, sy, 0, 0];
    } else if (fn === 'rotate') {
      const rad = ((nums[0] ?? 0) * Math.PI) / 180;
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      const rot: Matrix = [c, s, -s, c, 0, 0];
      if (nums.length >= 3) {
        const cx = nums[1];
        const cy = nums[2];
        m = mulMatrix(mulMatrix([1, 0, 0, 1, cx, cy], rot), [1, 0, 0, 1, -cx, -cy]);
      } else {
        m = rot;
      }
    } else if (fn === 'skewx') {
      m = [1, 0, Math.tan(((nums[0] ?? 0) * Math.PI) / 180), 1, 0, 0];
    } else if (fn === 'skewy') {
      m = [1, Math.tan(((nums[0] ?? 0) * Math.PI) / 180), 0, 1, 0, 0];
    }
    mat = mulMatrix(mat, m);
  }
  return mat;
}

function parseLengthAttr(raw: string | null): { value: number; unit: string } | null {
  if (!raw) return null;
  const m = raw.trim().match(/^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([a-z%]*)$/i);
  if (!m) return null;
  return { value: Number(m[1]), unit: m[2].toLowerCase() };
}

function unitToMmFactor(unit: string): number {
  switch (unit) {
    case 'mm':
      return 1;
    case 'cm':
      return 10;
    case 'm':
      return 1000;
    case 'in':
      return 25.4;
    case 'pt':
      return 25.4 / 72;
    case 'pc':
      return 25.4 / 6;
    case 'px':
    default:
      return 25.4 / 96;
  }
}

function flattenCubic(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  segments = 14,
): Point2D[] {
  const pts: Point2D[] = [];
  for (let i = 1; i <= segments; i++) {
    const t = i / segments;
    const mt = 1 - t;
    pts.push({
      x: mt * mt * mt * p0.x + 3 * mt * mt * t * p1.x + 3 * mt * t * t * p2.x + t * t * t * p3.x,
      y: mt * mt * mt * p0.y + 3 * mt * mt * t * p1.y + 3 * mt * t * t * p2.y + t * t * t * p3.y,
    });
  }
  return pts;
}

function flattenQuadratic(p0: Point2D, p1: Point2D, p2: Point2D, segments = 10): Point2D[] {
  const pts: Point2D[] = [];
  for (let i = 1; i <= segments; i++) {
    const t = i / segments;
    const mt = 1 - t;
    pts.push({
      x: mt * mt * p0.x + 2 * mt * t * p1.x + t * t * p2.x,
      y: mt * mt * p0.y + 2 * mt * t * p1.y + t * t * p2.y,
    });
  }
  return pts;
}

/** SVG elliptical arc endpoint-to-center parameterization (W3C SVG 1.1 Appendix F.6) */
function flattenSvgArc(
  p0: Point2D,
  rxRaw: number,
  ryRaw: number,
  xAxisRotationDeg: number,
  largeArcFlag: number,
  sweepFlag: number,
  p1: Point2D,
): Point2D[] {
  if (Math.hypot(p1.x - p0.x, p1.y - p0.y) < 1e-6) return [];
  let rx = Math.abs(rxRaw);
  let ry = Math.abs(ryRaw);
  if (rx < 1e-6 || ry < 1e-6) return [p1];

  const phi = (xAxisRotationDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);

  const dx = (p0.x - p1.x) * 0.5;
  const dy = (p0.y - p1.y) * 0.5;
  const x1p = cosPhi * dx + sinPhi * dy;
  const y1p = -sinPhi * dx + cosPhi * dy;

  // Ensure radii are large enough
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    const sqrtL = Math.sqrt(lambda);
    rx *= sqrtL;
    ry *= sqrtL;
  }

  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const x1p2 = x1p * x1p;
  const y1p2 = y1p * y1p;
  const denom = rx2 * y1p2 + ry2 * x1p2;
  const num = Math.max(0, rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2);
  const sign = largeArcFlag === sweepFlag ? -1 : 1;
  const coef = sign * Math.sqrt(denom > 1e-12 ? num / denom : 0);

  const cxp = (coef * (rx * y1p)) / ry;
  const cyp = (coef * -(ry * x1p)) / rx;

  const cx = cosPhi * cxp - sinPhi * cyp + (p0.x + p1.x) * 0.5;
  const cy = sinPhi * cxp + cosPhi * cyp + (p0.y + p1.y) * 0.5;

  const vecAngle = (u: Point2D, v: Point2D) => {
    const dot = u.x * v.x + u.y * v.y;
    const det = u.x * v.y - u.y * v.x;
    return Math.atan2(det, dot);
  };

  const u = { x: (x1p - cxp) / rx, y: (y1p - cyp) / ry };
  const v = { x: (-x1p - cxp) / rx, y: (-y1p - cyp) / ry };
  const theta1 = vecAngle({ x: 1, y: 0 }, u);
  let dTheta = vecAngle(u, v);

  if (sweepFlag === 0 && dTheta > 0) dTheta -= Math.PI * 2;
  if (sweepFlag === 1 && dTheta < 0) dTheta += Math.PI * 2;

  const steps = Math.max(6, Math.min(48, Math.ceil(Math.abs(dTheta) / (Math.PI / 16))));
  const pts: Point2D[] = [];
  for (let i = 1; i <= steps; i++) {
    const th = theta1 + (dTheta * i) / steps;
    const xr = rx * Math.cos(th);
    const yr = ry * Math.sin(th);
    pts.push({
      x: cx + cosPhi * xr - sinPhi * yr,
      y: cy + sinPhi * xr + cosPhi * yr,
    });
  }
  return pts;
}

function tokenizeSvgPath(d: string): string[] {
  const tokens: string[] = [];
  const regex = /[MmLlHhVvCcSsQqTtAaZz]|[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(d)) !== null) {
    tokens.push(m[0]);
  }
  return tokens;
}

function parseSvgPathData(d: string): Point2D[][] {
  const tokens = tokenizeSvgPath(d);
  const subpaths: Point2D[][] = [];
  let current: Point2D[] = [];
  let i = 0;
  let cmd = '';
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let lastCtrl: Point2D | null = null;
  let lastCmd = '';

  const isCmd = (tok: string) => /^[A-Za-z]$/.test(tok);
  const readNum = () => {
    const v = Number(tokens[i++]);
    return Number.isFinite(v) ? v : 0;
  };
  const readFlag = () => {
    const tok = tokens[i++];
    return Number(tok) !== 0 ? 1 : 0;
  };

  while (i < tokens.length) {
    if (isCmd(tokens[i])) {
      cmd = tokens[i++];
    } else if (cmd === 'M') {
      cmd = 'L';
    } else if (cmd === 'm') {
      cmd = 'l';
    }

    switch (cmd) {
      case 'M':
      case 'm': {
        if (current.length > 0) subpaths.push(current);
        const x = readNum() + (cmd === 'm' ? cx : 0);
        const y = readNum() + (cmd === 'm' ? cy : 0);
        cx = sx = x;
        cy = sy = y;
        current = [{ x, y }];
        lastCtrl = null;
        break;
      }
      case 'L':
      case 'l': {
        const x = readNum() + (cmd === 'l' ? cx : 0);
        const y = readNum() + (cmd === 'l' ? cy : 0);
        current.push({ x, y });
        cx = x;
        cy = y;
        lastCtrl = null;
        break;
      }
      case 'H':
      case 'h': {
        const x = readNum() + (cmd === 'h' ? cx : 0);
        current.push({ x, y: cy });
        cx = x;
        lastCtrl = null;
        break;
      }
      case 'V':
      case 'v': {
        const y = readNum() + (cmd === 'v' ? cy : 0);
        current.push({ x: cx, y });
        cy = y;
        lastCtrl = null;
        break;
      }
      case 'C':
      case 'c': {
        const rel = cmd === 'c';
        const p1 = { x: readNum() + (rel ? cx : 0), y: readNum() + (rel ? cy : 0) };
        const p2 = { x: readNum() + (rel ? cx : 0), y: readNum() + (rel ? cy : 0) };
        const p3 = { x: readNum() + (rel ? cx : 0), y: readNum() + (rel ? cy : 0) };
        current.push(...flattenCubic({ x: cx, y: cy }, p1, p2, p3));
        lastCtrl = p2;
        cx = p3.x;
        cy = p3.y;
        break;
      }
      case 'S':
      case 's': {
        const rel = cmd === 's';
        const p1 =
          lastCtrl && /^[CcSs]$/.test(lastCmd)
            ? { x: 2 * cx - lastCtrl.x, y: 2 * cy - lastCtrl.y }
            : { x: cx, y: cy };
        const p2 = { x: readNum() + (rel ? cx : 0), y: readNum() + (rel ? cy : 0) };
        const p3 = { x: readNum() + (rel ? cx : 0), y: readNum() + (rel ? cy : 0) };
        current.push(...flattenCubic({ x: cx, y: cy }, p1, p2, p3));
        lastCtrl = p2;
        cx = p3.x;
        cy = p3.y;
        break;
      }
      case 'Q':
      case 'q': {
        const rel = cmd === 'q';
        const p1 = { x: readNum() + (rel ? cx : 0), y: readNum() + (rel ? cy : 0) };
        const p2 = { x: readNum() + (rel ? cx : 0), y: readNum() + (rel ? cy : 0) };
        current.push(...flattenQuadratic({ x: cx, y: cy }, p1, p2));
        lastCtrl = p1;
        cx = p2.x;
        cy = p2.y;
        break;
      }
      case 'T':
      case 't': {
        const rel = cmd === 't';
        const p1: Point2D =
          lastCtrl && /^[QqTt]$/.test(lastCmd)
            ? { x: 2 * cx - lastCtrl.x, y: 2 * cy - lastCtrl.y }
            : { x: cx, y: cy };
        const p2 = { x: readNum() + (rel ? cx : 0), y: readNum() + (rel ? cy : 0) };
        current.push(...flattenQuadratic({ x: cx, y: cy }, p1, p2));
        lastCtrl = p1;
        cx = p2.x;
        cy = p2.y;
        break;
      }
      case 'A':
      case 'a': {
        const rel = cmd === 'a';
        const rx = readNum();
        const ry = readNum();
        const xRot = readNum();
        const largeArc = readFlag();
        const sweep = readFlag();
        const ex = readNum() + (rel ? cx : 0);
        const ey = readNum() + (rel ? cy : 0);
        current.push(...flattenSvgArc({ x: cx, y: cy }, rx, ry, xRot, largeArc, sweep, { x: ex, y: ey }));
        cx = ex;
        cy = ey;
        lastCtrl = null;
        break;
      }
      case 'Z':
      case 'z': {
        if (current.length > 0) {
          current.push({ x: sx, y: sy });
          subpaths.push(current);
          current = [];
        }
        cx = sx;
        cy = sy;
        lastCtrl = null;
        break;
      }
      default: {
        i++;
        break;
      }
    }
    lastCmd = cmd;
  }

  if (current.length > 0) subpaths.push(current);
  return subpaths;
}

function parsePointsAttr(raw: string | null): Point2D[] {
  if (!raw) return [];
  const nums = raw
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number);
  const pts: Point2D[] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) {
    if (Number.isFinite(nums[i]) && Number.isFinite(nums[i + 1])) {
      pts.push({ x: nums[i], y: nums[i + 1] });
    }
  }
  return pts;
}

function rectToPoints(el: Element): Point2D[] {
  const x = Number(el.getAttribute('x') ?? 0);
  const y = Number(el.getAttribute('y') ?? 0);
  const w = Number(el.getAttribute('width') ?? 0);
  const h = Number(el.getAttribute('height') ?? 0);
  if (!(w > 0 && h > 0)) return [];
  let rx = Number(el.getAttribute('rx') ?? 0);
  let ry = Number(el.getAttribute('ry') ?? 0);
  if (rx > 0 && ry === 0) ry = rx;
  if (ry > 0 && rx === 0) rx = ry;
  rx = Math.min(rx, w * 0.5);
  ry = Math.min(ry, h * 0.5);
  if (rx <= 0.01 && ry <= 0.01) {
    return [
      { x, y },
      { x: x + w, y },
      { x: x + w, y: y + h },
      { x, y: y + h },
      { x, y },
    ];
  }
  const pts: Point2D[] = [];
  const corners = [
    { cx: x + w - rx, cy: y + ry, start: -Math.PI / 2, end: 0 },
    { cx: x + w - rx, cy: y + h - ry, start: 0, end: Math.PI / 2 },
    { cx: x + rx, cy: y + h - ry, start: Math.PI / 2, end: Math.PI },
    { cx: x + rx, cy: y + ry, start: Math.PI, end: (3 * Math.PI) / 2 },
  ];
  for (const c of corners) {
    for (let s = 0; s <= 6; s++) {
      const a = c.start + ((c.end - c.start) * s) / 6;
      pts.push({ x: c.cx + rx * Math.cos(a), y: c.cy + ry * Math.sin(a) });
    }
  }
  pts.push({ ...pts[0] });
  return pts;
}

function ellipseToPoints(cx: number, cy: number, rx: number, ry: number, segs = 40): Point2D[] {
  if (!(rx > 0 && ry > 0)) return [];
  const pts: Point2D[] = [];
  for (let i = 0; i <= segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    pts.push({ x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a) });
  }
  return pts;
}

export interface ParseResult {
  parts: PartContour[];
  detectedUnit: string;
  recognizedUnit: ImportUnit | null;
  warnings: string[];
}

function mapSvgUnitToImportUnit(unit: string): ImportUnit | null {
  switch (unit) {
    case 'mm':
      return 'mm';
    case 'cm':
      return 'cm';
    case 'in':
      return 'in';
    case 'px':
      return 'px96';
    default:
      return null;
  }
}

export function parseSvgToParts(
  svgText: string,
  fileName: string,
  unitOverride: ImportUnit,
  minCornerAngleDeg: number,
  startingOrder: number,
  bedWidth: number,
  bedHeight: number,
): ParseResult {
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgText, 'image/svg+xml');
  const parseError = doc.querySelector('parsererror');
  if (parseError) {
    throw new Error('Invalid SVG file syntax. Make sure the file is well-formed XML.');
  }
  const svgEl = doc.querySelector('svg');
  if (!svgEl) {
    throw new Error('No <svg> root element found in the file.');
  }

  // Determine mm per SVG user unit
  const widthAttr = parseLengthAttr(svgEl.getAttribute('width'));
  const heightAttr = parseLengthAttr(svgEl.getAttribute('height'));
  const viewBoxRaw = svgEl.getAttribute('viewBox');
  let autoFactor = 25.4 / 96;
  let detectedUnit = 'px @96dpi';
  let recognizedUnit: ImportUnit | null = null;

  if (widthAttr && widthAttr.unit) {
    recognizedUnit = mapSvgUnitToImportUnit(widthAttr.unit);
    const physicalMm = widthAttr.value * unitToMmFactor(widthAttr.unit);
    if (viewBoxRaw) {
      const vb = viewBoxRaw.trim().split(/[\s,]+/).map(Number);
      if (vb.length === 4 && vb[2] > 0) {
        autoFactor = physicalMm / vb[2];
        detectedUnit = `${widthAttr.unit} (viewBox mapped)`;
      } else {
        autoFactor = unitToMmFactor(widthAttr.unit);
        detectedUnit = widthAttr.unit;
      }
    } else {
      autoFactor = unitToMmFactor(widthAttr.unit);
      detectedUnit = widthAttr.unit;
    }
  } else if (heightAttr && heightAttr.unit) {
    recognizedUnit = mapSvgUnitToImportUnit(heightAttr.unit);
    const physicalMm = heightAttr.value * unitToMmFactor(heightAttr.unit);
    if (viewBoxRaw) {
      const vb = viewBoxRaw.trim().split(/[\s,]+/).map(Number);
      if (vb.length === 4 && vb[3] > 0) {
        autoFactor = physicalMm / vb[3];
        detectedUnit = `${heightAttr.unit} (viewBox mapped)`;
      } else {
        autoFactor = unitToMmFactor(heightAttr.unit);
        detectedUnit = heightAttr.unit;
      }
    } else {
      autoFactor = unitToMmFactor(heightAttr.unit);
      detectedUnit = heightAttr.unit;
    }
  } else if (viewBoxRaw) {
    // Common CAD exports use mm viewBox directly when width is omitted
    detectedUnit = 'px @96dpi (no unit)';
    autoFactor = 25.4 / 96;
  }

  let scaleMm = autoFactor;
  if (unitOverride !== 'auto') {
    if (recognizedUnit && unitOverride === recognizedUnit) {
      scaleMm = autoFactor;
    } else if (unitOverride === 'mm') {
      scaleMm = 1;
      detectedUnit = 'mm (override)';
    } else if (unitOverride === 'cm') {
      scaleMm = 10;
      detectedUnit = 'cm (override)';
    } else if (unitOverride === 'in') {
      scaleMm = 25.4;
      detectedUnit = 'in (override)';
    } else if (unitOverride === 'px96') {
      scaleMm = 25.4 / 96;
      detectedUnit = 'px @96dpi (override)';
    }
  }

  const rawPaths: { name: string; pts: Point2D[] }[] = [];
  const skipTags = new Set(['defs', 'clippath', 'mask', 'pattern', 'symbol', 'title', 'desc', 'metadata']);

  let shapeCounter = 0;
  function walk(node: Element, parentMat: Matrix) {
    const tag = node.tagName.toLowerCase();
    if (skipTags.has(tag)) return;
    if (node.getAttribute('display') === 'none' || node.getAttribute('visibility') === 'hidden') return;

    const localMat = parseTransform(node.getAttribute('transform'));
    const mat = mulMatrix(parentMat, localMat);
    const idLabel = node.getAttribute('id') || '';

    if (tag === 'path') {
      const d = node.getAttribute('d');
      if (d) {
        const subpaths = parseSvgPathData(d);
        subpaths.forEach((sp, idx) => {
          if (sp.length >= 2) {
            shapeCounter++;
            rawPaths.push({
              name: idLabel ? (subpaths.length > 1 ? `${idLabel}_${idx + 1}` : idLabel) : `Path ${shapeCounter}`,
              pts: sp.map((p) => applyMatrix(mat, p)),
            });
          }
        });
      }
      return;
    }

    if (tag === 'rect') {
      const pts = rectToPoints(node);
      if (pts.length >= 3) {
        shapeCounter++;
        rawPaths.push({
          name: idLabel || `Rect ${shapeCounter}`,
          pts: pts.map((p) => applyMatrix(mat, p)),
        });
      }
      return;
    }

    if (tag === 'polygon') {
      const pts = parsePointsAttr(node.getAttribute('points'));
      if (pts.length >= 3) {
        pts.push({ ...pts[0] });
        shapeCounter++;
        rawPaths.push({
          name: idLabel || `Polygon ${shapeCounter}`,
          pts: pts.map((p) => applyMatrix(mat, p)),
        });
      }
      return;
    }

    if (tag === 'polyline') {
      const pts = parsePointsAttr(node.getAttribute('points'));
      if (pts.length >= 2) {
        shapeCounter++;
        rawPaths.push({
          name: idLabel || `Polyline ${shapeCounter}`,
          pts: pts.map((p) => applyMatrix(mat, p)),
        });
      }
      return;
    }

    if (tag === 'circle') {
      const cx = Number(node.getAttribute('cx') ?? 0);
      const cy = Number(node.getAttribute('cy') ?? 0);
      const r = Number(node.getAttribute('r') ?? 0);
      const pts = ellipseToPoints(cx, cy, r, r, 48);
      if (pts.length >= 3) {
        shapeCounter++;
        rawPaths.push({
          name: idLabel || `Circle ${shapeCounter}`,
          pts: pts.map((p) => applyMatrix(mat, p)),
        });
      }
      return;
    }

    if (tag === 'ellipse') {
      const cx = Number(node.getAttribute('cx') ?? 0);
      const cy = Number(node.getAttribute('cy') ?? 0);
      const rx = Number(node.getAttribute('rx') ?? 0);
      const ry = Number(node.getAttribute('ry') ?? 0);
      const pts = ellipseToPoints(cx, cy, rx, ry, 48);
      if (pts.length >= 3) {
        shapeCounter++;
        rawPaths.push({
          name: idLabel || `Ellipse ${shapeCounter}`,
          pts: pts.map((p) => applyMatrix(mat, p)),
        });
      }
      return;
    }

    if (tag === 'line') {
      const x1 = Number(node.getAttribute('x1') ?? 0);
      const y1 = Number(node.getAttribute('y1') ?? 0);
      const x2 = Number(node.getAttribute('x2') ?? 0);
      const y2 = Number(node.getAttribute('y2') ?? 0);
      shapeCounter++;
      rawPaths.push({
        name: idLabel || `Line ${shapeCounter}`,
        pts: [applyMatrix(mat, { x: x1, y: y1 }), applyMatrix(mat, { x: x2, y: y2 })],
      });
      return;
    }

    for (const child of Array.from(node.children)) {
      walk(child, mat);
    }
  }

  walk(svgEl, IDENTITY);

  if (rawPaths.length === 0) {
    const skipped = doc.querySelectorAll('text, image').length;
    const hint = skipped > 0
      ? ` This SVG contains ${skipped} text or image element(s); convert text to paths before importing.`
      : '';
    throw new Error(`No vector shapes found in this SVG file.${hint}`);
  }

  // Convert SVG Y-down to CNC Y-up and scale to millimeters
  const allPts = rawPaths.flatMap((r) => r.pts);
  const rawBb = getBoundingBox(allPts);

  const scaledPaths = rawPaths.map((r) =>
    r.pts.map((p) => ({
      x: (p.x - rawBb.minX) * scaleMm,
      y: (rawBb.maxY - p.y) * scaleMm,
    })),
  );

  const chained = chainOpenPathsIntoContours(scaledPaths, 1.0);
  const validContours = chained.filter((poly) => Math.abs(signedPolygonArea(poly)) > 1.0);

  if (validContours.length === 0) {
    throw new Error('SVG contains only open strokes or contours smaller than 1 mm².');
  }

  // Place the imported group at the bed origin (lower-left).
  const combinedBb = getBoundingBox(validContours.flat());
  const offsetX = -combinedBb.minX;
  const offsetY = -combinedBb.minY;

  const baseName = fileName.replace(/\.[^.]+$/, '') || 'SVG';
  const warnings: string[] = [];
  const skipped = doc.querySelectorAll("text, image").length;
  if (skipped > 0) {
    warnings.push(`Skipped ${skipped} text or image element(s). Convert text to paths before exporting the SVG.`);
  }

  if (combinedBb.width > bedWidth || combinedBb.height > bedHeight) {
    warnings.push(
      `Imported group (${combinedBb.width.toFixed(0)} × ${combinedBb.height.toFixed(0)} mm) exceeds the ${bedWidth} × ${bedHeight} mm bed. Try switching import units.`,
    );
  }

  const grouped = groupContoursIntoPartsWithHoles(
    validContours.map((pts, idx) => ({
      pts: pts.map((p) => ({ x: p.x + offsetX, y: p.y + offsetY })),
      name: rawPaths[idx]?.name && rawPaths.length === validContours.length
        ? `${baseName} · ${rawPaths[idx].name}`
        : undefined,
    })),
  );

  const stamp = Date.now();
  const parts: PartContour[] = grouped.map((item, idx) => {
    const holeSuffix = item.holes.length > 0 ? ` (${item.holes.length}h)` : '';
    return createPartContour({
      id: `svg_${stamp}_${idx}`,
      name: (item.name || `${baseName} #${idx + 1}`) + holeSuffix,
      source: 'SVG',
      rawPoints: item.outer,
      rawHoles: item.holes,
      order: startingOrder + idx,
      minCornerAngleDeg,
    });
  });

  return { parts, detectedUnit, recognizedUnit, warnings };
}
