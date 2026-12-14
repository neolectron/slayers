import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ArchitectureGraph } from './ArchitectureGraph.ts';
import { createGenerator, generate } from './generate.ts';

const packageRoot = path.resolve(fileURLToPath(import.meta.url), '../../..');
const fixture = path.join(packageRoot, 'test/graph-fixture');
const project = path.join(fixture, 'tsconfig.json');

/** A copy of the fixture, resolving `effect` like the original: the checker needs its types. */
const copyFixture = (directory: string) => {
  cpSync(path.join(fixture, 'src'), path.join(directory, 'src'), { recursive: true });
  symlinkSync(path.join(packageRoot, 'node_modules'), path.join(directory, 'node_modules'));
  writeFileSync(
    path.join(directory, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        noEmit: true,
        module: 'nodenext',
        strict: true,
        allowImportingTsExtensions: true,
      },
      include: ['src/**/*.ts'],
    }),
  );
};

describe('generate', () => {
  let graph: ArchitectureGraph;
  beforeAll(() => {
    graph = generate({ project });
  });

  it('finds the services by key, with what their layers require and which layers provide them', () => {
    expect(
      graph.services.map(({ key, name, file, line, requires, layers }) => ({
        key,
        name,
        file,
        line,
        requires,
        layers,
      })),
    ).toEqual([
      {
        key: 'fixture/BillingRepository',
        name: 'BillingRepository',
        file: 'src/billing/billing.repo.ts',
        line: 9,
        requires: [],
        layers: ['BillingRepositoryLive'],
      },
      {
        key: 'fixture/BillingService',
        name: 'BillingService',
        file: 'src/billing/billing.service.ts',
        line: 4,
        requires: ['fixture/BillingRepository'],
        layers: ['AppLayer', 'BillingService.layer'],
      },
      {
        key: 'fixture/OrdersService',
        name: 'OrdersService',
        file: 'src/orders/orders.service.ts',
        line: 4,
        requires: ['fixture/BillingService'],
        layers: ['AppLayer', 'OrdersService.layer'],
      },
    ]);
  });

  it('reads the methods from the shape, their span and their calls, through local helpers', () => {
    expect(
      graph.services.flatMap((service) =>
        service.methods.map(({ id, spanName, line, calls }) => [id, spanName, line, calls]),
      ),
    ).toEqual([
      // Declared in a type, implemented by `Layer.effect`: located at the implementation.
      ['fixture/BillingRepository#findInvoice', 'BillingRepository.findInvoice', 22, []],
      ['fixture/BillingRepository#saveInvoice', 'BillingRepository.saveInvoice', 25, []],
      // `charge` calls the repository through the helper `loadInvoice`.
      [
        'fixture/BillingService#charge',
        'Billing.charge',
        19,
        ['fixture/BillingRepository#findInvoice'],
      ],
      // `refund` is returned as a shorthand of a local `Effect.fn`.
      [
        'fixture/BillingService#refund',
        'Billing.refund',
        23,
        ['fixture/BillingRepository#findInvoice', 'fixture/BillingRepository#saveInvoice'],
      ],
      // No span: none is made up.
      ['fixture/OrdersService#count', null, 13, []],
      ['fixture/OrdersService#place', 'Orders.place', 8, ['fixture/BillingService#charge']],
    ]);
  });

  it('finds the programs, what their type requires and what they call, across files', () => {
    expect(
      graph.programs.map(({ id, spanName, exported, requires, calls }) => [
        id,
        spanName,
        exported,
        requires,
        calls,
      ]),
    ).toEqual([
      [
        'src/orders/orders.http.ts#handleCheckout',
        'http.checkout',
        true,
        ['fixture/BillingService', 'fixture/OrdersService'],
        ['src/orders/orders.usecases.ts#checkout'],
      ],
      ['src/orders/orders.usecases.ts#audit', 'Checkout.audit', false, [], []],
      [
        'src/orders/orders.usecases.ts#cancel',
        'Checkout.cancel',
        true,
        ['fixture/BillingService'],
        ['fixture/BillingService#refund'],
      ],
      [
        'src/orders/orders.usecases.ts#checkout',
        'Checkout.run',
        true,
        ['fixture/BillingService', 'fixture/OrdersService'],
        ['fixture/BillingService#refund', 'fixture/OrdersService#place'],
      ],
      [
        'src/orders/orders.usecases.ts#run',
        'Checkout.runAudit',
        true,
        [],
        ['src/orders/orders.usecases.ts#audit'],
      ],
    ]);
  });

  it('reads each layer from its type, and the layers it is built from', () => {
    expect(graph.layers).toEqual([
      {
        id: 'AppLayer',
        file: 'src/main.ts',
        line: 6,
        provides: ['fixture/BillingService', 'fixture/OrdersService'],
        requires: [],
        errors: [],
        uses: ['OrdersService.layer', 'BillingService.layer', 'BillingRepositoryLive'],
      },
      {
        id: 'BillingRepositoryLive',
        file: 'src/billing/billing.repo.ts',
        line: 17,
        provides: ['fixture/BillingRepository'],
        requires: [],
        errors: [],
        uses: [],
      },
      {
        id: 'BillingService.layer',
        file: 'src/billing/billing.service.ts',
        line: 27,
        provides: ['fixture/BillingService'],
        requires: ['fixture/BillingRepository'],
        errors: [],
        uses: [],
      },
      {
        id: 'OrdersService.layer',
        file: 'src/orders/orders.service.ts',
        line: 17,
        provides: ['fixture/OrdersService'],
        requires: ['fixture/BillingService'],
        errors: [],
        uses: [],
      },
    ]);
    expect(graph.stats).toEqual({ services: 3, methods: 6, programs: 5, layers: 4, calls: 9 });
  });

  it('takes the root and the exclusions from options', () => {
    const narrowed = generate({ project, root: 'src/orders', exclude: ['**/*.http.ts'] });
    // BillingService is a library here: it is required, but not described.
    expect(narrowed.services.map((service) => [service.key, service.requires])).toEqual([
      ['fixture/OrdersService', ['fixture/BillingService']],
    ]);
    expect(narrowed.programs.map((program) => program.spanName)).toEqual([
      'Checkout.audit',
      'Checkout.cancel',
      'Checkout.run',
      'Checkout.runAudit',
    ]);
  });
});

