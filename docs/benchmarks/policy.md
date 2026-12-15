# `@slayers/policy` benchmarks

What authorization costs per request, on Node, Bun and Deno, and what changed it.

## Run them

```sh
pnpm -F @slayers/policy bench            # node, bun and deno, about 2 minutes
packages/policy/bench/run.sh node bun    # some runtimes
```

Node is the repository's (pnpm `devEngines`); Bun and Deno come from nixpkgs through `nix shell`,
so nothing else needs installing. Each run writes per-runtime text and JSON, the environment and a
`summary.md` (avg / p75 / p99 per case) to `packages/policy/bench/results/` (not committed). Every
case first checks it reaches the outcome its name claims (allowed, denied as `NotFound`, 500…),
so a broken case can't report a number.

| Suite             | What it measures                                                                                                                                                                                                      |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `policy.bench.ts` | `policy`, `enforce`, `any`, `not`, `denyAs` with `Effect.runSync`, against plain Effect baselines, and with the default, a disabled and a recording tracer.                                                           |
| `roles.bench.ts`  | A use case checking 3 roles (`any(admin, owner)` + `editor`) under `enforce`, with `roles` as an array, `Effect.sync`, a promise and a 1 ms sleep standing for a query, with and without the `rolesInMemory` adapter. |
| `http.bench.ts`   | A full `HttpApi` request through `HttpRouter.toWebHandler`, with and without `HttpPolicy.Enforce`.                                                                                                                    |

## Environment

AMD Ryzen 5 3600 (6 cores, 12 threads), Node v26.15.0, Bun 1.4.4, Deno 2.9.8, effect 4.2.1,
2026-12-15.

## Results

Average time per run. `main` is `@slayers/policy` 0.1.0 (`ce1c614`), measured earlier the same
night on the same machine (its API can't run the current bench code).

### Policies

| case                                      | node `main` |        node | bun `main` |     bun | deno `main` |        deno |
| ----------------------------------------- | ----------: | ----------: | ---------: | ------: | ----------: | ----------: |
| one policy + `enforce`                    |      4.29µs |      4.48µs |     3.22µs |  3.72µs |      4.61µs |      4.81µs |
| `any`, second allows (exempt)             |     12.04µs | **10.50µs** |     9.37µs |  9.59µs |     12.42µs | **11.14µs** |
| `not`, allows (exempt)                    |      8.03µs |  **7.49µs** |     6.63µs |  7.08µs |      8.44µs |  **8.01µs** |
| 5 policies (2 `not`, 1 `any`) + `enforce` |     34.82µs | **30.59µs** |    26.92µs | 28.42µs |     35.56µs | **32.96µs** |

`main` does less: it lets a request through once any policy ran, even one that denied (the
fail-open bug in [#2](https://github.com/neolectron/slayers/issues/2)). The current code records
every decision and requires an allow. On Node and Deno, combinators got 5–13% faster; a single
enforced policy costs ~0.2µs more. On Bun everything is 2–16% (0.2–1.5µs) slower. Cases run on
their own pay `skipEnforcement` (~0.5–0.8µs), which `main` had no equivalent of.

### Roles loaded by an effect

The use case checks 3 roles. Without a `RolesCache` adapter, `roles` runs on every check, as on `main`.

| `roles`            | calls |       node |        bun |       deno |
| ------------------ | ----: | ---------: | ---------: | ---------: |
| array on the actor |     3 |     20.6µs |     21.0µs |     20.7µs |
| + `rolesInMemory`  |     1 |     20.9µs |     17.0µs |     20.1µs |
| query (1 ms sleep) |     3 |     3.27ms |     3.27ms |     6.34ms |
| + `rolesInMemory`  |     1 | **1.12ms** | **1.12ms** | **2.17ms** |

With a real query, the request waits for one round trip instead of one per role check, so the win
grows with the number of checks. For in-memory roles it changes nothing measurable. Deno rounds a
1 ms timer up to ~2 ms; that is the runtime, not the library.

### HTTP (`HttpApi`, current code)

| case                              |   node |    bun |   deno |
| --------------------------------- | -----: | -----: | -----: |
| no `Enforce`, one policy (exempt) | 31.4µs | 13.0µs | 37.1µs |
| `Enforce`, one policy             | 25.8µs | 13.1µs | 22.8µs |
| `Enforce`, `any`, second allows   | 37.1µs | 22.6µs | 32.6µs |
| `Enforce`, `Public` endpoint      | 17.8µs |  7.1µs | 12.6µs |
| `Enforce`, no policy → 500        | 26.6µs | 11.9µs | 29.7µs |

`Enforce` itself costs about 1µs: within the noise of a whole request (Node's p99 there reaches
60–110µs). Bun serves the same request 1.6–2.7× faster than Node.

## Where the time goes

- **Spans: about half of a policy.** A bare `Effect.withSpan` costs 1.2–1.7µs, and a policy is
  one span (`Policy.<name>`; `any` and `not` add theirs). The 5-policy request opens 9. Disabling
  the tracer saves 14–22%; a recording tracer adds 4–7%.
- **Denials cost more than allows**: failing, catching and carrying the denial out of a span
  where it is expected. `any` whose first branch denies costs ~1.7× one whose first branch allows.
- **Not worth changing, measured:**
  - `Schema.is(Forbidden)`: 70ns per check against 1ns for `instanceof`, ~2% of a policy.
  - The `Public` lookup in `HttpPolicy.layer` (merging the group's and the endpoint's
    annotations): 30–160ns per request, under 1% of one. Caching it per endpoint (suggested in
    [#4](https://github.com/neolectron/slayers/issues/4)) saves nothing measurable.

## What changed it

- `enforce` fails closed (#2): the ledger records each named policy's decision, and a request
  passes only when a policy allowed it outside any other policy or combinator.
- The ledger lives in `Policy.Authorization`, the service every policy requires (enforced by
  default at compile time), read once per policy; the context a nested policy runs in is built
  once and reused.
- Decisions recorded with `matchCauseEffect` instead of `onExit` (no uninterruptible region) and
  without wrapping the result in an `Exit` unless a denial is expected.
- `Access.RolesCache` is a port: no cache by default, `Access.rolesInMemory` (once per actor while
  provided) or your own adapter, provided at the scope you choose.
