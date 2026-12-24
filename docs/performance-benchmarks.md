# ThermoPath performance benchmarks

## Run

Use the repository's supported Node version (Node 22 in CI):

```bash
npm ci
npm run bench:optimizer
```

The benchmark runs the same representative production fixtures on every revision:

- `letters_block_eflt`
- `repeated_as`
- `letters_nest_tttt`

Each fixture receives one warm-up run followed by three measured runs. The reported duration includes nesting, toolpath generation, and final validation. The median is reported alongside individual durations and the validity result.

## Comparing revisions

To measure an optimization, run the benchmark on the parent revision and the candidate revision on the same machine, with the same Node version and power profile. Compare each fixture's median independently; do not compare results from different machines as if they were controlled measurements.

A performance change is acceptable only if all fixtures remain valid and the existing test, type-check, and production build steps pass. Do not loosen geometry tolerances or remove exact polygon validation to improve benchmark numbers.

## Spatial-index correctness

The uniform-grid index is a broad-phase filter only. Its query may return false positives, but it must never omit a bounding box that intersects the query bounds after the requested margin is applied. Existing AABB and exact polygon predicates remain the final authority.
