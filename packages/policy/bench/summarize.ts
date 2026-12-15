// Merges results/<runtime>/<suite>.json into one markdown table: avg / p75 / p99 per runtime.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import process from 'node:process';

interface Case {
  readonly name: string;
  readonly avg?: number;
  readonly p75?: number;
  readonly p99?: number;
  readonly error?: string;
}
interface Suite {
  readonly runtime: string;
  readonly notes: Record<string, unknown>;
  readonly cases: ReadonlyArray<Case>;
}
const print = (line: string) => process.stdout.write(`${line}\n`);

const dir = process.argv[2] ?? 'bench/results';
const runtimes = readdirSync(dir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .toSorted();

const fmt = (ns: number | undefined) =>
  ns === undefined
    ? '—'
    : ns < 1e3
      ? `${ns.toFixed(1)}ns`
      : ns < 1e6
        ? `${(ns / 1e3).toFixed(2)}µs`
        : `${(ns / 1e6).toFixed(2)}ms`;

for (const suite of ['policy', 'roles', 'http']) {
  const data = runtimes.map((rt) => {
    const file = `${dir}/${rt}/${suite}.json`;
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Suite) : undefined;
  });
  const names = [...new Set(data.flatMap((d) => d?.cases.map((c) => c.name) ?? []))];
  print(`\n### ${suite}\n`);
  print(`| case | ${data.map((d, i) => d?.runtime ?? runtimes[i]).join(' | ')} |`);
  print(`|---|${data.map(() => '---').join('|')}|`);
  for (const name of names) {
    const cells = data.map((d) => {
      const c = d?.cases.find((x) => x.name === name);
      return c?.error
        ? `ERR ${c.error}`
        : c
          ? `${fmt(c.avg)} / ${fmt(c.p75)} / ${fmt(c.p99)}`
          : '—';
    });
    print(`| ${name} | ${cells.join(' | ')} |`);
  }
  for (const [i, d] of data.entries())
    for (const [k, v] of Object.entries(d?.notes ?? {}))
      print(`\n- ${runtimes[i]}: ${k} = ${JSON.stringify(v)}`);
}
print('\ncells: avg / p75 / p99');
