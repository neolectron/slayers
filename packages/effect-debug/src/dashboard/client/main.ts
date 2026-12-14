/**
 * The dashboard's entry module. The page's `<base>` is the dashboard's URL, so the API is
 * `api/…` relative to it, wherever the server mounted the dashboard.
 */
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as KeyValueStore from 'effect/persistence/KeyValueStore';
import * as BrowserHost from 'effect/ui/html/BrowserHost';
import { TelemetryApi } from './api.ts';
import { LoadServiceGraph, SavePreference } from './commands.ts';
import { Dashboard, type DashboardProps } from './Dashboard.ts';
import { hydrateGrouping, hydrateHiddenNodes, hydrateLaneOrder, storageKeys } from './telemetry.ts';

const props = Effect.gen(function* () {
  const store = yield* KeyValueStore.KeyValueStore;
  const read = (key: string) =>
    store.get(key).pipe(
      Effect.map((value) => value ?? null),
      Effect.orElseSucceed(() => null),
    );
  const laneOrder = hydrateLaneOrder(yield* read(storageKeys.laneOrder));
  return {
    hiddenNodeIds: hydrateHiddenNodes(yield* read(storageKeys.hidden)),
    laneOrder: laneOrder.laneOrder,
    hasCustomLaneOrder: laneOrder.isCustom,
    grouping: hydrateGrouping(yield* read(storageKeys.grouping)),
    revealAll: (yield* read(storageKeys.revealAll)) === 'true',
    reduceMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
  } satisfies DashboardProps;
});

const root = document.getElementById('root');

if (root !== null) {
  BrowserHost.mount(Dashboard, props, root).pipe(
    Layer.provide([LoadServiceGraph.layer, SavePreference.layer]),
    Layer.provideMerge(TelemetryApi.layer(document.baseURI)),
    Layer.provideMerge(KeyValueStore.layerStorage(() => localStorage)),
    Layer.launch,
    Effect.tapCause(Effect.logError),
    Effect.runFork,
  );
}
