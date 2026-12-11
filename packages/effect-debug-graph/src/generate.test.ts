import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ArchitectureGraph } from './ArchitectureGraph.ts';
import { createGenerator, generate } from './generate.ts';

const packageRoot = path.resolve(fileURLToPath(import.meta.url), '../..');
const fixture = path.join(packageRoot, 'test/fixture');
const project = path.join(fixture, 'tsconfig.json');

describe('generate', () => {
  let graph: ArchitectureGraph;
  beforeAll(() => {
    graph = generate({ project });
  });

  it('finds the services, their kind, key, domain and dependencies', () => {
    expect(
      graph.services.map(({ name, kind, key, domain, file, dependencies }) => ({
        name,
        kind,
        key,
        domain,
        file,
        dependencies,
      })),
    ).toEqual([
      {
        name: 'BillingRepository',
        kind: 'repository',
        key: 'fixture/BillingRepository',
        domain: 'billing',
        file: 'src/billing/billing.repo.ts',
        dependencies: [],
      },
      {
        name: 'BillingService',
        kind: 'service',
        key: 'fixture/BillingService',
        domain: 'billing',
        file: 'src/billing/billing.service.ts',
        dependencies: ['BillingRepository'],
      },
      {
        name: 'OrdersService',
        kind: 'service',
        key: 'fixture/OrdersService',
        domain: 'orders',
        file: 'src/orders/orders.service.ts',
        dependencies: ['BillingService'],
      },
    ]);
  });

  it('names each method span after Effect.fn, or <Service>.<method> without one', () => {
    expect(
      graph.services.flatMap((service) =>
        service.methods.map((method) => [method.id, method.spanName]),
      ),
    ).toEqual([
      ['BillingRepository.findInvoice', 'BillingRepository.findInvoice'],
      ['BillingRepository.saveInvoice', 'BillingRepository.saveInvoice'],
      ['BillingService.charge', 'Billing.charge'],
      ['BillingService.refund', 'Billing.refund'],
      ['OrdersService.count', 'OrdersService.count'],
      ['OrdersService.place', 'Orders.place'],
    ]);
    const charge = graph.services[1]?.methods[0];
    expect(charge).toMatchObject({ file: 'src/billing/billing.service.ts', line: 19 });
  });

  it('finds exported Effect.fn programs of use-case files, with the methods they call', () => {
    expect(graph.useCases).toEqual([
      {
        id: 'usecase:Checkout.cancel',
        name: 'cancel',
        spanName: 'Checkout.cancel',
        domain: 'orders',
        file: 'src/orders/orders.usecases.ts',
        line: 13,
        dependencies: ['BillingService'],
        calls: ['BillingService.refund'],
      },
      {
        id: 'usecase:Checkout.run',
        name: 'checkout',
        spanName: 'Checkout.run',
        domain: 'orders',
        file: 'src/orders/orders.usecases.ts',
        line: 5,
        dependencies: ['BillingService', 'OrdersService'],
        calls: ['BillingService.refund', 'OrdersService.place'],
      },
      {
        id: 'usecase:Checkout.runAudit',
        name: 'run',
        spanName: 'Checkout.runAudit',
        domain: 'orders',
        file: 'src/orders/orders.usecases.ts',
        line: 24,
        dependencies: [],
        calls: [],
      },
    ]);
  });

  it('links services that yield each other and methods that call each other', () => {
    expect(graph.edges).toEqual([
      {
        kind: 'requires',
        from: 'BillingService',
        to: 'BillingRepository',
        sourceService: 'BillingService',
        targetService: 'BillingRepository',
      },
      {
        kind: 'calls',
        from: 'BillingService.charge',
        to: 'BillingRepository.findInvoice',
        sourceService: 'BillingService',
        targetService: 'BillingRepository',
        via: 'loadInvoice',
      },
      {
        kind: 'calls',
        from: 'BillingService.refund',
        to: 'BillingRepository.findInvoice',
        sourceService: 'BillingService',
        targetService: 'BillingRepository',
        via: 'loadInvoice',
      },
      {
        kind: 'calls',
        from: 'BillingService.refund',
        to: 'BillingRepository.saveInvoice',
        sourceService: 'BillingService',
        targetService: 'BillingRepository',
      },
      {
        kind: 'requires',
        from: 'OrdersService',
        to: 'BillingService',
        sourceService: 'OrdersService',
        targetService: 'BillingService',
      },
      {
        kind: 'calls',
        from: 'OrdersService.place',
        to: 'BillingService.charge',
        sourceService: 'OrdersService',
        targetService: 'BillingService',
      },
    ]);
  });

  it('lists every span name as a program, skipping test files', () => {
    expect(
      graph.programs.map(({ spanName, id, group, domain, owner }) => [
        spanName,
        id,
        group,
        domain,
        owner,
      ]),
    ).toEqual([
      ['Billing.charge', 'BillingService.charge', 'service', 'billing', 'BillingService'],
      ['Billing.refund', 'BillingService.refund', 'service', 'billing', 'BillingService'],
      [
        'BillingRepository.findInvoice',
        'BillingRepository.findInvoice',
        'repository',
        'billing',
        'BillingRepository',
      ],
      [
        'BillingRepository.saveInvoice',
        'BillingRepository.saveInvoice',
        'repository',
        'billing',
        'BillingRepository',
      ],
      ['Checkout.audit', 'program:Checkout.audit', 'usecase', 'orders', null],
      ['Checkout.cancel', 'usecase:Checkout.cancel', 'usecase', 'orders', null],
      ['Checkout.run', 'usecase:Checkout.run', 'usecase', 'orders', null],
      ['Checkout.runAudit', 'usecase:Checkout.runAudit', 'usecase', 'orders', null],
      ['http.checkout', 'program:http.checkout', 'http', 'orders', null],
      ['Orders.place', 'OrdersService.place', 'service', 'orders', 'OrdersService'],
      ['OrdersService.count', 'OrdersService.count', 'service', 'orders', 'OrdersService'],
    ]);
  });

  it('finds layer roots and counts everything', () => {
    expect(graph.layerRoots).toEqual([
      {
        id: 'AppLayer',
        name: 'AppLayer',
        services: ['BillingService', 'OrdersService'],
        file: 'src/main.ts',
        line: 6,
      },
    ]);
    expect(graph.stats).toEqual({
      services: 3,
      methods: 6,
      programs: 11,
      useCases: 3,
      useCaseCalls: 3,
      serviceDependencies: 2,
      methodCalls: 4,
    });
  });

  it('takes the root, exclusions and conventions from options', () => {
    const narrowed = generate({
      project,
      root: 'src/orders',
      exclude: ['**/*.http.ts'],
      groups: { '.usecases.ts': 'workflow' },
      kinds: { Service: 'domain-service' },
    });
    expect(narrowed.services.map(({ name, kind, domain }) => [name, kind, domain])).toEqual([
      ['OrdersService', 'domain-service', 'application'],
    ]);
    expect(narrowed.useCases).toEqual([]);
    expect(narrowed.programs.map(({ spanName, group }) => [spanName, group])).toEqual([
      ['Checkout.audit', 'workflow'],
      ['Checkout.cancel', 'workflow'],
      ['Checkout.run', 'workflow'],
      ['Checkout.runAudit', 'workflow'],
      ['Orders.place', 'domain-service'],
      ['OrdersService.count', 'domain-service'],
    ]);
  });
});

describe('createGenerator', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'effect-debug-graph-'));
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  it('sees files changed and added since the last run', () => {
    cpSync(path.join(fixture, 'src'), path.join(directory, 'src'), { recursive: true });
    writeFileSync(
      path.join(directory, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { noEmit: true }, include: ['src/**/*.ts'] }),
    );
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
      expect(next.programs.map((program) => program.spanName)).toContain('Invoices.find');
      rmSync(clock);
      expect(generator.generate({ deleted: [clock] }).stats.services).toBe(3);
    } finally {
      generator.close();
    }
  });
});

describe('cli', () => {
  it('writes the graph to --out', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'effect-debug-graph-cli-'));
    try {
      const out = path.join(directory, 'graph.json');
      execFileSync(process.execPath, [
        path.join(packageRoot, 'src/cli.ts'),
        '--project',
        project,
        '--out',
        out,
      ]);
      const written = JSON.parse(readFileSync(out, 'utf8')) as ArchitectureGraph;
      expect(written.stats.services).toBe(3);
      expect(written.useCases.map((useCase) => useCase.spanName)).toEqual([
        'Checkout.cancel',
        'Checkout.run',
        'Checkout.runAudit',
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
