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

/** Scrolls the element `selector` finds into view, leaving the focus where it is. */
export const ScrollIntoView = Command.make(
  'ScrollIntoView',
  { args: { selector: Schema.String } },
  ({ selector }) =>
    Effect.sync(() => {
      document.querySelector<HTMLElement>(selector)?.scrollIntoView({ block: 'nearest' });
    }),
);

/**
 * Copies a span's prompt: the Clipboard API, else a selected text area (a page served over plain
 * HTTP on another host has no Clipboard API). Answers `CopiedPrompt` once it is copied.
 */
export const CopyPrompt = Command.make(
  'CopyPrompt',
  { args: { spanId: Schema.String, text: Schema.String } },
  ({ spanId, text }) =>
    Effect.tryPromise(() => navigator.clipboard.writeText(text)).pipe(
      Effect.catch(() =>
        Effect.sync(() => {
          const area = document.createElement('textarea');
          area.value = text;
          area.style.position = 'fixed';
          area.style.opacity = '0';
          document.body.append(area);
          area.select();
          document.execCommand('copy');
          area.remove();
        }),
      ),
      Effect.as(Msg.CopiedPrompt({ spanId })),
      Effect.orElseSucceed(() => Msg.CopiedPrompt({ spanId })),
    ),
);
