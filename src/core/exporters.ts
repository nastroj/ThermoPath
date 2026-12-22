import type { ComputedToolpath, MachineSettings, PartContour, Point2D } from '../types/cad';
import { getWorldHoles, getWorldPoints } from './geometry';

const fmt = (n: number) => n.toFixed(3);

function expandPolylineWithDwells(
  toolpath: ComputedToolpath,
  settings: MachineSettings,
): Point2D[] {
  if (settings.cornerDwellMs <= 0 || toolpath.dwellEvents.length === 0) {
    return toolpath.polyline;
  }
  const dwellByVertex = new Map<number, number>();
  for (const ev of toolpath.dwellEvents) {
    const repeats = Math.max(1, Math.min(10, Math.round(ev.dwellMs / 100)));
    dwellByVertex.set(ev.vertexIndex, Math.max(dwellByVertex.get(ev.vertexIndex) ?? 0, repeats));
  }
  if (dwellByVertex.size === 0) return toolpath.polyline;

  const out: Point2D[] = [];
  for (let i = 0; i < toolpath.polyline.length; i++) {
    const pt = toolpath.polyline[i];
    out.push(pt);
    const repeats = dwellByVertex.get(i) ?? 0;
    for (let r = 0; r < repeats; r++) {
      out.push(pt);
    }
  }
  return out;
}

/**
 * Generates an AutoCAD R12 (AC1009) ASCII DXF with millimeters ($INSUNITS = 4)
 * containing the single continuous hot-wire cut path as a POLYLINE on layer CUT_PATH,
 * optionally accompanied by the machine bed outline and reference part contours.
 */
export function generateDxfExport(
  parts: PartContour[],
  toolpath: ComputedToolpath,
  settings: MachineSettings,
): string {
  const lines: string[] = [];

  const push = (code: number, value: string | number) => {
    lines.push(String(code), String(value));
  };

  // HEADER section
  push(0, 'SECTION');
  push(2, 'HEADER');
  push(9, '$ACADVER');
  push(1, 'AC1009');
  push(9, '$INSUNITS');
  push(70, 4); // Millimeters
  push(9, '$EXTMIN');
  push(10, fmt(0));
  push(20, fmt(0));
  push(30, fmt(0));
  push(9, '$EXTMAX');
  push(10, fmt(settings.bedWidth));
  push(20, fmt(settings.bedHeight));
  push(30, fmt(0));
  push(0, 'ENDSEC');

  // TABLES section (Layer definitions for CAD color clarity)
  push(0, 'SECTION');
  push(2, 'TABLES');
  push(0, 'TABLE');
  push(2, 'LAYER');
  push(70, 3);

  const writeLayer = (name: string, aciColor: number) => {
    push(0, 'LAYER');
    push(2, name);
    push(70, 0);
    push(62, aciColor);
    push(6, 'CONTINUOUS');
  };

  writeLayer('CUT_PATH', 30); // Thermal orange
  if (settings.includeRefPartsInExport) writeLayer('PARTS_REF', 5); // Cobalt blue
  if (settings.includeBedBoundsInExport) writeLayer('BED_BOUNDS', 8); // Subtle slate gray

  push(0, 'ENDTAB');
  push(0, 'ENDSEC');

  const writePolyline = (pts: Point2D[], layer: string, closed = false) => {
    if (pts.length < 2) return;
    push(0, 'POLYLINE');
    push(8, layer);
    push(66, 1);
    push(10, '0.0');
    push(20, '0.0');
    push(30, '0.0');
    push(70, closed ? 1 : 0);
    for (const p of pts) {
      push(0, 'VERTEX');
      push(8, layer);
      push(10, fmt(p.x));
      push(20, fmt(p.y));
      push(30, '0.0');
    }
    push(0, 'SEQEND');
    push(8, layer);
  };

  // ENTITIES section
  push(0, 'SECTION');
  push(2, 'ENTITIES');

  if (settings.includeBedBoundsInExport) {
    writePolyline(
      [
        { x: 0, y: 0 },
        { x: settings.bedWidth, y: 0 },
        { x: settings.bedWidth, y: settings.bedHeight },
        { x: 0, y: settings.bedHeight },
      ],
      'BED_BOUNDS',
      true,
    );
  }

  if (settings.includeRefPartsInExport) {
    for (const part of parts) {
      writePolyline(getWorldPoints(part), 'PARTS_REF', true);
      for (const hole of getWorldHoles(part)) {
        writePolyline(hole, 'PARTS_REF', true);
      }
    }
  }

  // Primary continuous hot-wire cut path (with micro-dwell holds when configured)
  if (toolpath.polyline.length >= 2) {
    writePolyline(expandPolylineWithDwells(toolpath, settings), 'CUT_PATH', false);
  }

  push(0, 'ENDSEC');
  push(0, 'EOF');

  return lines.join('\n');
}

/**
 * Generates HPGL/PLT output for common plotter workflows
 * (40 plotter units per millimeter = 1016 DPI).
 */
export function generatePltExport(
  parts: PartContour[],
  toolpath: ComputedToolpath,
  settings: MachineSettings,
): string {
  const UNITS_PER_MM = 40;
  const toUnits = (mm: number) => Math.round(mm * UNITS_PER_MM);

  const cmds: string[] = ['IN;', 'VS10;'];

  if (settings.includeBedBoundsInExport) {
    const w = toUnits(settings.bedWidth);
    const h = toUnits(settings.bedHeight);
    cmds.push('SP2;');
    cmds.push(`PU0,0;`);
    cmds.push(`PD${w},0,${w},${h},0,${h},0,0;`);
    cmds.push('PU;');
  }

  if (settings.includeRefPartsInExport && parts.length > 0) {
    cmds.push('SP3;');
    for (const part of parts) {
      const loops = [getWorldPoints(part), ...getWorldHoles(part)];
      for (const wPts of loops) {
        if (wPts.length < 3) continue;
        cmds.push(`PU${toUnits(wPts[0].x)},${toUnits(wPts[0].y)};`);
        const coords = wPts.slice(1).map((p) => `${toUnits(p.x)},${toUnits(p.y)}`);
        coords.push(`${toUnits(wPts[0].x)},${toUnits(wPts[0].y)}`);
        cmds.push(`PD${coords.join(',')};`);
        cmds.push('PU;');
      }
    }
  }

  // Primary continuous cut path on Pen 1 (with micro-dwell coordinate holds when configured)
  if (toolpath.polyline.length >= 2) {
    const cutPts = expandPolylineWithDwells(toolpath, settings);
    cmds.push('SP1;');
    const first = cutPts[0];
    cmds.push(`PU${toUnits(first.x)},${toUnits(first.y)};`);

    // Keep PD commands short for compatibility with plotters that limit command length.
    const CHUNK = 40;
    const rest = cutPts.slice(1);
    for (let i = 0; i < rest.length; i += CHUNK) {
      const slice = rest.slice(i, i + CHUNK);
      const pairs = slice.map((p) => `${toUnits(p.x)},${toUnits(p.y)}`).join(',');
      cmds.push(`PD${pairs};`);
    }
    cmds.push('PU;');
  }

  return cmds.join('\n');
}

export function triggerTextDownload(content: string, filename: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
