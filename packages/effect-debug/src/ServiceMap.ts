/**
 * The services of the running app, as its layers build them. `observe` wraps the whole program and
 * records every memoized layer build under it: the service keys it provides, the ones it reads
 * while building, how long it took and how it ended. The dashboard shows these services before any
 * span arrives.
 *
 * It works on Effect internals, not on its documented API: every `Layer.build` forks the
 * `CurrentMemoMap` it finds and asks that parent for each layer first, and a service is read
 * through the context's map. A release of Effect that changes either breaks it, and its tests.
 */
import { Context, Effect, Exit, Layer } from 'effect';

export interface LayerBuild {
  readonly id: number;
  /** The build this one is part of, or `null` for a layer built by `Layer.build` itself. */
  readonly parent: number | null;
  /** Service keys it provides. */
  readonly provides: ReadonlyArray<string>;
  /** Service keys it read while building: its dependencies, as they ran. */
  readonly requires: ReadonlyArray<string>;
  /**
   * Service keys its build could read. A layer built without the memo map (`Layer.succeed`)
   * records no build of its own: its services show here, in the builds that get them.
   */
  readonly context: ReadonlyArray<string>;
  readonly startedAt: number;
  readonly durationMs: number | null;
  readonly status: 'running' | 'success' | 'failure';
}

/** The builds `observe` recorded, of the app's own services, read by the dashboard. */
export class LayerBuilds extends Context.Service<
  LayerBuilds,
  { readonly builds: Effect.Effect<ReadonlyArray<LayerBuild>> }
>()('@slayers/effect-debug/LayerBuilds') {}

/**
 * Keys every build reads or provides as part of running, not as a dependency: the tracer, the
 * logger, the memo map and the runtime references.
 */
const isRuntimeKey = (key: string) =>
  key.startsWith('effect/References/') ||
  key.startsWith('effect/Layer/') ||
  key.startsWith('effect/Logger/') ||
  key.startsWith('effect/Scheduler') ||
  key.startsWith('effect/Metric/') ||
  key === 'effect/Tracer' ||
  key === 'effect/Supervisor' ||
  key === 'effect/Scope' ||
  key === LayerBuilds.key;

const MemoMapTypeId = '~effect/Layer/MemoMap';

const isDebugToolKey = (key: string) => key.startsWith('@slayers/effect-debug/');

/** Effect's own services (`effect/FileSystem`, `effect/http/HttpServer`…): the platform, not the app. */
const isEffectKey = (key: string) => key.startsWith('effect/') || key.startsWith('~effect/');

const isAppKey = (key: string) => !isDebugToolKey(key) && !isEffectKey(key);

/**
 * The app's builds and services: without the debug tools' own layers (a build providing only
 * their services, and every build under it) and without Effect's own services.
 */
const appBuilds = (builds: ReadonlyArray<LayerBuild>) => {
  const internal = new Set<number>();
  for (const build of builds) {
    if (
      (build.parent !== null && internal.has(build.parent)) ||
      (build.provides.length > 0 && build.provides.every(isDebugToolKey))
    ) {
      internal.add(build.id);
    }
  }
  return builds
    .filter((build) => !internal.has(build.id))
    .map(
      (build): LayerBuild => ({
        id: build.id,
        parent: build.parent,
        provides: build.provides.filter(isAppKey),
        requires: build.requires.filter(isAppKey),
        context: build.context.filter(isAppKey),
        startedAt: build.startedAt,
        durationMs: build.durationMs,
        status: build.status,
      }),
    );
};

/** A context map that remembers which of its keys were read. */
class ReadTrackingMap<V> extends Map<string, V> {
  readonly reads: Set<string>;
  constructor(source: Iterable<readonly [string, V]>, reads: Set<string>) {
    super(source);
    this.reads = reads;
  }
  override get(key: string) {
    if (super.has(key)) this.reads.add(key);
    return super.get(key);
  }
}

const makeRecorder = () => {
  const builds: Array<LayerBuild> = [];
  /** A memo map that builds through `inner` and records each build. */
  const recording = (inner: Layer.MemoMap, parent: number | null): Layer.MemoMap => {
    const self: Layer.MemoMap = {
      [MemoMapTypeId]: MemoMapTypeId,
      // A fork asks its parent first: build the layer here, recorded, rather than in the fork.
      get: (layer, scope) => Layer.buildWithMemoMap(layer, self, scope),
      getOrElseMemoize: (layer, scope, build) =>
        inner.getOrElseMemoize(layer, scope, (memoMap, buildScope) =>
          Effect.gen(function* () {
            const id = builds.length + 1;
            const startedAt = Date.now();
            const index = builds.push({
              id,
              parent,
              provides: [],
              requires: [],
              context: [],
              startedAt,
              durationMs: null,
              status: 'running',
            });
            const reads = new Set<string>();
            const context = yield* Effect.context<never>();
            const available = [...context.mapUnsafe.keys()].filter((key) => !isRuntimeKey(key));
            const exit = yield* build(recording(memoMap, id), buildScope).pipe(
              // Replaced, not merged: a merge would copy the map, and the reads would go unseen.
              Effect.updateContext(() =>
                Context.makeUnsafe(new ReadTrackingMap(context.mapUnsafe, reads)),
              ),
              Effect.exit,
            );
            builds[index - 1] = {
              id,
              parent,
              provides: Exit.isSuccess(exit)
                ? [...exit.value.mapUnsafe.keys()].filter((key) => !isRuntimeKey(key))
                : [],
              requires: [...reads].filter((key) => !isRuntimeKey(key)),
              context: available,
              startedAt,
              durationMs: Date.now() - startedAt,
              status: Exit.isSuccess(exit) ? 'success' : 'failure',
            };
            return yield* exit;
          }),
        ),
    } as Layer.MemoMap;
    return self;
  };
  return { builds, memoMap: recording(Layer.makeMemoMapUnsafe(), null) };
};

/**
 * Records the layers built under `self`, for the dashboard. Apply it last, around everything that
 * provides layers, so it sees them all:
 *
 * ```ts
 * Layer.launch(HttpLive).pipe(Effect.provide([Database.layer, Dashboard.layer]), ServiceMap.observe)
 * ```
 *
 * It is no layer: whatever a layer provides, `Layer.build` replaces its memo map.
 */
export const observe = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const recorder = makeRecorder();
    return self.pipe(
      Effect.provideService(Layer.CurrentMemoMap, recorder.memoMap),
      Effect.provideService(LayerBuilds, {
        builds: Effect.sync(() => appBuilds(recorder.builds)),
      }),
    );
  });

/** The recorded builds, or none outside `observe`. */
export const builds: Effect.Effect<ReadonlyArray<LayerBuild>> = Effect.serviceOption(
  LayerBuilds,
).pipe(
  Effect.flatMap((service) =>
    service._tag === 'Some' ? service.value.builds : Effect.succeed([]),
  ),
);
