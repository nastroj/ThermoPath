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
const { OptionsModal } = await import('./OptionsModal');
const { PathStatsModal } = await import('./PathStatsModal');
const { PropertiesModal } = await import('./PropertiesModal');
const { SimulationBar } = await import('./SimulationBar');
const { DEFAULT_MACHINE_SETTINGS } = await import('../types/cad');
const { computeToolpath, validateLayoutAndToolpath } = await import('../core/optimizer');
const { detectCorners } = await import('../core/geometry');
const { loadMachineSettings, saveMachineSettings } = await import('../core/storage');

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

describe('NumericInput, OptionsModal, SimulationBar, and PathStatsModal handling', () => {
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

  it('preserves input focus in OptionsModal across parent re-renders, unmemoized onClose, and window resize', () => {
    function OptionsHarness() {
      const [settings, setSettings] = useState<MachineSettings>(DEFAULT_MACHINE_SETTINGS);
      const [parts] = useState<PartContour[]>(() => [makeSamplePart()]);
      const toolpath = computeToolpath(parts, settings);
      const validation = validateLayoutAndToolpath(parts, toolpath, settings);

      return (
        <OptionsModal
          parts={parts}
          settings={settings}
          toolpath={toolpath}
          validation={validation}
          onUpdateSettings={(patch) => setSettings((prev) => ({ ...prev, ...patch }))}
          // Deliberately pass a fresh inline callback on every render to verify stability
          onClose={() => {}}
        />
      );
    }

    act(() => {
      root.render(<OptionsHarness />);
    });

    const closeBtn = container.querySelector('button[aria-label="Close options"]') as HTMLButtonElement;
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

    // Part-specific controls must not live in the Options modal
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

  it('shows nesting and cutting options without collapsible headings, removes sheet presets and project buttons, auto-syncs remnant side, and persists cutStrategy', () => {
    let latestSettings: MachineSettings = { ...DEFAULT_MACHINE_SETTINGS };

    function OptionsHarness() {
      const [settings, setSettings] = useState<MachineSettings>(DEFAULT_MACHINE_SETTINGS);
      const [parts] = useState<PartContour[]>(() => [makeSamplePart()]);
      const toolpath = computeToolpath(parts, settings);
      const validation = validateLayoutAndToolpath(parts, toolpath, settings);

      return (
        <OptionsModal
          parts={parts}
          settings={settings}
          toolpath={toolpath}
          validation={validation}
          onUpdateSettings={(patch) => {
            setSettings((prev) => {
              const next = { ...prev, ...patch };
              latestSettings = next;
              saveMachineSettings(next);
              return next;
            });
          }}
          onClose={() => {}}
        />
      );
    }

    act(() => {
      root.render(<OptionsHarness />);
    });

    assert.equal(container.querySelectorAll('details').length, 0, 'OptionsModal should not use collapsible details');
    assert.equal(container.textContent?.includes('Advanced nesting'), false);
    assert.equal(container.textContent?.includes('Advanced cutting'), false);
    assert.ok(container.querySelector('input[aria-label="Min corner angle"]'));
    assert.ok(container.textContent?.includes('Allow part mirroring'));
    assert.ok(container.textContent?.includes('Corner loops'));
    assert.ok(container.textContent?.includes('Return wire to start point'));

    // Material presets stay, Save/Open project and sheet size presets are removed
    assert.ok(container.textContent?.includes('Save preset'));
    assert.equal(container.textContent?.includes('Save project'), false);
    assert.equal(container.textContent?.includes('Open project'), false);
    const allButtons = Array.from(container.querySelectorAll('button'));
    assert.equal(allButtons.some((b) => b.textContent?.includes('1150×550')), false);
    assert.equal(allButtons.some((b) => b.textContent?.includes('1250×600')), false);

    const buttons = Array.from(container.querySelectorAll('button'));
    const topRightBtn = buttons.find((b) =>
      b.getAttribute('aria-label')?.includes('Top-Right') || b.textContent?.includes('Top-Right'),
    );
    assert.ok(topRightBtn, 'Expected Top-Right start corner button');
    act(() => {
      topRightBtn.click();
    });
    assert.equal(latestSettings.startEdge, 'top-right');
    assert.equal(latestSettings.remnantSide, 'left');

    const shortestPathBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Shortest path'),
    );
    assert.equal(shortestPathBtn, undefined, 'Shortest path button should be removed');

    const reloaded = loadMachineSettings();
    assert.equal(reloaded.startEdge, 'top-right');
    assert.equal(reloaded.remnantSide, 'left');
    assert.equal(reloaded.cutStrategy, 'single_corner');

    // Header must NOT contain Defaults button
    const headerEl = container.querySelector('#options-dialog-title')?.closest('.border-b');
    assert.ok(headerEl);
    assert.equal(headerEl.textContent?.includes('Defaults'), false);

    // Defaults button is placed under Material Presets
    const defaultsBtn = container.querySelector('button[aria-label="Reset options to defaults"]') as HTMLButtonElement;
    assert.ok(defaultsBtn, 'Expected Defaults button under Material Presets');
    assert.equal(defaultsBtn.disabled, false);

    // Clicking Defaults opens confirmation dialog
    act(() => {
      defaultsBtn.click();
    });
    const confirmDialog = container.querySelector('#reset-defaults-dialog') as HTMLElement;
    assert.ok(confirmDialog, 'Expected reset defaults confirmation dialog');
    assert.ok(confirmDialog.textContent?.includes('Reset options to defaults?'));

    // Cancel preserves customized settings
    const cancelBtn = Array.from(confirmDialog.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Cancel') as HTMLButtonElement;
    assert.ok(cancelBtn);
    act(() => {
      cancelBtn.click();
    });
    assert.equal(container.querySelector('#reset-defaults-dialog'), null);
    assert.equal(latestSettings.startEdge, 'top-right');

    // Confirm resets options back to defaults
    act(() => {
      defaultsBtn.click();
    });
    const confirmBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Reset to defaults') as HTMLButtonElement;
    assert.ok(confirmBtn);
    act(() => {
      confirmBtn.click();
    });
    assert.equal(container.querySelector('#reset-defaults-dialog'), null);
    assert.equal(latestSettings.startEdge, DEFAULT_MACHINE_SETTINGS.startEdge);
    assert.equal(latestSettings.remnantSide, DEFAULT_MACHINE_SETTINGS.remnantSide);
    assert.equal(defaultsBtn.disabled, true, 'Defaults button should be disabled when at default settings');
  });

  it('removes inline telemetry text from SimulationBar and opens combined PathStatsModal from footer', () => {
    const validPart = makeSamplePart();
    const outOfBoundsPart: PartContour = {
      ...validPart,
      id: 'part_oob',
      transform: { ...validPart.transform, x: -50, y: 120 },
    };

    let setHarnessParts!: (next: PartContour[]) => void;

    function FooterAndStatsHarness() {
      const [settings] = useState<MachineSettings>(DEFAULT_MACHINE_SETTINGS);
      const [parts, setParts] = useState<PartContour[]>([]);
      const [open, setOpen] = useState(false);
      const [rotatePortrait, setRotatePortrait] = useState(false);
      setHarnessParts = setParts;
      const toolpath = computeToolpath(parts, settings);
      const validation = validateLayoutAndToolpath(parts, toolpath, settings);
      return (
        <div>
          <SimulationBar
            toolpath={toolpath}
            isPlaying={false}
            progressDistMm={0}
            speedMultiplier={8}
            canOptimize={parts.length > 0}
            zoomScale={1}
            hasValidationIssues={parts.length > 0 && !validation.isValid}
            hasRemnantWarning={false}
            statsOpen={open}
            autoRotatePortrait={rotatePortrait}
            onToggleRotatePortrait={() => setRotatePortrait((prev) => !prev)}
            onOpenStats={() => setOpen(true)}
            onZoomIn={() => {}}
            onZoomOut={() => {}}
            onFitBed={() => {}}
            onTogglePlay={() => {}}
            onRestart={() => {}}
            onScrub={() => {}}
            onChangeSpeed={() => {}}
            onOptimize={() => {}}
          />
          {open && (
            <PathStatsModal
              parts={parts}
              settings={settings}
              toolpath={toolpath}
              validation={validation}
              lastSummary={null}
              progressDistMm={0}
              currentPoint={{ x: 12.5, y: 34.0 }}
              currentKind="perimeter"
              onClose={() => setOpen(false)}
            />
          )}
        </div>
      );
    }

    act(() => {
      root.render(<FooterAndStatsHarness />);
    });

    // Footer must not show telemetry text like Cut, Br, sharp, mm progress, or X/Y coordinates
    assert.equal(container.textContent?.includes('Cut '), false);
    assert.equal(container.textContent?.includes('sharp'), false);
    assert.equal(container.textContent?.includes('0 / 0 mm'), false);

    const statsBtn = container.querySelector('button[aria-label^="Open info"]') as HTMLButtonElement;
    assert.ok(statsBtn, 'Expected Info button in footer');

    // 0° / 90° button is in footer directly in front of zoom controls
    const rotateBtn = container.querySelector(
      'button[aria-label*="Bed view is rotated 90°"], button[aria-label*="Bed view is upright (0°)"]',
    ) as HTMLButtonElement;
    assert.ok(rotateBtn, 'Expected 0° / 90° orientation toggle button in footer');
    const zoomGroup = container.querySelector('[role="group"][aria-label="Canvas zoom controls"]');
    assert.ok(zoomGroup);
    assert.equal(
      rotateBtn.nextElementSibling,
      zoomGroup,
      'Expected 0° / 90° button in front of zoom controls',
    );
    assert.equal(rotateBtn.textContent?.trim(), '0°');
    act(() => {
      rotateBtn.click();
    });
    assert.equal(rotateBtn.textContent?.trim(), '90°');

    // Empty bed state inside modal
    act(() => {
      statsBtn.click();
    });
    const emptyDialog = container.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    assert.ok(emptyDialog);
    assert.ok(emptyDialog.textContent?.includes('Empty bed'));
    act(() => {
      domWindow.dispatchEvent(new domWindow.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    assert.equal(container.querySelector('[role="dialog"]'), null);

    // Populated valid layout
    act(() => {
      setHarnessParts([validPart]);
    });
    assert.equal(container.textContent?.includes('Cut '), false);
    assert.equal(container.textContent?.includes('sharp'), false);
    act(() => {
      statsBtn.click();
    });
    const validDialog = container.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    assert.ok(validDialog);
    assert.ok(validDialog.textContent?.includes('Valid path'));
    assert.ok(validDialog.textContent?.includes('Total length'));
    assert.ok(validDialog.textContent?.includes('Used strip'));
    assert.ok(validDialog.textContent?.includes('Moment ΔX'));
    assert.ok(validDialog.textContent?.includes('Sharp entries'));
    assert.ok(validDialog.textContent?.includes('X 12.5 · Y 34.0 mm'));
    assert.ok(validDialog.textContent?.includes('Contour cut'));

    // Validation failure appears inside the same modal
    act(() => {
      setHarnessParts([outOfBoundsPart]);
    });
    assert.ok(container.querySelector('[role="alert"]')?.textContent?.includes('outside bed bounds'));
  });

  it('configures snap-to-grid interval, presets, and alignment target inside OptionsModal and resets via Defaults', () => {
    let latestSettings: MachineSettings = { ...DEFAULT_MACHINE_SETTINGS };

    function GridOptionsHarness() {
      const [settings, setSettings] = useState<MachineSettings>(DEFAULT_MACHINE_SETTINGS);
      const [parts] = useState<PartContour[]>(() => [makeSamplePart()]);
      const toolpath = computeToolpath(parts, settings);
      const validation = validateLayoutAndToolpath(parts, toolpath, settings);

      return (
        <OptionsModal
          parts={parts}
          settings={settings}
          toolpath={toolpath}
          validation={validation}
          onUpdateSettings={(patch) => {
            setSettings((prev) => {
              const next = { ...prev, ...patch };
              latestSettings = next;
              saveMachineSettings(next);
              return next;
            });
          }}
          onClose={() => {}}
        />
      );
    }

    act(() => {
      root.render(<GridOptionsHarness />);
    });

    const defaultsBtn = container.querySelector('button[aria-label="Reset options to defaults"]') as HTMLButtonElement;
    assert.equal(defaultsBtn.disabled, true);

    const snapCheckbox = Array.from(container.querySelectorAll('label'))
      .find((l) => l.textContent?.trim() === 'Snap to grid')
      ?.querySelector('input[type="checkbox"]') as HTMLInputElement;
    assert.ok(snapCheckbox);
    assert.equal(snapCheckbox.checked, false);

    act(() => {
      snapCheckbox.click();
    });
    assert.equal(latestSettings.snapEnabled, true);
    assert.equal(defaultsBtn.disabled, false);

    const presetGroup = container.querySelector('[role="group"][aria-label="Grid interval presets"]') as HTMLElement;
    const preset25Btn = Array.from(presetGroup.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '25',
    ) as HTMLButtonElement;
    assert.ok(preset25Btn);
    act(() => {
      preset25Btn.click();
    });
    assert.equal(latestSettings.gridSnapMm, 25);

    const gridIntervalInput = Array.from(container.querySelectorAll('label'))
      .find((l) => l.textContent?.includes('Grid interval (mm)'))
      ?.querySelector('input') as HTMLInputElement;
    assert.equal(gridIntervalInput.value, '25');

    focusInput(gridIntervalInput);
    act(() => setInputValue(gridIntervalInput, '12.5'));
    assert.equal(latestSettings.gridSnapMm, 12.5);

    const targetGroup = container.querySelector('[role="group"][aria-label="Grid snap target"]') as HTMLElement;
    const edgesBtn = Array.from(targetGroup.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Edges',
    ) as HTMLButtonElement;
    act(() => {
      edgesBtn.click();
    });
    assert.equal(latestSettings.gridSnapAlign, 'edges');

    const reloaded = loadMachineSettings();
    assert.equal(reloaded.snapEnabled, true);
    assert.equal(reloaded.gridSnapMm, 12.5);
    assert.equal(reloaded.gridSnapAlign, 'edges');

    // Reset via Defaults restores grid settings too
    act(() => {
      defaultsBtn.click();
    });
    const confirmDialog = container.querySelector('#reset-defaults-dialog') as HTMLElement;
    const confirmBtn = Array.from(confirmDialog.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Reset to defaults',
    ) as HTMLButtonElement;
    act(() => {
      confirmBtn.click();
    });
    assert.equal(latestSettings.snapEnabled, false);
    assert.equal(latestSettings.gridSnapMm, 5);
    assert.equal(latestSettings.gridSnapAlign, 'center');
    assert.equal(defaultsBtn.disabled, true);
  });
});