describe('createGenerator', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'effect-debug-graph-'));
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  it('sees files changed and added since the last run', () => {
    copyFixture(directory);
    const generator = createGenerator({ project: path.join(directory, 'tsconfig.json') });
    try {
      expect(generator.generate().stats.services).toBe(3);
      const repository = path.join(directory, 'src/billing/billing.repo.ts');
      writeFileSync(
        repository,
        readFileSync(repository, 'utf8').replace(
          "'BillingRepository.findInvoice'",
          "'Invoices.find'",
        ),
      );
      const clock = path.join(directory, 'src/billing/clock.ts');
      writeFileSync(
        clock,
        "import { Context } from 'effect';\nexport class Clock extends Context.Service<Clock, {}>()('fixture/Clock') {}\n",
      );
      const next = generator.generate({ changed: [repository], created: [clock] });
      expect(next.services.map((service) => service.name)).toEqual([
        'BillingRepository',
        'BillingService',
        'Clock',
        'OrdersService',
      ]);
      expect(
        next.services.flatMap((service) => service.methods.map((method) => method.spanName)),
      ).toContain('Invoices.find');
      rmSync(clock);
      expect(generator.generate({ deleted: [clock] }).stats.services).toBe(3);
    } finally {
      generator.close();
    }
  });
});

describe('slayers-effect-graph', () => {
  const bin = path.join(packageRoot, 'src/graph/bin.ts');
  const cli = (args: ReadonlyArray<string>) =>
    spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8' });
  let directory: string;
  beforeAll(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'slayers-effect-graph-'));
  });
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  it('writes the graph to --out', () => {
    const out = path.join(directory, 'nested/graph.json');
    const result = cli(['--project', project, '--out', out]);
    expect(result.status).toBe(0);
    expect(result.stderr).toMatch(/3 services, 6 methods, 4 layers, 5 programs/);
    const written = JSON.parse(readFileSync(out, 'utf8')) as ArchitectureGraph;
    expect(written.version).toBe(2);
    expect(written.services.map((service) => service.key)).toEqual([
      'fixture/BillingRepository',
      'fixture/BillingService',
      'fixture/OrdersService',
    ]);
  });

  it('prints to standard output, in the chosen format', () => {
    const mermaid = cli(['-p', project, '-f', 'mermaid']);
    expect(mermaid.status).toBe(0);
    expect(mermaid.stdout).toMatch(/^classDiagram/);
    expect(mermaid.stdout).toContain('fixture_OrdersService ..> fixture_BillingService : requires');

    const layers = cli(['-p', project, '-f', 'layers']);
    expect(layers.stdout).toMatch(/^flowchart TB/);
    expect(layers.stdout).toContain('layer_AppLayer --> layer_BillingRepositoryLive');

    const json = cli(['-p', project, '-x', '**/billing/**']);
    const graph = JSON.parse(json.stdout) as ArchitectureGraph;
    expect(graph.services.map((service) => service.key)).toEqual(['fixture/OrdersService']);
  });

  it('explains itself with --help and refuses bad input with exit code 1', () => {
    const help = cli(['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--watch, -w');
    expect(help.stdout).toContain('TypeScript checker');
    expect(help.stdout).not.toContain('--group');

    const watchWithoutOut = cli(['-p', project, '--watch']);
    expect(watchWithoutOut.status).toBe(1);
    expect(watchWithoutOut.stderr).toContain('--watch requires --out');

    const missing = cli(['-p', path.join(directory, 'nope.json')]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('No such tsconfig');

    const format = cli(['-p', project, '-f', 'xml']);
    expect(format.status).not.toBe(0);
    expect(format.stderr).toContain('Invalid value for flag --format');
  });

  it('--watch rewrites the file on changes, survives a broken file, and stops on SIGTERM', async () => {
    const watched = path.join(directory, 'watched');
    copyFixture(watched);
    const out = path.join(watched, 'graph.json');
    const child = spawn(process.execPath, [
      bin,
      '-p',
      path.join(watched, 'tsconfig.json'),
      '-o',
      out,
      '-w',
    ]);
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    const runs = () => stderr.split('\n').filter((line) => line.includes('services')).length;
    const waitForRun = async (count: number) => {
      for (let attempt = 0; attempt < 100 && runs() < count; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(runs()).toBe(count);
      return (JSON.parse(readFileSync(out, 'utf8')) as ArchitectureGraph).services.map(
        (service) => service.name,
      );
    };
    try {
      expect(await waitForRun(1)).toEqual(['BillingRepository', 'BillingService', 'OrdersService']);
      const clock = path.join(watched, 'src/billing/clock.ts');
      writeFileSync(
        clock,
        "import { Context } from 'effect';\nexport class Clock extends Context.Service<Clock, {}>()('fixture/Clock') {}\n",
      );
      expect(await waitForRun(2)).toContain('Clock');
      rmSync(clock);
      expect(await waitForRun(3)).not.toContain('Clock');
      writeFileSync(path.join(watched, 'src/billing/broken.ts'), 'export const broken = (');
      await waitForRun(4);
      expect(child.exitCode).toBeNull();
    } finally {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await exited;
    }
  }, 30_000);
});
