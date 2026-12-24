import { performance } from 'node:perf_hooks';
import { DEFAULT_MACHINE_SETTINGS } from '../types/cad';
import { autoOptimizeParts, computeToolpath, validateLayoutAndToolpath } from './optimizer';
import { SAMPLE_SETS } from './samples';

const SAMPLE_IDS = ['letters_block_eflt', 'repeated_as', 'letters_nest_tttt'];
const ITERATIONS = 3;

const results = SAMPLE_IDS.map((sampleId) => {
  const sample = SAMPLE_SETS.find((candidate) => candidate.id === sampleId);
  if (!sample) throw new Error(`Missing optimizer benchmark fixture: ${sampleId}`);

  const settings = {
    ...DEFAULT_MACHINE_SETTINGS,
    bedWidth: sample.bedPreset.width,
    bedHeight: sample.bedPreset.height,
  };
  const sourceParts = sample.buildParts(DEFAULT_MACHINE_SETTINGS.minCornerAngleDeg);

  // One warm-up run reduces first-call/JIT noise in the reported measurements.
  autoOptimizeParts(sourceParts, settings);

  const durationsMs: number[] = [];
  let finalResult: ReturnType<typeof autoOptimizeParts> | undefined;
  let finalValidation: ReturnType<typeof validateLayoutAndToolpath> | undefined;

  for (let iteration = 0; iteration < ITERATIONS; iteration++) {
    const start = performance.now();
    finalResult = autoOptimizeParts(sourceParts, settings);
    const toolpath = computeToolpath(finalResult.parts, settings);
    finalValidation = validateLayoutAndToolpath(finalResult.parts, toolpath, settings);
    durationsMs.push(performance.now() - start);
  }

  const sorted = [...durationsMs].sort((a, b) => a - b);
  return {
    sampleId,
    partCount: sourceParts.length,
    iterations: ITERATIONS,
    durationsMs: durationsMs.map((duration) => Number(duration.toFixed(2))),
    medianMs: Number(sorted[Math.floor(sorted.length / 2)].toFixed(2)),
    valid: finalValidation?.isValid ?? false,
    summary: finalResult?.summary,
  };
});

console.log(JSON.stringify({
  benchmark: 'thermopath-optimizer',
  node: process.version,
  generatedAt: new Date().toISOString(),
  results,
}, null, 2));

if (results.some((result) => !result.valid)) {
  process.exitCode = 1;
}
