import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';

const domWindow = new Window({ url: 'http://localhost:3000/', width: 390, height: 844 });
Object.assign(globalThis, {
  window: domWindow,
  document: domWindow.document,
  HTMLElement: domWindow.HTMLElement,
  HTMLInputElement: domWindow.HTMLInputElement,
  Event: domWindow.Event,
  KeyboardEvent: domWindow.KeyboardEvent,
  FocusEvent: domWindow.FocusEvent,
  Node: domWindow.Node,
  Element: domWindow.Element,
  localStorage: domWindow.localStorage,
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});

Object.defineProperty(domWindow, 'matchMedia', {
  configurable: true,
  writable: true,
  value: (query: string) => ({
    matches: query.includes('max-width: 1023px') ? Number(domWindow.innerWidth) < 1024 : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }),
});

const React = await import('react');
const { act, useState } = React;
const { createRoot } = await import('react-dom/client');
const { NumericInput } = await import('./NumericInput');
const { InspectorPanel } = await import('./InspectorPanel');
const { PropertiesModal } = await import('./PropertiesModal');
const { DEFAULT_MACHINE_SETTINGS } = await import('../types/cad');
const { computeToolpath, validateLayoutAndToolpath } = await import('../core/optimizer');
const { detectCorners } = await import('../core/geometry');

import type { Root } from 'react-dom/client';
import type { MachineSettings, PartContour } from '../types/cad';

let container: HTMLDivElement;
let root: Root;

function setInputValue(input: HTMLInputElement, nextValue: string) {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    domWindow.HTMLInputElement.prototype,
    'value',
  )?.set;
  nativeSetter?.call(input, nextValue);
  input.dispatchEvent(new domWindow.Event('input', { bubbles: true }) as unknown as Event);
}

function focusInput(input: HTMLInputElement) {
  act(() => {
    input.focus();
  });
}

function blurInput(input: HTMLInputElement) {
  act(() => {
    input.blur();
  });
}

function makeSamplePart(): PartContour {
  const localPoints = [
    { x: -30, y: -20 },
    { x: 30, y: -20 },
    { x: 30, y: 20 },
    { x: -30, y: 20 },
  ];
  return {
    id: 'part_1',
    name: 'Test Bracket',
    source: 'Sample',
    localPoints,
    originalTransform: { x: 120, y: 120, rotationDeg: 0, flipX: false, flipY: false },
    transform: { x: 120, y: 120, rotationDeg: 0, flipX: false, flipY: false },
    order: 0,
    locked: false,
    pinnedEntryCornerIndex: null,
    pinnedExitCornerIndex: null,
    corners: detectCorners(localPoints, DEFAULT_MACHINE_SETTINGS.minCornerAngleDeg),
  };
}

