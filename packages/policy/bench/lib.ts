// Shared bench plumbing: detects the runtime, runs mitata, and writes a compact JSON summary of
// every case (avg/p75/p99 in ns) plus free-form notes to $BENCH_OUT/<suite>.json.
import { mkdirSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { run } from 'mitata';

interface RuntimeGlobals {
  readonly Bun?: { readonly version: string };
  readonly Deno?: { readonly version: { readonly deno: string } };
}
const globals = globalThis as RuntimeGlobals;

export const runtime: string = globals.Bun
  ? `bun ${globals.Bun.version}`
  : globals.Deno
    ? `deno ${globals.Deno.version.deno}`
    : `node ${process.version}`;

export const env = (name: string): string | undefined => process.env[name];

export const print = (line: string) => {
  process.stdout.write(`${line}\n`);
};

const notes: Record<string, unknown> = {};

/** Records an extra fact (e.g. roles invocations per request) in the suite's summary. */
export const note = (key: string, value: unknown) => {
  notes[key] = value;
  print(`# ${key}: ${JSON.stringify(value)}`);
};

/** Fails loudly when a case does not do what it claims, so a broken bench can't report numbers. */
export const check = (label: string, ok: boolean) => {
  if (!ok) throw new Error(`bench sanity check failed: ${label}`);
};

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : JSON.stringify(error);

export const runSuite = async (suite: string) => {
  print(`# ${suite} on ${runtime}`);
  const { benchmarks } = await run({
    colors: false,
    print,
    format: { mitata: { name: 'longest' } },
  });
  const cases = benchmarks.flatMap((trial) =>
    trial.runs.map((r) => ({
      name: r.name,
      avg: r.stats?.avg,
      p75: r.stats?.p75,
      p99: r.stats?.p99,
      error: r.error === undefined ? undefined : messageOf(r.error),
    })),
  );
  const dir = env('BENCH_OUT');
  if (dir) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      `${dir}/${suite}.json`,
      JSON.stringify({ suite, runtime, notes, cases }, null, 2),
    );
  }
};
