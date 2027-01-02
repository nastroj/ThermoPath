import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';

const domWindow = new Window({ url: 'http://localhost:3000/', width: 1280, height: 800 });

let rafIdCounter = 0;
const rafCallbacks = new Map<number, FrameRequestCallback>();

function createCanvasCtxStub() {
  const noop = () => {};
  return {
    save: noop,
    restore: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    arc: noop,
    rect: noop,
    roundRect: noop,
    quadraticCurveTo: noop,
    bezierCurveTo: noop,
    ellipse: noop,
    clip: noop,
    fill: noop,
    stroke: noop,
    fillRect: noop,
    strokeRect: noop,
    clearRect: noop,
    translate: noop,
    rotate: noop,
    scale: noop,
    setTransform: noop,
    resetTransform: noop,
    setLineDash: noop,
    fillText: noop,
    measureText: (text: string) => ({ width: text.length * 6 }),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    shadowColor: '',
    shadowBlur: 0,
    shadowOffsetY: 0,
  };
}

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

Object.assign(globalThis, {
  window: domWindow,
  document: domWindow.document,
  HTMLElement: domWindow.HTMLElement,
  HTMLInputElement: domWindow.HTMLInputElement,
  HTMLCanvasElement: domWindow.HTMLCanvasElement,
  Event: domWindow.Event,
  KeyboardEvent: domWindow.KeyboardEvent,
  FocusEvent: domWindow.FocusEvent,
  Node: domWindow.Node,
  Element: domWindow.Element,
  DOMParser: domWindow.DOMParser,
  File: domWindow.File,
  ResizeObserver: ResizeObserverStub,
  localStorage: domWindow.localStorage,
  requestAnimationFrame: (cb: FrameRequestCallback) => {
    const id = ++rafIdCounter;
    rafCallbacks.set(id, cb);
    return id;
  },
  cancelAnimationFrame: (id: number) => {
    rafCallbacks.delete(id);
  },
  IS_REACT_ACT_ENVIRONMENT: true,
});

Object.defineProperty(domWindow, 'ResizeObserver', {
  configurable: true,
  writable: true,
  value: ResizeObserverStub,
});

Object.defineProperty(domWindow.HTMLCanvasElement.prototype, 'getContext', {
  configurable: true,
  writable: true,
  value: () => createCanvasCtxStub(),
});

Object.defineProperty(domWindow, 'matchMedia', {
  configurable: true,
  writable: true,
  value: () => ({
    matches: false,
    media: '',
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }),
});

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { default: App } = await import('./App');

import type { Root } from 'react-dom/client';

let container: HTMLDivElement;
let root: Root;

function flushRafFrame(timestampMs: number) {
  const entries = Array.from(rafCallbacks.entries());
  rafCallbacks.clear();
  for (const [, cb] of entries) {
    cb(timestampMs);
  }
}

function getSlider(): HTMLInputElement {
  const slider = container.querySelector('input[aria-label="Simulation progress"]') as HTMLInputElement | null;
  assert.ok(slider, 'Expected simulation progress slider');
  return slider;
}

function getPlayPauseButton(): HTMLButtonElement {
  const btn = container.querySelector(
    'button[aria-label="Play simulation"], button[aria-label="Pause simulation"]',
  ) as HTMLButtonElement | null;
  assert.ok(btn, 'Expected Play/Pause simulation button');
  return btn;
}

async function waitForSampleLibrary() {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (Array.from(container.querySelectorAll('button')).some((btn) => btn.textContent?.trim() === 'Load raw')) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
  assert.fail('Sample library did not load');
}

async function waitForImportModal(): Promise<HTMLElement> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const dialog = container.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement | null;
    if (dialog && dialog.querySelector('#import-units-select')) return dialog;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
  assert.fail('Import modal did not open');
}

async function waitForDialog(message: string): Promise<HTMLElement> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const dialog = container.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement | null;
    if (dialog) return dialog;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
  assert.fail(message);
}

