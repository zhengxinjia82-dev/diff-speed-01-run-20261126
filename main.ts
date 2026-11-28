// Diff Speed entry driver, run by the harness as `node /bot/main.ts` on node22.
// Reads the cases from /input/cases.json (JSON array of {id, input}), answers
// each case on its own with run() from solve.js, and writes the answers in
// order to /output/answers.json. The MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR
// environment variables stand in for /input and /output outside a container.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';

// Turn V8's incremental marking off before solve.js is imported, so the whole
// diff runs without it — the same flag the house baseline runs with, which
// the rules allow an entry to tune the same way.
setFlagsFromString('--no-incremental-marking');

/** solve.js, imported by URL (a plain .js module, typed here by its contract). */
const { run } = (await import(new URL('./solve.js', import.meta.url).href)) as { run: (input: unknown) => unknown };

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const cases = JSON.parse(readFileSync(join(INPUT_DIR, 'cases.json'), 'utf8')) as { id: string; input: unknown }[];
const answers: unknown[] = [];
for (const c of cases) answers.push(run(c.input));
writeFileSync(join(OUTPUT_DIR, 'answers.json'), JSON.stringify(answers));
