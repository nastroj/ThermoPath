# Contributing

## Development setup

Use Node.js 20.19+ or 22.12+, then install the locked dependencies and start the
Vite development server:

```sh
npm ci
npm run dev
```

## Before opening a pull request

Run the same checks used by CI:

```sh
npm run lint
npm test
npm run build
```

For changes to routing or export behavior, also exercise representative sample
jobs in the app. Confirm that parts remain inside the bed, travel does not cross
geometry, cut-path clearance warnings are correct, and export-blocking issues
prevent export.

Keep changes focused and describe any user-visible behavior change in the
pull-request description.
