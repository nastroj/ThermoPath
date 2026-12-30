import type { ImportUnit, PartContour, Point2D } from '../types/cad';
import {
  chainOpenPathsIntoContours,
  createPartContour,
  getBoundingBox,
  groupContoursIntoPartsWithHoles,
  signedPolygonArea,
} from './geometry';
import type { ParseResult } from './svgParser';

interface DxfPair {
  code: number;
  value: string;
}

function parseDxfPairs(text: string): DxfPair[] {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const pairs: DxfPair[] = [];
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = Number(lines[i].trim());
    if (!Number.isFinite(code)) continue;
    pairs.push({ code, value: lines[i + 1].trim() });
  }
  return pairs;
}

function insunitsToMm(code: number): { factor: number; label: string; recognizedUnit: ImportUnit | null } {
  switch (code) {
    case 1:
      return { factor: 25.4, label: 'in ($INSUNITS=1)', recognizedUnit: 'in' };
    case 2:
      return { factor: 304.8, label: 'ft ($INSUNITS=2)', recognizedUnit: null };
    case 4:
      return { factor: 1, label: 'mm ($INSUNITS=4)', recognizedUnit: 'mm' };
    case 5:
      return { factor: 10, label: 'cm ($INSUNITS=5)', recognizedUnit: 'cm' };
    case 6:
      return { factor: 1000, label: 'm ($INSUNITS=6)', recognizedUnit: null };
    default:
      return { factor: 1, label: 'mm (assumed)', recognizedUnit: null };
  }
}

/** Expand a DXF bulge segment (signed tan(theta/4)) between p1 and p2 into arc points */
function expandBulge(p1: Point2D, p2: Point2D, bulge: number): Point2D[] {
  if (Math.abs(bulge) < 1e-4) return [p2];
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const chord = Math.hypot(dx, dy);
  if (chord < 1e-6) return [p2];

  const theta = 4 * Math.atan(bulge);
  const sinHalf = Math.sin(theta * 0.5);
  if (Math.abs(sinHalf) < 1e-6) return [p2];

  const radius = chord / (2 * Math.abs(sinHalf));
  const midX = (p1.x + p2.x) * 0.5;
  const midY = (p1.y + p2.y) * 0.5;
  const distToCenter = Math.sqrt(Math.max(0, radius * radius - (chord * chord) * 0.25));
  const sign = bulge > 0 ? 1 : -1;
  // Normal direction to chord
  const nx = -dy / chord;
  const ny = dx / chord;
  // Flip offset side if |theta| > PI
  const side = Math.abs(theta) > Math.PI ? -sign : sign;
  const cx = midX + nx * distToCenter * side;
  const cy = midY + ny * distToCenter * side;

  const startAngle = Math.atan2(p1.y - cy, p1.x - cx);
  const steps = Math.max(4, Math.min(36, Math.ceil(Math.abs(theta) / (Math.PI / 16))));
  const pts: Point2D[] = [];
  for (let i = 1; i <= steps; i++) {
    const a = startAngle + (theta * i) / steps;
    pts.push({ x: cx + radius * Math.cos(a), y: cy + radius * Math.sin(a) });
  }
  return pts;
}

function buildPolylineWithBulges(
  verts: { x: number; y: number; bulge: number }[],
  closed: boolean,
): Point2D[] {
  if (verts.length < 2) return [];
  const pts: Point2D[] = [{ x: verts[0].x, y: verts[0].y }];
  const count = closed ? verts.length : verts.length - 1;
  for (let i = 0; i < count; i++) {
    const v1 = verts[i];
    const v2 = verts[(i + 1) % verts.length];
    pts.push(...expandBulge(v1, v2, v1.bulge));
  }
  return pts;
}

/** Sample a DXF SPLINE entity cleanly from its control points or fit points */
function sampleSplinePoints(
  controlPts: Point2D[],
  fitPts: Point2D[],
  degree: number,
  knots: number[],
  closed: boolean,
): Point2D[] {
  if (controlPts.length >= 2 && knots.length === controlPts.length + degree + 1) {
    const n = controlPts.length - 1;
    const p = degree;
    const tMin = knots[p];
    const tMax = knots[n + 1];
    const samples = Math.max(24, controlPts.length * 8);

    const basis = (i: number, k: number, t: number): number => {
      if (k === 0) {
        return t >= knots[i] && t < knots[i + 1] ? 1 : 0;
      }
      const d1 = knots[i + k] - knots[i];
      const d2 = knots[i + k + 1] - knots[i + 1];
      let res = 0;
      if (d1 > 1e-12) res += ((t - knots[i]) / d1) * basis(i, k - 1, t);
      if (d2 > 1e-12) res += ((knots[i + k + 1] - t) / d2) * basis(i + 1, k - 1, t);
      return res;
    };

    const out: Point2D[] = [];
    for (let s = 0; s <= samples; s++) {
      const t = s === samples ? tMax - 1e-9 : tMin + ((tMax - tMin) * s) / samples;
      let x = 0;
      let y = 0;
      for (let i = 0; i <= n; i++) {
        const b = basis(i, p, t);
        x += b * controlPts[i].x;
        y += b * controlPts[i].y;
      }
      out.push({ x, y });
    }
    if (closed && out.length > 0) out.push({ ...out[0] });
    return out;
  }

  const base = fitPts.length >= 2 ? fitPts : controlPts;
  if (base.length < 2) return [];
  const out = base.map((p) => ({ x: p.x, y: p.y }));
  if (closed) out.push({ ...out[0] });
  return out;
}