describe('App simulation reset on loading samples and files', () => {
  beforeEach(() => {
    rafCallbacks.clear();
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

  it('stops playback and resets position to 0 when loading a sample (raw or optimized) and importing a file', async () => {
    act(() => {
      root.render(<App />);
    });

    // 1. Load an initial sample so the bed has a toolpath, then start simulation
    act(() => {
      (container.querySelector('button[aria-label="Sample job library"]') as HTMLButtonElement).click();
    });
    await waitForSampleLibrary();
    const initialLoadButtons = Array.from(container.querySelectorAll('button')).filter(
      (btn) => btn.textContent?.trim() === 'Load raw',
    ) as HTMLButtonElement[];
    assert.ok(initialLoadButtons.length >= 2);
    await act(async () => {
      initialLoadButtons[0].click();
    });

    const playBtn = getPlayPauseButton();
    assert.equal(playBtn.disabled, false);
    assert.equal(playBtn.getAttribute('aria-label'), 'Play simulation');
    act(() => {
      playBtn.click();
    });
    assert.equal(getPlayPauseButton().getAttribute('aria-label'), 'Pause simulation');

    // Advance simulation by a couple of animation frames
    act(() => flushRafFrame(1000));
    act(() => flushRafFrame(1100));

    const advancedDist = Number(getSlider().value);
    assert.ok(advancedDist > 0, `Expected simulation to advance (> 0), got ${advancedDist}`);

    // 2. Open Sample job library while playing; playback should pause immediately
    const samplesBtn = container.querySelector('button[aria-label="Sample job library"]') as HTMLButtonElement;
    assert.ok(samplesBtn);
    act(() => {
      samplesBtn.click();
    });
    assert.equal(rafCallbacks.size, 0, 'RAF playback loop should stop when leaving workspace');
    await waitForSampleLibrary();

    // 3. Load a different sample with "Load raw"
    const loadRawButtons = Array.from(container.querySelectorAll('button')).filter(
      (btn) => btn.textContent?.trim() === 'Load raw',
    ) as HTMLButtonElement[];
    assert.ok(loadRawButtons.length >= 2);
    await act(async () => {
      loadRawButtons[1].click();
    });

    assert.equal(getPlayPauseButton().getAttribute('aria-label'), 'Play simulation');
    assert.equal(Number(getSlider().value), 0, 'Simulation slider must reset to 0 after Load raw');
    assert.equal(rafCallbacks.size, 0, 'Simulation must not continue running after Load raw');

    // Clicking Play after loading must start from near 0, not resume from previous sample distance
    act(() => {
      getPlayPauseButton().click();
    });
    act(() => flushRafFrame(2000));
    act(() => flushRafFrame(2050));
    const resumedDist = Number(getSlider().value);
    assert.ok(resumedDist > 0 && resumedDist < 50, `Expected restart from 0, got ${resumedDist}`);

    // 4. Open Sample library while running and click "Optimize" on another sample
    act(() => {
      (container.querySelector('button[aria-label="Sample job library"]') as HTMLButtonElement).click();
    });
    await waitForSampleLibrary();
    const optimizeButtons = Array.from(container.querySelectorAll('button')).filter(
      (btn) => btn.textContent?.trim() === 'Optimize',
    ) as HTMLButtonElement[];
    assert.ok(optimizeButtons.length >= 1);

    await act(async () => {
      optimizeButtons[0].click();
      for (let i = 0; i < 40; i++) {
        flushRafFrame(2500 + i * 16);
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (container.querySelector('input[aria-label="Simulation progress"]')) break;
      }
    });

    assert.equal(getPlayPauseButton().getAttribute('aria-label'), 'Play simulation');
    assert.equal(Number(getSlider().value), 0, 'Simulation slider must reset to 0 after sample Optimize');
    assert.equal(rafCallbacks.size, 0, 'Simulation must not continue running after sample Optimize');

    // 5. Start playback again, advance, then import an SVG file
    act(() => {
      getPlayPauseButton().click();
    });
    act(() => flushRafFrame(3000));
    act(() => flushRafFrame(3100));
    assert.ok(Number(getSlider().value) > 0);

    const svgContent =
      '<svg xmlns="http://www.w3.org/2000/svg" width="100mm" height="100mm" viewBox="0 0 100 100"><rect x="10" y="10" width="60" height="40"/></svg>';
    const svgFile = new domWindow.File([svgContent], 'box.svg', { type: 'image/svg+xml' });
    const fileInput = container.querySelector('input[type="file"][accept=".svg,.dxf,image/svg+xml"]') as HTMLInputElement;
    assert.ok(fileInput);

    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [svgFile],
    });
    await act(async () => {
      fileInput.dispatchEvent(new domWindow.Event('change', { bubbles: true }) as unknown as Event);
    });
    const importDialog = await waitForImportModal();
    const addBtn = Array.from(importDialog.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Add to bed',
    ) as HTMLButtonElement;
    assert.ok(addBtn, 'Expected Add to bed button in import modal');
    act(() => {
      addBtn.click();
    });

    assert.equal(getPlayPauseButton().getAttribute('aria-label'), 'Play simulation');
    assert.equal(Number(getSlider().value), 0, 'Simulation slider must reset to 0 after file import');
    assert.equal(rafCallbacks.size, 0, 'Simulation must not continue running after file import');
  });

  it('defaults to Pan tool, puts Original Position last and unticked in Layers, and persists changes', () => {
    act(() => {
      root.render(<App />);
    });

    const panBtn = container.querySelector('button[aria-label="Pan Bed"]') as HTMLButtonElement | null;
    const moveBtn = container.querySelector('button[aria-label="Select and Move"]') as HTMLButtonElement | null;
    assert.ok(panBtn && moveBtn, 'Expected Pan Bed and Select and Move toolbar buttons');
    assert.equal(panBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(moveBtn.getAttribute('aria-pressed'), 'false');

    const layersBtn = container.querySelector('button[aria-label="Layer visibility"]') as HTMLButtonElement | null;
    assert.ok(layersBtn, 'Expected Layer visibility button');
    act(() => {
      layersBtn.click();
    });

    const layersPopoverContainer = layersBtn.parentElement as HTMLElement;
    const layerLabels = Array.from(layersPopoverContainer.querySelectorAll('label')).filter((label) =>
      label.querySelector('input[type="checkbox"]'),
    );
    const labelTexts = layerLabels.map((label) => label.textContent?.trim());
    assert.equal(labelTexts[labelTexts.length - 1], 'Original Position');

    const originalCheckbox = layerLabels[layerLabels.length - 1].querySelector('input[type="checkbox"]') as HTMLInputElement;
    assert.equal(originalCheckbox.checked, false);
    for (let i = 0; i < layerLabels.length - 1; i++) {
      const cb = layerLabels[i].querySelector('input[type="checkbox"]') as HTMLInputElement;
      assert.equal(cb.checked, true, `Expected layer "${labelTexts[i]}" to be checked by default`);
    }

    // Change active tool and layer checkboxes, then verify persistence across remount
    act(() => {
      originalCheckbox.click();
      (layerLabels[0].querySelector('input[type="checkbox"]') as HTMLInputElement).click();
      moveBtn.click();
    });

    act(() => {
      root.unmount();
    });
    container = domWindow.document.createElement('div') as unknown as HTMLDivElement;
    domWindow.document.body.innerHTML = '';
    domWindow.document.body.appendChild(container as unknown as Parameters<typeof domWindow.document.body.appendChild>[0]);
    root = createRoot(container);

    act(() => {
      root.render(<App />);
    });

    const remountedPanBtn = container.querySelector('button[aria-label="Pan Bed"]') as HTMLButtonElement;
    const remountedMoveBtn = container.querySelector('button[aria-label="Select and Move"]') as HTMLButtonElement;
    assert.equal(remountedPanBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(remountedMoveBtn.getAttribute('aria-pressed'), 'true');

    const remountedLayersBtn = container.querySelector('button[aria-label="Layer visibility"]') as HTMLButtonElement;
    act(() => {
      remountedLayersBtn.click();
    });

    const remountedLayersPopoverContainer = remountedLayersBtn.parentElement as HTMLElement;
    const remountedLayerLabels = Array.from(remountedLayersPopoverContainer.querySelectorAll('label')).filter((label) =>
      label.querySelector('input[type="checkbox"]'),
    );
    const remountedFirstCb = remountedLayerLabels[0].querySelector('input[type="checkbox"]') as HTMLInputElement;
    const remountedOriginalCb = remountedLayerLabels[remountedLayerLabels.length - 1].querySelector('input[type="checkbox"]') as HTMLInputElement;
    assert.equal(remountedFirstCb.checked, false);
    assert.equal(remountedOriginalCb.checked, true);
  });

  it('opens a confirmation modal when clicking New file and clears bed only on confirmation', async () => {
    act(() => {
      root.render(<App />);
    });

    // Load a sample so New file is enabled
    act(() => {
      (container.querySelector('button[aria-label="Sample job library"]') as HTMLButtonElement).click();
    });
    await waitForSampleLibrary();
    const loadButtons = Array.from(container.querySelectorAll('button')).filter(
      (btn) => btn.textContent?.trim() === 'Load raw',
    ) as HTMLButtonElement[];
    await act(async () => {
      loadButtons[0].click();
    });

    const newFileBtn = container.querySelector('button[aria-label="New file"]') as HTMLButtonElement;
    assert.equal(newFileBtn.disabled, false);

    // Click New file -> confirmation modal opens, parts remain intact
    act(() => {
      newFileBtn.click();
    });
    const dialog = container.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement | null;
    assert.ok(dialog, 'Expected confirmation modal dialog to open');

    const cancelBtn = Array.from(dialog.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Cancel',
    ) as HTMLButtonElement;
    assert.ok(cancelBtn, 'Expected Cancel button in modal');
    act(() => {
      cancelBtn.click();
    });
    assert.equal(container.querySelector('[role="dialog"]'), null);
    assert.equal(newFileBtn.disabled, false, 'Parts should still be present after canceling');

    // Re-open and confirm Clear bed
    act(() => {
      newFileBtn.click();
    });
    const confirmDialog = container.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    const clearBtn = Array.from(confirmDialog.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Clear bed',
    ) as HTMLButtonElement;
    assert.ok(clearBtn, 'Expected Clear bed button in modal');
    act(() => {
      clearBtn.click();
    });
    assert.equal(container.querySelector('[role="dialog"]'), null);
    assert.equal((container.querySelector('button[aria-label="New file"]') as HTMLButtonElement).disabled, true);
  });

  it('automatically fits the bed to the viewport when importing a file or loading a sample', async () => {
    act(() => {
      root.render(<App />);
    });

    const getZoomPercentText = () => {
      const group = container.querySelector('[role="group"][aria-label="Canvas zoom controls"]') as HTMLElement;
      const span = group.querySelector('span');
      assert.ok(span, 'Expected zoom percentage indicator');
      return span.textContent?.trim();
    };

    const fitBedBtn = container.querySelector('button[aria-label="Fit bed to viewport"]') as HTMLButtonElement;
    const zoomInBtn = container.querySelector('button[aria-label="Zoom in"]') as HTMLButtonElement;
    act(() => {
      fitBedBtn.click();
    });
    const fittedZoom = getZoomPercentText();

    // Zoom in manually before importing a file
    act(() => {
      zoomInBtn.click();
      zoomInBtn.click();
    });
    assert.notEqual(getZoomPercentText(), fittedZoom, 'Zoom in should change zoom scale');

    const svgContent =
      '<svg xmlns="http://www.w3.org/2000/svg" width="100mm" height="100mm" viewBox="0 0 100 100"><rect x="10" y="10" width="60" height="40"/></svg>';
    const svgFile = new domWindow.File([svgContent], 'box.svg', { type: 'image/svg+xml' });
    const fileInput = container.querySelector('input[type="file"][accept=".svg,.dxf,image/svg+xml"]') as HTMLInputElement;
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [svgFile],
    });
    await act(async () => {
      fileInput.dispatchEvent(new domWindow.Event('change', { bubbles: true }) as unknown as Event);
    });
    const importDialog = await waitForImportModal();
    const addBtn = Array.from(importDialog.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Add to bed',
    ) as HTMLButtonElement;
    act(() => {
      addBtn.click();
    });
    assert.equal(getZoomPercentText(), fittedZoom, 'Importing a file should auto-fit the bed');

    // Zoom in manually, then load a sample
    act(() => {
      zoomInBtn.click();
      zoomInBtn.click();
    });
    assert.notEqual(getZoomPercentText(), fittedZoom);

    act(() => {
      (container.querySelector('button[aria-label="Sample job library"]') as HTMLButtonElement).click();
    });
    await waitForSampleLibrary();
    const loadButtons = Array.from(container.querySelectorAll('button')).filter(
      (btn) => btn.textContent?.trim() === 'Load raw',
    ) as HTMLButtonElement[];
    await act(async () => {
      loadButtons[0].click();
    });
    assert.equal(getZoomPercentText(), fittedZoom, 'Loading a sample should auto-fit the bed');
  });

  it('removes import UI from Options modal and opens import modal with auto-detected units and proportional dimensions', async () => {
    act(() => {
      root.render(<App />);
    });

    // 1. Docked Options sidebar is gone; Options modal should have no import dropzone, import units, or resize-imported-file section
    assert.equal(container.querySelector('aside[aria-label="Inspector and settings"]'), null);
    const optionsBtn = container.querySelector('button[aria-label="Open options"]') as HTMLButtonElement | null;
    assert.ok(optionsBtn, 'Expected Open options button');
    act(() => {
      optionsBtn.click();
    });
    const optionsDialog = await waitForDialog('Expected Options modal dialog');
    assert.equal(optionsDialog.textContent?.includes('Drop or click SVG / DXF files here'), false);
    assert.equal(optionsDialog.textContent?.includes('Import units'), false);
    assert.equal(optionsDialog.textContent?.includes('Resize imported file'), false);
    act(() => {
      (optionsDialog.querySelector('button[aria-label="Close options"]') as HTMLButtonElement).click();
    });
    assert.equal(container.querySelector('[role="dialog"]'), null);

    // 2. Choose an SVG without unit metadata -> Units select defaults to "auto"
    const unitlessSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="0" y="0" width="50" height="25"/></svg>';
    const fileInput = container.querySelector('input[type="file"][accept=".svg,.dxf,image/svg+xml"]') as HTMLInputElement;
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [new domWindow.File([unitlessSvg], 'unitless.svg', { type: 'image/svg+xml' })],
    });
    await act(async () => {
      fileInput.dispatchEvent(new domWindow.Event('change', { bubbles: true }) as unknown as Event);
    });

    let dialog = await waitForImportModal();
    let unitSelect = dialog.querySelector('#import-units-select') as HTMLSelectElement;
    assert.equal(unitSelect.value, 'auto');

    // Switch units to mm -> dimensions update to 50.00 x 25.00 mm
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(domWindow.HTMLSelectElement.prototype, 'value')?.set;
      setter?.call(unitSelect, 'mm');
      unitSelect.dispatchEvent(new domWindow.Event('change', { bubbles: true }) as unknown as Event);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const getModalInputs = (dlg: HTMLElement) => {
      const labels = Array.from(dlg.querySelectorAll('label'));
      const widthInput = labels.find((l) => l.textContent?.includes('Width (mm)'))?.querySelector('input') as HTMLInputElement;
      const heightInput = labels.find((l) => l.textContent?.includes('Height (mm)'))?.querySelector('input') as HTMLInputElement;
      const keepCheckbox = labels.find((l) => l.textContent?.includes('Keep proportions'))?.querySelector('input[type="checkbox"]') as HTMLInputElement;
      return { widthInput, heightInput, keepCheckbox };
    };

    const { widthInput: w1, heightInput: h1 } = getModalInputs(dialog);
    assert.equal(w1.value, '50.00');
    assert.equal(h1.value, '25.00');

    // Cancel without adding
    act(() => {
      (Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Cancel') as HTMLButtonElement).click();
    });
    assert.equal(container.querySelector('[role="dialog"]'), null);
    assert.equal((container.querySelector('button[aria-label="New file"]') as HTMLButtonElement).disabled, true);

    // 3. Choose an SVG with explicit mm units -> Units select auto-selects "mm", Keep proportions is checked by default
    const mmSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="100mm" height="100mm" viewBox="0 0 100 100"><rect x="10" y="10" width="60" height="40"/></svg>';
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [new domWindow.File([mmSvg], 'part_mm.svg', { type: 'image/svg+xml' })],
    });
    await act(async () => {
      fileInput.dispatchEvent(new domWindow.Event('change', { bubbles: true }) as unknown as Event);
    });

    dialog = await waitForImportModal();
    unitSelect = dialog.querySelector('#import-units-select') as HTMLSelectElement;
    assert.equal(unitSelect.value, 'mm');

    const { widthInput, heightInput, keepCheckbox } = getModalInputs(dialog);
    assert.equal(widthInput.value, '60.00');
    assert.equal(heightInput.value, '40.00');
    assert.equal(keepCheckbox.checked, true);

    // Edit Width -> Height updates proportionally (120 -> 80)
    const setText = (el: HTMLInputElement, val: string) => {
      const setter = Object.getOwnPropertyDescriptor(domWindow.HTMLInputElement.prototype, 'value')?.set;
      setter?.call(el, val);
      el.dispatchEvent(new domWindow.Event('input', { bubbles: true }) as unknown as Event);
      el.dispatchEvent(new domWindow.Event('change', { bubbles: true }) as unknown as Event);
    };
    act(() => setText(widthInput, '120'));
    assert.equal(heightInput.value, '80.00');

    // Uncheck Keep proportions and edit Height independently -> Width remains 120
    act(() => {
      keepCheckbox.click();
    });
    assert.equal(keepCheckbox.checked, false);
    act(() => setText(heightInput, '50'));
    assert.equal(widthInput.value, '120');
    assert.equal(heightInput.value, '50');

    // Confirm -> part is added to the bed with target dimensions 120 x 50 mm
    act(() => {
      (Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Add to bed') as HTMLButtonElement).click();
    });
    assert.equal(container.querySelector('[role="dialog"]'), null);
    assert.equal((container.querySelector('button[aria-label="New file"]') as HTMLButtonElement).disabled, false);

    // Options modal should NOT contain part-specific controls (e.g. Width/Height or Part size)
    act(() => {
      (container.querySelector('button[aria-label="Open options"]') as HTMLButtonElement).click();
    });
    const optionsAfterImport = await waitForDialog('Expected Options modal after import');
    assert.equal(optionsAfterImport.textContent?.includes('Part size (mm)'), false);
    act(() => {
      (optionsAfterImport.querySelector('button[aria-label="Close options"]') as HTMLButtonElement).click();
    });
    assert.equal(container.querySelector('[role="dialog"]'), null);

    // Open Properties modal from Cut Sequence list row button and verify resized 120 x 50 mm dimensions
    const seqBtnForImported = container.querySelector('button[aria-label^="Cut Sequence"]') as HTMLButtonElement;
    act(() => {
      seqBtnForImported.click();
    });
    const rowPropsBtn = container.querySelector('button[aria-label^="Properties for "]') as HTMLButtonElement;
    assert.ok(rowPropsBtn, 'Expected Properties icon button on Cut Sequence row');
    act(() => {
      rowPropsBtn.click();
    });

    const propsModal = await waitForDialog('Expected Properties modal to open from Cut Sequence');
    const modalLabels = Array.from(propsModal.querySelectorAll('label'));
    const partWidthInput = modalLabels.find((l) => l.textContent?.trim() === 'Width')?.querySelector('input') as HTMLInputElement;
    const partHeightInput = modalLabels.find((l) => l.textContent?.trim() === 'Height')?.querySelector('input') as HTMLInputElement;
    assert.equal(partWidthInput.value, '120.00');
    assert.equal(partHeightInput.value, '50.00');

    act(() => {
      (propsModal.querySelector('button[aria-label="Close properties"]') as HTMLButtonElement).click();
    });
    assert.equal(container.querySelector('[role="dialog"]'), null);

    // 4. Choose a DXF with $INSUNITS = 5 (cm) -> Units select auto-selects "cm" and dimensions convert to mm
    const dxfCm = [
      '0', 'SECTION',
      '2', 'HEADER',
      '9', '$INSUNITS',
      '70', '5',
      '0', 'ENDSEC',
      '0', 'SECTION',
      '2', 'ENTITIES',
      '0', 'LWPOLYLINE',
      '90', '4',
      '70', '1',
      '10', '0', '20', '0',
      '10', '8', '20', '0',
      '10', '8', '20', '3',
      '10', '0', '20', '3',
      '0', 'ENDSEC',
      '0', 'EOF',
    ].join('\n');
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [new domWindow.File([dxfCm], 'cm_box.dxf', { type: 'application/dxf' })],
    });
    await act(async () => {
      fileInput.dispatchEvent(new domWindow.Event('change', { bubbles: true }) as unknown as Event);
    });
    const dxfDialog = await waitForImportModal();
    const dxfUnitSelect = dxfDialog.querySelector('#import-units-select') as HTMLSelectElement;
    assert.equal(dxfUnitSelect.value, 'cm');
    const { widthInput: dxfW, heightInput: dxfH } = getModalInputs(dxfDialog);
    assert.equal(dxfW.value, '80.00');
    assert.equal(dxfH.value, '30.00');
    act(() => {
      (Array.from(dxfDialog.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Cancel') as HTMLButtonElement).click();
    });
  });

  it('supports multi-selecting parts, grouping into an assembly, rotating/resizing together, locking, ungrouping, and undo', async () => {
    act(() => {
      root.render(<App />);
    });

    // Import an SVG containing two separate rectangles so we have 2 parts on the bed
    const twoPartSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="200mm" height="100mm" viewBox="0 0 200 100"><rect x="10" y="20" width="40" height="30"/><rect x="80" y="20" width="40" height="30"/></svg>';
    const fileInput = container.querySelector('input[type="file"][accept=".svg,.dxf,image/svg+xml"]') as HTMLInputElement;
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [new domWindow.File([twoPartSvg], 'two_parts.svg', { type: 'image/svg+xml' })],
    });
    await act(async () => {
      fileInput.dispatchEvent(new domWindow.Event('change', { bubbles: true }) as unknown as Event);
    });

    const dialog = await waitForImportModal();
    act(() => {
      (Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Add to bed') as HTMLButtonElement).click();
    });

    // Canvas must NOT render a "Multi-select" button or floating "Selection and grouping actions" toolbar
    const mainArea = container.querySelector('main') as HTMLElement;
    assert.ok(mainArea);
    assert.equal(
      mainArea.querySelector('[aria-label="Selection and grouping actions"]'),
      null,
      'Canvas must not render floating Selection and grouping actions toolbar',
    );
    assert.equal(
      Array.from(mainArea.querySelectorAll('button')).some((b) => b.textContent?.includes('Multi-select')),
      false,
      'Canvas area must not display a Multi-select button',
    );

    // Multi-select button in toolbar starts off (aria-pressed="false")
    const multiBtn = container.querySelector('button[aria-label="Multi-select parts"]') as HTMLButtonElement;
    assert.ok(multiBtn, 'Expected Multi-select toolbar button');
    assert.equal(multiBtn.getAttribute('aria-pressed'), 'false');

    // Open Cut Sequence popover and check both parts via row checkboxes WITHOUT clicking Multi first
    const seqBtn = container.querySelector('button[aria-label^="Cut Sequence"]') as HTMLButtonElement;
    assert.ok(seqBtn);
    act(() => {
      seqBtn.click();
    });
    const seqPopover = seqBtn.parentElement as HTMLElement;
    const rowCheckboxes = Array.from(seqPopover.querySelectorAll('ul input[type="checkbox"]')) as HTMLInputElement[];
    assert.equal(rowCheckboxes.length, 2, 'Expected 2 checkboxes in Cut Sequence');
    for (const cb of rowCheckboxes) {
      if (!cb.checked) {
        act(() => {
          cb.click();
        });
      }
    }
    assert.equal(rowCheckboxes.every((cb) => cb.checked), true);
    assert.equal(
      multiBtn.getAttribute('aria-pressed'),
      'true',
      'Multi-select should auto-activate as soon as more than one part is selected',
    );

    // Clicking the active Multi button opens "Selection and grouping actions" popover inside header under Multi
    act(() => {
      multiBtn.click();
    });
    const selectionPopover = multiBtn.parentElement?.querySelector(
      '[aria-label="Selection and grouping actions"]',
    ) as HTMLElement | null;
    assert.ok(selectionPopover, 'Expected Selection and grouping actions popover under Multi button');
    assert.equal(mainArea.querySelector('[aria-label="Selection and grouping actions"]'), null);
    // Close it again so sidebar interactions stay clean
    act(() => {
      multiBtn.click();
    });

    // Docked Options sidebar is gone; Options modal must NOT render multi-part / assembly controls
    assert.equal(container.querySelector('aside[aria-label="Inspector and settings"]'), null);
    act(() => {
      (container.querySelector('button[aria-label="Open options"]') as HTMLButtonElement).click();
    });
    const optionsModal = await waitForDialog('Expected Options modal after multi-select');
    assert.equal(optionsModal.textContent?.includes('Multi-part selection'), false);
    assert.equal(optionsModal.textContent?.includes('Assembly size (mm)'), false);
    act(() => {
      (optionsModal.querySelector('button[aria-label="Close options"]') as HTMLButtonElement).click();
    });
    assert.equal(container.querySelector('[role="dialog"]'), null);

    // Open Properties modal from main toolbar button
    const propsToolbarBtn = container.querySelector('button[aria-label="Part properties"]') as HTMLButtonElement;
    assert.ok(propsToolbarBtn, 'Expected Part properties toolbar button');
    act(() => {
      propsToolbarBtn.click();
    });

    const propsModal = await waitForDialog('Expected Properties modal to open from toolbar');
    assert.ok(propsModal.textContent?.includes('2 parts'));

    const groupBtn = Array.from(propsModal.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Group') as HTMLButtonElement;
    assert.ok(groupBtn, 'Expected Group button in Properties modal');

    act(() => {
      groupBtn.click();
    });
    assert.ok(propsModal.textContent?.includes('Group 1'), 'Expected assembly to be labeled Group 1');
    assert.ok(propsModal.textContent?.includes('Grouped assembly'));

    // Read assembly dimensions (initial bounds: [x:10..120 -> 110 wide, y:20..50 -> 30 tall])
    const getModalInput = (labelText: string): HTMLInputElement => {
      const label = Array.from(propsModal.querySelectorAll('label')).find((l) => l.textContent?.trim() === labelText);
      assert.ok(label, `Expected label "${labelText}" in Properties modal`);
      return label.querySelector('input') as HTMLInputElement;
    };

    const asmWidthBefore = Number(getModalInput('Width').value);
    const asmHeightBefore = Number(getModalInput('Height').value);
    assert.ok(Math.abs(asmWidthBefore - 110) < 0.2, `Expected width ~110, got ${asmWidthBefore}`);
    assert.ok(Math.abs(asmHeightBefore - 30) < 0.2, `Expected height ~30, got ${asmHeightBefore}`);

    // Rotate assembly 90° CCW -> width and height swap
    const rotateCcwBtn = propsModal.querySelector('button[aria-label="Rotate assembly 90° counter-clockwise"]') as HTMLButtonElement;
    assert.ok(rotateCcwBtn);
    act(() => {
      rotateCcwBtn.click();
    });
    const asmWidthAfterRot = Number(getModalInput('Width').value);
    const asmHeightAfterRot = Number(getModalInput('Height').value);
    assert.ok(Math.abs(asmWidthAfterRot - 30) < 0.2, `Expected swapped width ~30, got ${asmWidthAfterRot}`);
    assert.ok(Math.abs(asmHeightAfterRot - 110) < 0.2, `Expected swapped height ~110, got ${asmHeightAfterRot}`);

    // Resize assembly proportionally to 2x (width = 60 -> height = 220)
    const setText = (el: HTMLInputElement, val: string) => {
      const setter = Object.getOwnPropertyDescriptor(domWindow.HTMLInputElement.prototype, 'value')?.set;
      setter?.call(el, val);
      el.dispatchEvent(new domWindow.Event('input', { bubbles: true }) as unknown as Event);
      el.dispatchEvent(new domWindow.Event('change', { bubbles: true }) as unknown as Event);
    };
    const widthInput = getModalInput('Width');
    act(() => setText(widthInput, '60'));
    assert.equal(getModalInput('Height').value, '220.00');
    const resizeBtn = Array.from(propsModal.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Resize assembly') as HTMLButtonElement;
    act(() => {
      resizeBtn.click();
    });
    assert.ok(Math.abs(Number(getModalInput('Width').value) - 60) < 0.2);
    assert.ok(Math.abs(Number(getModalInput('Height').value) - 220) < 0.2);

    // Lock assembly and verify Locked state
    const lockBtn = Array.from(propsModal.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Lock') as HTMLButtonElement;
    assert.ok(lockBtn);
    act(() => {
      lockBtn.click();
    });
    assert.equal(lockBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(lockBtn.textContent?.trim(), 'Locked');

    // Ungroup assembly -> Group button returns, then Undo restores Group 1
    const ungroupBtn = Array.from(propsModal.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Ungroup') as HTMLButtonElement;
    assert.ok(ungroupBtn);
    act(() => {
      ungroupBtn.click();
    });
    assert.ok(propsModal.textContent?.includes('Ungrouped'));

    // Close modal so Undo toolbar button is clicked cleanly outside backdrop
    act(() => {
      (propsModal.querySelector('button[aria-label="Close properties"]') as HTMLButtonElement).click();
    });
    assert.equal(container.querySelector('[role="dialog"]'), null);

    const undoBtn = container.querySelector('button[aria-label="Undo"]') as HTMLButtonElement;
    act(() => {
      undoBtn.click();
    });
    act(() => {
      propsToolbarBtn.click();
    });
    const reopenedModal = await waitForDialog('Expected Properties modal after undo');
    assert.ok(reopenedModal.textContent?.includes('Group 1'), 'Expected Undo to restore Group 1');
    act(() => {
      (reopenedModal.querySelector('button[aria-label="Close properties"]') as HTMLButtonElement).click();
    });
    assert.equal(container.querySelector('[role="dialog"]'), null);

    // Floating Path Status chip on canvas must be gone, and footer Info button opens combined modal
    assert.equal(container.querySelector('button[aria-label="Expand path status"]'), null);
    assert.equal(container.querySelector('button[aria-label="Collapse path status"]'), null);
    const statsBtn = container.querySelector('button[aria-label^="Open info"]') as HTMLButtonElement;
    assert.ok(statsBtn, 'Expected Info button in footer');
    act(() => {
      statsBtn.click();
    });
    const statsModal = await waitForDialog('Expected Info & Status modal to open');
    assert.ok(statsModal.textContent?.includes('Info & Status'));
    assert.ok(statsModal.textContent?.includes('Total length'));
    assert.ok(statsModal.textContent?.includes('Bed size'));
    assert.ok(statsModal.textContent?.includes('Remnant'));
    act(() => {
      (statsModal.querySelector('button[aria-label="Close info"]') as HTMLButtonElement).click();
    });
    assert.equal(container.querySelector('[role="dialog"]'), null);

    // 0° / 90° orientation toggle button must be in the footer directly in front of zoom controls
    const rotateBtn = container.querySelector(
      'button[aria-label*="Bed view is rotated 90°"], button[aria-label*="Bed view is upright (0°)"]',
    ) as HTMLButtonElement;
    assert.ok(rotateBtn, 'Expected 0° / 90° orientation toggle button in footer');
    const zoomGroup = container.querySelector('[role="group"][aria-label="Canvas zoom controls"]');
    assert.ok(zoomGroup, 'Expected canvas zoom controls');
    assert.equal(
      rotateBtn.nextElementSibling,
      zoomGroup,
      'Expected 0° / 90° button to be positioned directly in front of zoom controls',
    );

    const initialRotateText = rotateBtn.textContent?.trim();
    assert.ok(initialRotateText === '0°' || initialRotateText === '90°');
    act(() => {
      rotateBtn.click();
    });
    const toggledRotateText = rotateBtn.textContent?.trim();
    assert.notEqual(initialRotateText, toggledRotateText, 'Expected orientation button to toggle between 0° and 90°');

    // Verify Properties and Options buttons in TopBar
    const topBarPropsBtn = container.querySelector('button[aria-label="Part properties"]') as HTMLButtonElement;
    assert.ok(topBarPropsBtn, 'Expected Properties button in TopBar');
    const optionsBtn = container.querySelector('button[aria-label="Open options"]') as HTMLButtonElement;
    assert.ok(optionsBtn, 'Expected Options button in TopBar');

    // Verify Cut Sequence, Multi, and Layers popovers open and toggle cleanly
    const cutSeqBtn = container.querySelector('button[aria-label^="Cut Sequence"]') as HTMLButtonElement;
    assert.ok(cutSeqBtn, 'Expected Cut Sequence button');
    act(() => {
      cutSeqBtn.click();
    });
    assert.equal(cutSeqBtn.getAttribute('aria-expanded'), 'true');
    assert.ok(container.textContent?.includes('Cut Sequence'));

    const multiPopoverBtn = container.querySelector('button[aria-label="Multi-select parts"]') as HTMLButtonElement;
    assert.ok(multiPopoverBtn, 'Expected Multi button');
    act(() => {
      multiPopoverBtn.click();
    });
    assert.equal(multiPopoverBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(cutSeqBtn.getAttribute('aria-expanded'), 'false');
    assert.ok(container.textContent?.includes('Selection & Grouping'));

    const layersBtn = container.querySelector('button[aria-label="Layer visibility"]') as HTMLButtonElement;
    assert.ok(layersBtn, 'Expected Layers button');
    act(() => {
      layersBtn.click();
    });
    assert.equal(layersBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(multiPopoverBtn.getAttribute('aria-expanded'), 'false');
    assert.ok(container.textContent?.includes('Parts Geometry'));

    act(() => {
      layersBtn.click();
    });
    assert.equal(layersBtn.getAttribute('aria-expanded'), 'false');

    // Test toggle off for Cut Sequence and Multi
    act(() => {
      cutSeqBtn.click();
    });
    assert.equal(cutSeqBtn.getAttribute('aria-expanded'), 'true');
    act(() => {
      cutSeqBtn.click();
    });
    assert.equal(cutSeqBtn.getAttribute('aria-expanded'), 'false');

    act(() => {
      multiPopoverBtn.click();
    });
    assert.equal(multiPopoverBtn.getAttribute('aria-expanded'), 'true');
    act(() => {
      multiPopoverBtn.click();
    });
    assert.equal(multiPopoverBtn.getAttribute('aria-expanded'), 'false');

    // Verify TopBar Grid & Snap split button and popover controls
    const snapToggleBtn = container.querySelector('button[aria-label="Toggle grid snap"]') as HTMLButtonElement;
    const snapIntervalBtn = container.querySelector('button[aria-label="Grid snap interval"]') as HTMLButtonElement;
    assert.ok(snapToggleBtn && snapIntervalBtn, 'Expected Grid Snap split button in TopBar');
    assert.equal(snapToggleBtn.getAttribute('aria-pressed'), 'false');

    // Pressing G toggles snap on/off
    act(() => {
      domWindow.dispatchEvent(new domWindow.KeyboardEvent('keydown', { key: 'g', bubbles: true }));
    });
    assert.equal(snapToggleBtn.getAttribute('aria-pressed'), 'true');

    // Open Grid & Snap popover
    act(() => {
      snapIntervalBtn.click();
    });
    assert.equal(snapIntervalBtn.getAttribute('aria-expanded'), 'true');
    const snapDialog = container.querySelector('[role="dialog"][aria-label="Grid snap settings"]') as HTMLElement;
    assert.ok(snapDialog, 'Expected Grid snap settings popover');

    const preset10Btn = Array.from(snapDialog.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '10',
    ) as HTMLButtonElement;
    assert.ok(preset10Btn);
    act(() => {
      preset10Btn.click();
    });
    assert.ok(snapToggleBtn.textContent?.includes('10mm'));

    const alignGroup = snapDialog.querySelector('[role="group"][aria-label="Grid snap alignment reference"]') as HTMLElement;
    const bothBtn = Array.from(alignGroup.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Both',
    ) as HTMLButtonElement;
    act(() => {
      bothBtn.click();
    });
    assert.equal(bothBtn.getAttribute('aria-pressed'), 'true');

    const customIntervalInput = snapDialog.querySelector(
      'input[aria-label="Custom grid interval (mm)"]',
    ) as HTMLInputElement;
    act(() => {
      customIntervalInput.focus();
      const setter = Object.getOwnPropertyDescriptor(domWindow.HTMLInputElement.prototype, 'value')?.set;
      setter?.call(customIntervalInput, '2.5');
      customIntervalInput.dispatchEvent(new domWindow.Event('input', { bubbles: true }) as unknown as Event);
    });
    assert.ok(snapToggleBtn.textContent?.includes('2.5mm'));

    act(() => {
      snapIntervalBtn.click();
    });
    assert.equal(snapIntervalBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(container.querySelector('[role="dialog"][aria-label="Grid snap settings"]'), null);
  });
});
