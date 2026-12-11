/** The dashboard's one-off effects: loading the static graph, saving preferences, moving focus. */
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import * as KeyValueStore from 'effect/persistence/KeyValueStore';
import * as Command from 'effect/ui/Command';
import { TelemetryApi } from './api.ts';
import { Msg } from './model.ts';

export class LoadServiceGraph extends Command.Service<LoadServiceGraph>()(
  '@slayers/effect-debug/dashboard/LoadServiceGraph',
  { success: Msg },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* TelemetryApi;
      return () =>
        api.serviceGraph.pipe(
          Effect.match({
            onSuccess: (serviceGraph) => Msg.LoadedServiceGraph({ serviceGraph }),
            onFailure: ({ reason }) => Msg.FailedServiceGraph({ reason }),
          }),
        );
    }),
  );
}

/** Writes a preference to `localStorage`, or removes it when `value` is null. Sends nothing back. */
export class SavePreference extends Command.Service<SavePreference>()(
  '@slayers/effect-debug/dashboard/SavePreference',
  { args: { key: Schema.String, value: Schema.NullOr(Schema.String) } },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore;
      return ({ key, value }) =>
        (value === null ? store.remove(key) : store.set(key, value)).pipe(Effect.ignore);
    }),
  );
}

/** Focuses the element `selector` finds and scrolls it into view; `fallback` when there is none. */
export const FocusElement = Command.make(
  'FocusElement',
  { args: { selector: Schema.String } },
  ({ selector }) =>
    Effect.sync(() => {
      const element = document.querySelector<HTMLElement>(selector);
      element?.focus();
      element?.scrollIntoView({ block: 'nearest' });
    }),
);
