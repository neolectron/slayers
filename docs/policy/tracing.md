[Documentation](README.md) › Tracing

# Tracing

Every decision is a span, so "why was this request refused?" is answered in your traces, with no
extra code.

| Span            | Attributes                                                   |
| --------------- | ------------------------------------------------------------ |
| `Policy.<name>` | `policy.name`, `policy.decision`: `allow`, `deny` or `error` |
| `Policy.any`    | `policy.decision` of the pair                                |
| `Policy.not`    | `policy.decision` of the negation                            |

```
Orders.get                                   12ms
└─ Policy.any                    allow        3ms
   ├─ Policy.order:read          deny         1ms   ← expected: doesn't mark the trace as failed
   └─ Policy.order:read-own      allow        2ms
```

- A denial inside an alternative of `any`, or inside `not`, is an expected outcome: its span ends
  successfully, so traces only show real failures.
- `error` means the policy couldn't decide (its effect failed: the database was down), not that it
  denied.

## See them

Any Effect tracer works. With [`@slayers/effect-debug`](../../packages/effect-debug), the dashboard
shows them live; with OpenTelemetry, any backend:

```ts
const Observability = Otlp.layerJson({ baseUrl: 'http://localhost:4318' }); // …
NodeRuntime.runMain(Layer.launch(ApiLive).pipe(Effect.provide(Observability)));
```

Keep the traces with a denial or an error with [`@slayers/tail-sampling`](../../packages/tail-sampling).

## Cost

A span is about half of what a policy costs: see [Benchmarks](../benchmarks/policy.md).

---

Next: [API reference](api.md) · See also: [Writing policies](policies.md), [Testing](testing.md)
