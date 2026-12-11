#!/usr/bin/env node
import { existsSync, mkdirSync, renameSync, watch, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { ArchitectureGraph } from './ArchitectureGraph.ts';
import { createGenerator, type FileChanges } from './generate.ts';
import * as Mermaid from './Mermaid.ts';

const usage = `Usage: slayers-effect-graph [options]

Writes the architecture graph of an Effect project: its services, their methods, use cases,
and who requires and calls whom.

Options:
  -p, --project <file>    tsconfig.json of the project (default: ./tsconfig.json)
  -o, --out <file>        Output file (default: standard output)
  -f, --format <format>   json (default), mermaid (services) or layers (Layer roots)
  -r, --root <dir>        Analyze only files under <dir>; its subdirectories are the domains
                          (default: the deepest directory holding every source file)
  -x, --exclude <glob>    Skip files matching <glob>, relative to the tsconfig directory.
                          Repeatable. Test files (*.test.*, *.spec.*) are always skipped.
  -g, --group <s=group>   Files ending with <s> get <group>, e.g. .handlers.ts=http. Repeatable.
                          The group usecase marks use-case files.
  -k, --kind <s=kind>     Service classes ending with <s> get <kind>, e.g. Gateway=adapter.
  -w, --watch             Regenerate when a source file changes (requires --out)
  -h, --help              Show this help
`;

const formats: Record<string, (graph: ArchitectureGraph) => string> = {
  json: (graph) => JSON.stringify(graph, null, 2),
  mermaid: Mermaid.services,
  layers: Mermaid.layers,
};

const pairs = (values: ReadonlyArray<string>, option: string) =>
  Object.fromEntries(
    values.map((value) => {
      const separator = value.indexOf('=');
      if (separator <= 0) throw new Error(`--${option} expects <suffix>=<name>, got "${value}"`);
      return [value.slice(0, separator), value.slice(separator + 1)];
    }),
  );

const main = () => {
  const { values } = parseArgs({
    options: {
      project: { type: 'string', short: 'p', default: 'tsconfig.json' },
      out: { type: 'string', short: 'o' },
      format: { type: 'string', short: 'f', default: 'json' },
      root: { type: 'string', short: 'r' },
      exclude: { type: 'string', short: 'x', multiple: true, default: [] },
      group: { type: 'string', short: 'g', multiple: true, default: [] },
      kind: { type: 'string', short: 'k', multiple: true, default: [] },
      watch: { type: 'boolean', short: 'w', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    process.stdout.write(usage);
    return;
  }
  const render = formats[values.format];
  if (!render) throw new Error(`Unknown --format "${values.format}"`);
  if (values.watch && !values.out) throw new Error('--watch requires --out');

  const project = path.resolve(values.project);
  const projectRoot = path.dirname(project);
  const out = values.out ? path.resolve(values.out) : undefined;
  const options = {
    project,
    ...(values.root ? { root: path.relative(projectRoot, path.resolve(values.root)) } : {}),
    exclude: values.exclude,
    groups: pairs(values.group, 'group'),
    kinds: pairs(values.kind, 'kind'),
  };
  let generator = createGenerator(options);

  const run = (changes?: FileChanges) => {
    const started = performance.now();
    const graph = generator.generate(changes);
    const output = `${render(graph)}\n`;
    if (!out) {
      process.stdout.write(output);
      return;
    }
    // Write then rename, so a reader never sees half a file.
    mkdirSync(path.dirname(out), { recursive: true });
    const temporary = `${out}.${process.pid}.tmp`;
    writeFileSync(temporary, output);
    renameSync(temporary, out);
    const { services, methods, useCases, programs } = graph.stats;
    const shown = path.relative(process.cwd(), out);
    process.stderr.write(
      `${shown.startsWith('..') ? out : shown}: ${services} services, ${methods} methods, ` +
        `${useCases} use cases, ${programs} programs (${Math.round(performance.now() - started)} ms)\n`,
    );
  };

  if (!values.watch) {
    try {
      run();
    } finally {
      generator.close();
    }
    return;
  }

  run();
  const changed = new Set<string>();
  const created = new Set<string>();
  const deleted = new Set<string>();
  let configChanged = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    try {
      if (configChanged) {
        // A tsconfig change can change the file list: start over.
        generator.close();
        generator = createGenerator(options);
        run();
      } else {
        run({ changed: [...changed], created: [...created], deleted: [...deleted] });
      }
    } catch (error) {
      process.stderr.write(`slayers-effect-graph: ${String(error)}\n`);
    }
    changed.clear();
    created.clear();
    deleted.clear();
    configChanged = false;
  };
  const watcher = watch(projectRoot, { recursive: true }, (event, name) => {
    if (!name) return;
    const file = path.resolve(projectRoot, name);
    if (file.includes(`${path.sep}node_modules${path.sep}`)) return;
    if (/tsconfig[^/\\]*\.json$/.test(file)) {
      configChanged = true;
    } else if (/\.[cm]?tsx?$/.test(file)) {
      for (const set of [changed, created, deleted]) set.delete(file);
      if (!existsSync(file)) deleted.add(file);
      else if (event === 'rename') created.add(file);
      else changed.add(file);
    } else {
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(flush, 120);
  });
  const stop = () => {
    watcher.close();
    clearTimeout(timer);
    generator.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
};

try {
  main();
} catch (error) {
  process.stderr.write(
    `slayers-effect-graph: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
