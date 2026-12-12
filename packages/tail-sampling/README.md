# @slayers/tail-sampling

Keep the traces that matter, whole, in every exporter. One layer over the tracer and loggers you
already have (Effect's `Otlp`, `Logger.consoleJson`…):

```ts
import * as TailSampling from '@slayers/tail-sampling';
import { Otlp } from 'effect/observability';

const Observability = TailSampling.layer.pipe(
  Layer.provideMerge(Otlp.layerJson({ baseUrl: 'https://collector.example.com' })),
);
```

```sh
EFFECT_SAMPLE_RATE=0.05 node src/main.ts
```

## What is kept

A trace is kept as soon as one of these is known, and its spans and logs are handed to the
exporter at that moment: what was held at once, the rest as it happens.

| When                                                             | `tail_sampling.reason` |
| ---------------------------------------------------------------- | ---------------------- |
| It starts, chosen by chance (`EFFECT_SAMPLE_RATE`)               | `chance`               |
| An effect piped through `TailSampling.keep` runs                 | `marked`               |
| A span dies                                                      | `defect`               |
| A span fails with an error (unless `EFFECT_SAMPLE_ERRORS=false`) | `error`                |
| A span answers a 5xx (`http.response.status_code`)               | `server-error`         |
| An `Error` or `Fatal` log is written in it                       | `error-log`            |
| It runs for `EFFECT_SAMPLE_SLOW`                                 | `slow`                 |
| It holds more than `EFFECT_SAMPLE_MAX_HELD` spans and logs       | `overflow`             |
| The layer closes while it runs                                   | `shutdown`             |

Otherwise it is dropped when its root span ends (`healthy`). The root span carries
`tail_sampling.decision` (`keep` or `drop`) and `tail_sampling.reason`. An interruption alone keeps
nothing.

The chance is drawn from the trace id, like OpenTelemetry's trace id ratio sampler and Effect's
`OtlpTracer` sampler: services that sample at the same rate keep the same traces.

## Marks, where the code is

```ts
HttpRouter.add('POST', '/payments', pay.pipe(TailSampling.keep)); // always kept
HttpRouter.add('GET', '/health', healthCheck.pipe(TailSampling.drop)); // never by chance
```

`drop` only removes the chance: a failing or slow health check is still kept. Mark early in the
trace: in a trace chosen by chance, spans that ended before `drop` ran are exported already.

## Memory and delay

Only the traces not chosen by chance are held, and for at most `EFFECT_SAMPLE_SLOW` (then they are
kept, and stream): nothing waits longer, and a stream or a worker loop is not held for its whole
life. Each held trace holds at most `EFFECT_SAMPLE_MAX_HELD` span ends and logs, and at most
`EFFECT_SAMPLE_MAX_TRACES` traces are followed at once (past it, the oldest is kept). A held log
replays later with the annotations, log spans and span it was written with.

| Config                     | Default    | Effect                                             |
| -------------------------- | ---------- | -------------------------------------------------- |
| `EFFECT_SAMPLE_RATE`       | `1`        | Share of traces kept by chance, from `0` to `1`.   |
| `EFFECT_SAMPLE_SLOW`       | `1 second` | A trace running this long is kept.                 |
| `EFFECT_SAMPLE_ERRORS`     | `true`     | `false`: only defects, 5xx and error logs count.   |
| `EFFECT_SAMPLE_MAX_HELD`   | `512`      | Spans and logs held per trace; past it, kept.      |
| `EFFECT_SAMPLE_MAX_TRACES` | `10000`    | Traces followed at once; past it, the oldest kept. |

## Where to provide it

It samples what is installed before it: provide it over your exporter. Effect's console logger and
its span-event logger are left alone. Layers provided after it see every span:
[`@slayers/effect-debug`](../effect-debug) prints them all in the terminal, and its dashboard forgets
the traces dropped here.

```ts
Effect.provide(DebugLayer.pipe(Layer.provideMerge(Observability)));
```

## Limits

- **Across services**: the chance is consistent, and a callee's failure usually reaches its caller
  as an error. But a caller that fails after a healthy callee lost the draw keeps only its own
  part: only a collector (OpenTelemetry Collector's tail sampling) sees whole traces across
  services.
- **Logs outside any span** (startup, a loop without a span) belong to no trace and always pass.
  Give each loop iteration a span (`Effect.fn`) to sample its logs.
- **Late spans**: a span that ends after its root follows the decision; past
  `EFFECT_SAMPLE_MAX_TRACES` ended traces, it is judged as a trace of its own.
