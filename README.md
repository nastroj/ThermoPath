# ThermoPath

ThermoPath is a browser-based tool for arranging 2D parts and planning hot-wire
plotter toolpaths. Import SVG or DXF geometry, fit it to a configurable bed,
review the cut sequence, and export a DXF or HPGL/PLT file.

## Features

- Import SVG and DXF files, choose import units, resize all paths from an
  imported file together, and expand DXF block inserts. Convert SVG/DXF text
  to outlines before importing.
- Set a required quantity for each selected part and account for 1–3 stacked
  boards, rounding the required quantity up to complete cuts.
- Save and apply material presets for kerf, feed rate, and clearance.
- Configure bed dimensions, cutting clearance, rotation, and cut strategy.
- Automatically arrange parts to preserve a wide sheet remnant while making
  better use of the bed height.
- Optimize cut order and travel, with part-quality and shortest-path modes.
- Select entry and exit vertices, and add waypoints to routes between adjacent
  parts.
- Review the toolpath in the simulator and inspect validation warnings before
  exporting. The export view includes a toolpath drawing and collapsed raw
  output text.
- Export DXF R12 in millimetres or HPGL/PLT at 40 units per millimetre.
- Try built-in sample layouts, including repeated A, E, and V lettering.

Overlapping parts, bridge crossings, cut-path clearance violations, and
unrouted travel block export. Review other validation warnings and confirm
machine-specific settings before cutting.

## Run locally

### Requirements

- Node.js 20.19+ or 22.12+
- npm

### Install and start

```sh
npm ci
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

### Validate and build

```sh
npm run lint
npm test
npm run build
npm run preview
```

`npm run lint` runs the TypeScript type-check (`tsc --noEmit`). The production
build is written to `dist/`; `npm run preview` serves that build locally.

## Basic workflow

1. Import an SVG/DXF file or load a sample.
2. Set the plotter bed dimensions and review the imported geometry.
3. Select **Optimize Path** to arrange parts and plan their order and travel.
4. Use **Pick Corner** to pin entry/exit vertices, or edit a transition in
   **Cut Sequence** and add route waypoints on the canvas.
5. Inspect the simulation and validation results, then export DXF or PLT.

Custom travel routes apply to the adjacent part pair they were created for.
When custom routes are present, optimization preserves the current part order
and positions so those routes remain meaningful.

## Project checks

GitHub Actions runs the type-check, focused placement tests, and production
build for pushes and pull requests. See [CONTRIBUTING.md](./CONTRIBUTING.md)
for the local workflow.

## GitHub Pages

In **Settings → Pages → Build and deployment**, set **Source** to
**GitHub Actions**. The deploy workflow builds `dist/` and publishes it to
Pages on pushes to `main` or `master`. It can also be run manually from the
Actions tab.

## License

No license has been selected for this repository yet.
