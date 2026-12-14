import { ConfigProvider, Context, Data, Effect, Layer } from 'effect';
import { describe, expect, it } from 'vitest';
import { AppLayer } from '../test/graph-fixture/src/main.ts';
import { OrdersService } from '../test/graph-fixture/src/orders/orders.service.ts';
import * as Dashboard from './Dashboard.ts';
import { LiveTelemetry } from './LiveTelemetry.ts';
import * as ServiceMap from './ServiceMap.ts';

const placeOrder = Effect.gen(function* () {
  return yield* (yield* OrdersService).place('42');
});

/** Each build by what it provides, and what it read. */
const shape = (builds: ReadonlyArray<ServiceMap.LayerBuild>) =>
  builds.map((build) => [build.provides.join(' + '), build.requires]);

describe('ServiceMap.observe', () => {
  it('records each layer build: what it provides, what it read, nested in its parent', async () => {
    const { result, builds } = await Effect.gen(function* () {
      const result = yield* placeOrder;
      return { result, builds: yield* ServiceMap.builds };
    }).pipe(Effect.provide(AppLayer), ServiceMap.observe, Effect.runPromise);

    // The program runs as without it.
    expect(result).toEqual({ orderId: '42', amount: 0 });
    expect(shape(builds)).toEqual([
      ['fixture/BillingService + fixture/OrdersService', []],
      ['fixture/BillingRepository', []],
      ['fixture/BillingService + fixture/OrdersService', []],
      ['fixture/BillingService', ['fixture/BillingRepository']],
      ['fixture/OrdersService', []],
      ['fixture/OrdersService', ['fixture/BillingService']],
    ]);
    expect(builds.map((build) => build.parent)).toEqual([null, 1, 1, 3, 3, 5]);
    expect(builds.every((build) => build.status === 'success' && build.durationMs !== null)).toBe(
      true,
    );
  });

  it('sees every Effect.provide under it, and keeps a layer shared across them built once', async () => {
    let built = 0;
    class Clock extends Context.Service<Clock, { readonly now: number }>()('test/Clock') {}
    const ClockLayer = Layer.effect(
      Clock,
      Effect.sync(() => {
        built += 1;
        return { now: 1 };
      }),
    );
    class Audit extends Context.Service<Audit, { readonly at: number }>()('test/Audit') {}
    const AuditLayer = Layer.effect(
      Audit,
      Effect.map(Effect.service(Clock), (c) => ({ at: c.now })),
    );

    const builds = await Effect.gen(function* () {
      yield* Effect.service(Audit);
      return yield* ServiceMap.builds;
    }).pipe(
      // Two provides on purpose: the inner one reuses the layer the outer one built.
      // @effect-diagnostics-next-line multipleEffectProvide:off
      Effect.provide(AuditLayer.pipe(Layer.provide(ClockLayer))),
      Effect.provide(ClockLayer),
      ServiceMap.observe,
      Effect.runPromise,
    );
    expect(built).toBe(1);
    expect(shape(builds)).toEqual([
      ['test/Clock', []],
      ['test/Audit', []],
      ['test/Audit', ['test/Clock']],
    ]);
  });

  it('sees a service built without the memo map in the context of the builds that get it', async () => {
    class Clock extends Context.Service<Clock, { readonly now: number }>()('test/Clock') {}
    class Audit extends Context.Service<Audit, { readonly at: number }>()('test/Audit') {}
    const AuditLayer = Layer.effect(
      Audit,
      Effect.map(Effect.service(Clock), (c) => ({ at: c.now })),
    );
    const builds = await ServiceMap.builds.pipe(
      Effect.provide(AuditLayer.pipe(Layer.provide(Layer.succeed(Clock)({ now: 1 })))),
      ServiceMap.observe,
      Effect.runPromise,
    );
    // `Layer.succeed` has no build of its own: Audit's build had Clock, and read it.
    expect(builds.map((build) => [build.provides, build.requires, build.context])).toEqual([
      [['test/Audit'], [], []],
      [['test/Audit'], ['test/Clock'], ['test/Clock']],
    ]);
  });

  it('records a build that fails', async () => {
    class Broken extends Data.TaggedError('Broken') {}
    class Database extends Context.Service<Database, {}>()('test/Database') {}
    const recorded: Array<ServiceMap.LayerBuild> = [];
    await Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Effect.void.pipe(Effect.provide(Layer.effect(Database, Effect.fail(new Broken())))),
      );
      recorded.push(...(yield* ServiceMap.builds));
      return exit;
    }).pipe(ServiceMap.observe, Effect.runPromise);
    expect(recorded.map((build) => [build.provides, build.status])).toEqual([[[], 'failure']]);
  });

  it('records nothing outside it', async () => {
    expect(await Effect.runPromise(ServiceMap.builds)).toEqual([]);
  });

  it('feeds the dashboard snapshot, without the debug tools own layers', async () => {
    const snapshot = await Effect.gen(function* () {
      yield* placeOrder;
      return yield* (yield* LiveTelemetry).snapshot;
    }).pipe(
      Effect.provide([AppLayer, Dashboard.layer]),
      ServiceMap.observe,
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ EFFECT_DEBUG_PORT: '0' }))),
      Effect.runPromise,
    );
    const keys = new Set(snapshot.layers.flatMap((build) => build.provides));
    expect([...keys].toSorted()).toEqual([
      'fixture/BillingRepository',
      'fixture/BillingService',
      'fixture/OrdersService',
    ]);
  });
});
