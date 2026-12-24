import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDxfToParts } from './dxfParser';
import { getBoundingBox, getWorldPoints } from './geometry';

function dxf(...pairs: string[]): string {
  return pairs.join('\n');
}

const blockOnlyDxf = dxf(
  '0', 'SECTION', '2', 'BLOCKS',
  '0', 'BLOCK', '2', 'RECT', '10', '0', '20', '0',
  '0', 'LWPOLYLINE', '70', '1',
  '10', '0', '20', '0', '10', '10', '20', '0',
  '10', '10', '20', '5', '10', '0', '20', '5',
  '0', 'ENDBLK',
  '0', 'ENDSEC',
  '0', 'SECTION', '2', 'ENTITIES',
  '0', 'INSERT', '2', 'RECT', '10', '100', '20', '50', '41', '2', '42', '1',
  '0', 'ENDSEC', '0', 'EOF',
);

test('expands a block-only DXF through INSERT with its scale and placement', () => {
  const result = parseDxfToParts(blockOnlyDxf, 'block.dxf', 'mm', 28, 0, 1150, 550);
  assert.equal(result.parts.length, 1);
  const bounds = getBoundingBox(result.parts.flatMap((part) => getWorldPoints(part)));
  assert.equal(bounds.width, 20);
  assert.equal(bounds.height, 5);
});

test('reports DXF text entities that are skipped', () => {
  const textDxf = dxf(
    '0', 'SECTION', '2', 'ENTITIES',
    '0', 'TEXT', '1', 'LABEL', '10', '0', '20', '0',
    '0', 'LWPOLYLINE', '70', '1',
    '10', '0', '20', '0', '10', '10', '20', '0',
    '10', '10', '20', '10', '10', '0', '20', '10',
    '0', 'ENDSEC', '0', 'EOF',
  );
  const result = parseDxfToParts(textDxf, 'text.dxf', 'mm', 28, 0, 1150, 550);
  assert.equal(result.parts.length, 1);
  assert.match(result.warnings.join(' '), /Skipped TEXT text entities/);
});