export function parseDxfToParts(
  dxfText: string,
  fileName: string,
  unitOverride: ImportUnit,
  minCornerAngleDeg: number,
  startingOrder: number,
  bedWidth: number,
  bedHeight: number,
): ParseResult {
  const pairs = parseDxfPairs(dxfText);
  if (pairs.length < 4) {
    throw new Error('File does not look like a valid ASCII DXF document.');
  }

  let section = '';
  let insunits = 4; // default mm
  const rawPaths: Point2D[][] = [];
  const blocks = new Map<string, { paths: Point2D[][]; base: Point2D }>();
  let block: { name: string; base: Point2D; start: number } | null = null;
  const missingBlocks = new Set<string>();
  const skippedTextEntities = new Set<string>();

  for (let i = 0; i < pairs.length; ) {
    const p = pairs[i];

    if (p.code === 0 && p.value === 'SECTION' && i + 1 < pairs.length && pairs[i + 1].code === 2) {
      section = pairs[i + 1].value.toUpperCase();
      i += 2;
      continue;
    }

    if (p.code === 0 && p.value === 'ENDSEC') {
      section = '';
      i++;
      continue;
    }

    if (section === 'HEADER' && p.code === 9 && p.value.toUpperCase() === '$INSUNITS') {
      if (i + 1 < pairs.length && pairs[i + 1].code === 70) {
        insunits = Number(pairs[i + 1].value) || 0;
        i += 2;
        continue;
      }
    }

    if ((section === 'ENTITIES' || section === 'BLOCKS') && p.code === 0) {
      const entityType = p.value.toUpperCase();
      i++;

      // Gather group codes until next code === 0
      const entityStart = i;
      while (i < pairs.length && pairs[i].code !== 0) {
        i++;
      }
      const attrs = pairs.slice(entityStart, i);

      const text = (code: number) => attrs.find((a) => a.code === code)?.value;
      const num = (code: number, fallback = 0) => Number(text(code) ?? fallback);

      if (entityType === 'BLOCK') {
        block = { name: text(2) ?? '', base: { x: num(10), y: num(20) }, start: rawPaths.length };
      } else if (entityType === 'ENDBLK') {
        if (block) blocks.set(block.name, { base: block.base, paths: rawPaths.splice(block.start) });
        block = null;
      } else if (entityType === 'INSERT') {
        const source = blocks.get(text(2) ?? '');
        if (!source) {
          missingBlocks.add(text(2) ?? '?');
          continue;
        }
        const angle = (num(50) * Math.PI) / 180;
        const cos = Math.cos(angle);
        const sin = Math.sin(angle);
        const columns = Math.max(1, num(70, 1));
        const rows = Math.max(1, num(71, 1));
        for (let c = 0; c < columns; c++) {
          for (let r = 0; r < rows; r++) {
            for (const path of source.paths) {
              rawPaths.push(path.map((pt) => {
                const x = (pt.x - source.base.x) * num(41, 1) + c * num(44);
                const y = (pt.y - source.base.y) * num(42, 1) + r * num(45);
                return { x: num(10) + x * cos - y * sin, y: num(20) + x * sin + y * cos };
              }));
            }
          }
        }
      } else if (entityType === 'TEXT' || entityType === 'MTEXT' || entityType === 'ATTRIB' || entityType === 'ATTDEF') {
        skippedTextEntities.add(entityType);
      } else if (entityType === 'LINE') {
        let x1 = 0, y1 = 0, x2 = 0, y2 = 0;
        for (const a of attrs) {
          if (a.code === 10) x1 = Number(a.value);
          else if (a.code === 20) y1 = Number(a.value);
          else if (a.code === 11) x2 = Number(a.value);
          else if (a.code === 21) y2 = Number(a.value);
        }
        rawPaths.push([{ x: x1, y: y1 }, { x: x2, y: y2 }]);
      } else if (entityType === 'LWPOLYLINE') {
        const verts: { x: number; y: number; bulge: number }[] = [];
        let flags = 0;
        let currentV: { x: number; y: number; bulge: number } | null = null;
        for (const a of attrs) {
          if (a.code === 70) flags = Number(a.value) || 0;
          else if (a.code === 10) {
            if (currentV) verts.push(currentV);
            currentV = { x: Number(a.value), y: 0, bulge: 0 };
          } else if (a.code === 20 && currentV) {
            currentV.y = Number(a.value);
          } else if (a.code === 42 && currentV) {
            currentV.bulge = Number(a.value) || 0;
          }
        }
        if (currentV) verts.push(currentV);
        const closed = (flags & 1) === 1;
        const pts = buildPolylineWithBulges(verts, closed);
        if (pts.length >= 2) rawPaths.push(pts);
      } else if (entityType === 'POLYLINE') {
        let flags = 0;
        for (const a of attrs) {
          if (a.code === 70) flags = Number(a.value) || 0;
        }
        const closed = (flags & 1) === 1;
        const verts: { x: number; y: number; bulge: number }[] = [];
        while (i < pairs.length) {
          const next = pairs[i];
          if (next.code === 0 && next.value.toUpperCase() === 'VERTEX') {
            i++;
            let vx = 0, vy = 0, bulge = 0;
            while (i < pairs.length && pairs[i].code !== 0) {
              if (pairs[i].code === 10) vx = Number(pairs[i].value);
              else if (pairs[i].code === 20) vy = Number(pairs[i].value);
              else if (pairs[i].code === 42) bulge = Number(pairs[i].value) || 0;
              i++;
            }
            verts.push({ x: vx, y: vy, bulge });
          } else if (next.code === 0 && next.value.toUpperCase() === 'SEQEND') {
            i++;
            while (i < pairs.length && pairs[i].code !== 0) i++;
            break;
          } else {
            break;
          }
        }
        const pts = buildPolylineWithBulges(verts, closed);
        if (pts.length >= 2) rawPaths.push(pts);
      } else if (entityType === 'CIRCLE') {
        let cx = 0, cy = 0, r = 0;
        for (const a of attrs) {
          if (a.code === 10) cx = Number(a.value);
          else if (a.code === 20) cy = Number(a.value);
          else if (a.code === 40) r = Number(a.value);
        }
        if (r > 0) {
          const segs = 48;
          const pts: Point2D[] = [];
          for (let s = 0; s <= segs; s++) {
            const ang = (s / segs) * Math.PI * 2;
            pts.push({ x: cx + r * Math.cos(ang), y: cy + r * Math.sin(ang) });
          }
          rawPaths.push(pts);
        }
      } else if (entityType === 'ARC') {
        let cx = 0, cy = 0, r = 0, sa = 0, ea = 0;
        for (const a of attrs) {
          if (a.code === 10) cx = Number(a.value);
          else if (a.code === 20) cy = Number(a.value);
          else if (a.code === 40) r = Number(a.value);
          else if (a.code === 50) sa = Number(a.value);
          else if (a.code === 51) ea = Number(a.value);
        }
        if (r > 0) {
          let sweep = ea - sa;
          if (sweep <= 0) sweep += 360;
          const segs = Math.max(6, Math.ceil(sweep / 8));
          const pts: Point2D[] = [];
          for (let s = 0; s <= segs; s++) {
            const ang = ((sa + (sweep * s) / segs) * Math.PI) / 180;
            pts.push({ x: cx + r * Math.cos(ang), y: cy + r * Math.sin(ang) });
          }
          rawPaths.push(pts);
        }
      } else if (entityType === 'ELLIPSE') {
        let cx = 0, cy = 0, mx = 1, my = 0, ratio = 1, startP = 0, endP = Math.PI * 2;
        for (const a of attrs) {
          if (a.code === 10) cx = Number(a.value);
          else if (a.code === 20) cy = Number(a.value);
          else if (a.code === 11) mx = Number(a.value);
          else if (a.code === 21) my = Number(a.value);
          else if (a.code === 40) ratio = Number(a.value);
          else if (a.code === 41) startP = Number(a.value);
          else if (a.code === 42) endP = Number(a.value);
        }
        const majorLen = Math.hypot(mx, my);
        const minorLen = majorLen * ratio;
        const rot = Math.atan2(my, mx);
        let sweep = endP - startP;
        if (sweep <= 0) sweep += Math.PI * 2;
        const segs = Math.max(16, Math.ceil((sweep / (Math.PI * 2)) * 48));
        const pts: Point2D[] = [];
        for (let s = 0; s <= segs; s++) {
          const t = startP + (sweep * s) / segs;
          const ex = majorLen * Math.cos(t);
          const ey = minorLen * Math.sin(t);
          pts.push({
            x: cx + ex * Math.cos(rot) - ey * Math.sin(rot),
            y: cy + ex * Math.sin(rot) + ey * Math.cos(rot),
          });
        }
        rawPaths.push(pts);
      } else if (entityType === 'SPLINE') {
        let degree = 3;
        let flags = 0;
        const knots: number[] = [];
        const controlPts: Point2D[] = [];
        const fitPts: Point2D[] = [];
        let pendingX: number | null = null;
        let pendingFitX: number | null = null;
        for (const a of attrs) {
          if (a.code === 70) flags = Number(a.value) || 0;
          else if (a.code === 71) degree = Number(a.value) || 3;
          else if (a.code === 40) knots.push(Number(a.value) || 0);
          else if (a.code === 10) pendingX = Number(a.value);
          else if (a.code === 20 && pendingX !== null) {
            controlPts.push({ x: pendingX, y: Number(a.value) });
            pendingX = null;
          } else if (a.code === 11) pendingFitX = Number(a.value);
          else if (a.code === 21 && pendingFitX !== null) {
            fitPts.push({ x: pendingFitX, y: Number(a.value) });
            pendingFitX = null;
          }
        }
        const pts = sampleSplinePoints(controlPts, fitPts, degree, knots, (flags & 1) === 1);
        if (pts.length >= 2) rawPaths.push(pts);
      }
      continue;
    }

    i++;
  }

  if (rawPaths.length === 0) {
    const textHint = skippedTextEntities.size > 0
      ? ` This file contains ${[...skippedTextEntities].join(', ')} text entities; convert text to outlines before importing.`
      : '';
    throw new Error(`No supported DXF geometry (including INSERT blocks) found.${textHint}`);
  }

  const auto = insunitsToMm(insunits);
  let scaleMm = auto.factor;
  let detectedUnit = auto.label;
  if (unitOverride === 'mm') {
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

  const scaledPaths = rawPaths.map((path) =>
    path.map((pt) => ({ x: pt.x * scaleMm, y: pt.y * scaleMm })),
  );

  const gaps: number[] = [];
  const seen = new Set<string>();
  const uniquePaths = scaledPaths.filter((path) => {
    const points = path.map((pt) => `${pt.x.toFixed(2)},${pt.y.toFixed(2)}`);
    const forward = points.join(';');
    const backward = [...points].reverse().join(';');
    const key = forward < backward ? forward : backward;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const chained = chainOpenPathsIntoContours(uniquePaths, 1.0, (g) => gaps.push(g));
  const validContours = chained.filter((poly) => Math.abs(signedPolygonArea(poly)) > 1.0);

  if (validContours.length === 0) {
    throw new Error('DXF contains only open strokes or shapes smaller than 1 mm².');
  }

  const combinedBb = getBoundingBox(validContours.flat());
  const offsetX = -combinedBb.minX;
  const offsetY = -combinedBb.minY;

  const baseName = fileName.replace(/\.[^.]+$/, '') || 'DXF';
  const warnings: string[] = [];
  const duplicates = scaledPaths.length - uniquePaths.length;
  if (duplicates > 0) warnings.push(`Removed ${duplicates} duplicate line(s) or shape(s).`);
  if (missingBlocks.size > 0) warnings.push(`Skipped missing block(s): ${[...missingBlocks].join(', ')}.`);
  if (skippedTextEntities.size > 0) {
    warnings.push(`Skipped ${[...skippedTextEntities].join(', ')} text entities. Convert text to outlines before importing.`);
  }
  if (gaps.length > 0) {
    warnings.push(
      `${gaps.length} open contour(s) were closed with a straight line (largest gap ${Math.max(...gaps).toFixed(1)} mm). Check the drawing before cutting.`,
    );
  }

  if (combinedBb.width > bedWidth || combinedBb.height > bedHeight) {
    warnings.push(
      `Imported group (${combinedBb.width.toFixed(0)} × ${combinedBb.height.toFixed(0)} mm) exceeds the ${bedWidth} × ${bedHeight} mm bed. Try switching import units.`,
    );
  }

  const grouped = groupContoursIntoPartsWithHoles(
    validContours.map((pts) => ({
      pts: pts.map((p) => ({ x: p.x + offsetX, y: p.y + offsetY })),
    })),
  );

  const stamp = Date.now();
  const parts: PartContour[] = grouped.map((item, idx) => {
    const holeSuffix = item.holes.length > 0 ? ` (${item.holes.length}h)` : '';
    return createPartContour({
      id: `dxf_${stamp}_${idx}`,
      name: `${baseName} #${idx + 1}${holeSuffix}`,
      source: 'DXF',
      rawPoints: item.outer,
      rawHoles: item.holes,
      order: startingOrder + idx,
      minCornerAngleDeg,
    });
  });

  return { parts, detectedUnit, recognizedUnit: auto.recognizedUnit, warnings };
}