describe('NumericInput and InspectorPanel input handling', () => {
  beforeEach(() => {
    Object.defineProperty(domWindow, 'innerWidth', { configurable: true, writable: true, value: 390 });
    Object.defineProperty(domWindow, 'innerHeight', { configurable: true, writable: true, value: 844 });
    domWindow.localStorage.clear();
    domWindow.document.body.innerHTML = '';
    container = domWindow.document.createElement('div') as unknown as HTMLDivElement;
    domWindow.document.body.appendChild(container as unknown as Parameters<typeof domWindow.document.body.appendChild>[0]);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
  });

  it('allows clearing with Backspace/Delete and multi-digit typing below min without resetting', () => {
    const commits: number[] = [];
    let firstEditCalls = 0;

    function Harness() {
      const [val, setVal] = useState(1150);
      return (
        <NumericInput
          aria-label="Bed X (mm)"
          min={100}
          max={5000}
          round
          fallbackValue={1150}
          value={val}
          onFirstEditInFocus={() => {
            firstEditCalls += 1;
          }}
          onCommit={(next) => {
            commits.push(next);
            setVal(next);
          }}
        />
      );
    }

    act(() => {
      root.render(<Harness />);
    });

    const input = container.querySelector('input[aria-label="Bed X (mm)"]') as HTMLInputElement;
    assert.equal(input.value, '1150');

    focusInput(input);

    // Clearing the entire field must remain empty instead of snapping back to 1150 or 100
    act(() => setInputValue(input, ''));
    assert.equal(input.value, '');
    assert.equal(commits.length, 0);

    // Typing "8" -> "80" -> "800" (first two are < min=100) must keep raw digits intact
    act(() => setInputValue(input, '8'));
    assert.equal(input.value, '8');
    assert.equal(commits.length, 0);

    act(() => setInputValue(input, '80'));
    assert.equal(input.value, '80');
    assert.equal(commits.length, 0);

    act(() => setInputValue(input, '800'));
    assert.equal(input.value, '800');
    assert.deepEqual(commits, [800]);
    assert.equal(firstEditCalls, 1);

    // Clearing again and blurring restores fallbackValue (1150)
    act(() => setInputValue(input, ''));
    assert.equal(input.value, '');
    blurInput(input);
    assert.equal(input.value, '1150');
    assert.deepEqual(commits, [800, 1150]);
  });

  it('supports partial decimals, commas, negative values, Arrow keys, and single-commit Enter', () => {
    const commits: number[] = [];

    function Harness() {
      const [val, setVal] = useState(10);
      return (
        <NumericInput
          aria-label="X (mm)"
          decimals={1}
          step={0.5}
          fallbackValue={0}
          value={val}
          onCommit={(next) => {
            commits.push(next);
            setVal(next);
          }}
        />
      );
    }

    act(() => {
      root.render(<Harness />);
    });

    const input = container.querySelector('input[aria-label="X (mm)"]') as HTMLInputElement;
    focusInput(input);

    act(() => setInputValue(input, '-'));
    assert.equal(input.value, '-');

    act(() => setInputValue(input, '-12,'));
    assert.equal(input.value, '-12,');

    act(() => setInputValue(input, '-12,5'));
    assert.equal(input.value, '-12,5');
    assert.deepEqual(commits, [-12, -12.5]);

    act(() => {
      input.dispatchEvent(new domWindow.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }) as unknown as Event);
    });
    assert.equal(input.value, '-12');
    assert.deepEqual(commits, [-12, -12.5, -12]);

    act(() => setInputValue(input, '-14.25'));
    act(() => {
      input.dispatchEvent(new domWindow.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as unknown as Event);
    });
    // Should commit once on Enter and not double-commit during blur
    assert.deepEqual(commits, [-12, -12.5, -12, -14.25]);
    assert.equal(input.value, '-14.3');
  });

  it('preserves input focus in mobile Options drawer across parent re-renders, unmemoized onClose, and window resize', () => {
    function InspectorHarness() {
      const [settings, setSettings] = useState<MachineSettings>(DEFAULT_MACHINE_SETTINGS);
      const [parts] = useState<PartContour[]>(() => [makeSamplePart()]);
      const toolpath = computeToolpath(parts, settings);
      const validation = validateLayoutAndToolpath(parts, toolpath, settings);

      return (
        <InspectorPanel
          parts={parts}
          settings={settings}
          toolpath={toolpath}
          validation={validation}
          lastSummary={null}
          onUpdateSettings={(patch) => setSettings((prev) => ({ ...prev, ...patch }))}
          // Deliberately pass a fresh inline callback on every render to verify stability
          onClose={() => {}}
        />
      );
    }

    act(() => {
      root.render(<InspectorHarness />);
    });

    const closeBtn = container.querySelector('button[aria-label="Close inspector"]') as HTMLButtonElement;
    assert.ok(closeBtn);
    assert.equal(domWindow.document.activeElement as unknown, closeBtn);

    const findInputByLabelText = (labelPrefix: string): HTMLInputElement => {
      const labels = Array.from(container.querySelectorAll('label'));
      const match = labels.find((l) => l.textContent?.includes(labelPrefix));
      assert.ok(match, `Expected label containing "${labelPrefix}"`);
      const input = match.querySelector('input') as HTMLInputElement | null;
      assert.ok(input, `Expected input inside label "${labelPrefix}"`);
      return input;
    };

    // Part-specific controls must not live in the remade Options sidebar
    assert.equal(
      Array.from(container.querySelectorAll('label')).some((l) => l.textContent?.trim() === 'X (mm)'),
      false,
    );
    assert.equal(container.textContent?.includes('Part size (mm)'), false);

    const bedXInput = findInputByLabelText('Bed X (mm)');
    focusInput(bedXInput);
    assert.equal(domWindow.document.activeElement as unknown, bedXInput);

    // Simulate mobile keyboard opening (shrinking viewport height + firing window resize)
    act(() => {
      Object.defineProperty(domWindow, 'innerHeight', { configurable: true, writable: true, value: 460 });
      domWindow.dispatchEvent(new domWindow.Event('resize'));
    });
    assert.equal(domWindow.document.activeElement as unknown, bedXInput);

    // Clear Bed X and type 9 -> 95 -> 950; focus must stay on Bed X after each render
    act(() => setInputValue(bedXInput, ''));
    assert.equal(bedXInput.value, '');
    assert.equal(domWindow.document.activeElement as unknown, bedXInput);

    act(() => setInputValue(bedXInput, '9'));
    assert.equal(bedXInput.value, '9');
    assert.equal(domWindow.document.activeElement as unknown, bedXInput);

    act(() => setInputValue(bedXInput, '950'));
    assert.equal(bedXInput.value, '950');
    assert.equal(domWindow.document.activeElement as unknown, bedXInput);

    // Edit Material name preset input
    const nameInput = container.querySelector('input[placeholder="Material name"]') as HTMLInputElement;
    focusInput(nameInput);
    act(() => setInputValue(nameInput, 'EPS 20'));
    assert.equal(nameInput.value, 'EPS 20');
    assert.equal(domWindow.document.activeElement as unknown, nameInput);
  });

  it('commits single history entry and preserves focus for part inputs inside PropertiesModal', () => {
    const historyCalls: boolean[] = [];

    function PropertiesHarness() {
      const [settings] = useState<MachineSettings>(DEFAULT_MACHINE_SETTINGS);
      const [parts, setParts] = useState<PartContour[]>(() => [makeSamplePart()]);
      const toolpath = computeToolpath(parts, settings);

      return (
        <PropertiesModal
          parts={parts}
          selectedPartIds={['part_1']}
          settings={settings}
          toolpath={toolpath}
          onSelectPart={() => {}}
          onUpdatePartTransform={(id, patch, recordHistory) => {
            historyCalls.push(Boolean(recordHistory));
            setParts((prev) =>
              prev.map((p) => (p.id === id ? { ...p, transform: { ...p.transform, ...patch } } : p)),
            );
          }}
          onResizePart={() => {}}
          onResetPartTransform={() => {}}
          onDuplicatePart={() => {}}
          onClearPin={() => {}}
          onSetPinnedCorner={() => {}}
          onSetPinnedExitCorner={() => {}}
          onGroupSelected={() => {}}
          onUngroupSelected={() => {}}
          onTranslateSelected={() => {}}
          onRotateSelectedAroundCenter={() => {}}
          onFlipSelectedAroundCenter={() => {}}
          onResizeAssembly={() => {}}
          onLockSelected={() => {}}
          onResetSelectedTransforms={() => {}}
          onDuplicateSelected={() => {}}
          onDeleteSelected={() => {}}
          onClose={() => {}}
        />
      );
    }

    act(() => {
      root.render(<PropertiesHarness />);
    });

    const findInputByLabelText = (labelPrefix: string): HTMLInputElement => {
      const labels = Array.from(container.querySelectorAll('label'));
      const match = labels.find((l) => l.textContent?.includes(labelPrefix));
      assert.ok(match, `Expected label containing "${labelPrefix}"`);
      const input = match.querySelector('input') as HTMLInputElement | null;
      assert.ok(input, `Expected input inside label "${labelPrefix}"`);
      return input;
    };

    const xInput = findInputByLabelText('X (mm)');
    focusInput(xInput);
    assert.equal(domWindow.document.activeElement as unknown, xInput);

    act(() => setInputValue(xInput, ''));
    assert.equal(xInput.value, '');
    act(() => setInputValue(xInput, '2'));
    act(() => setInputValue(xInput, '25'));
    act(() => setInputValue(xInput, '250'));
    assert.equal(xInput.value, '250');
    assert.equal(domWindow.document.activeElement as unknown, xInput);
    assert.deepEqual(historyCalls, [true, false, false]);

    // Edit QuantityControl "Pieces needed"
    const qtyInput = findInputByLabelText('Pieces needed');
    focusInput(qtyInput);
    act(() => setInputValue(qtyInput, ''));
    assert.equal(qtyInput.value, '');
    act(() => setInputValue(qtyInput, '1'));
    act(() => setInputValue(qtyInput, '14'));
    assert.equal(qtyInput.value, '14');
    assert.equal(domWindow.document.activeElement as unknown, qtyInput);
  });
});
