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
    // Import parsers load on demand. Wait for the resulting UI update.
    for (let attempt = 0; attempt < 100 && getPlayPauseButton().getAttribute('aria-label') !== 'Play simulation'; attempt++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }

    assert.equal(getPlayPauseButton().getAttribute('aria-label'), 'Play simulation');
    assert.equal(Number(getSlider().value), 0, 'Simulation slider must reset to 0 after file import');
    assert.equal(rafCallbacks.size, 0, 'Simulation must not continue running after file import');
  });
});
