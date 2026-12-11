# @slayers/effect-kysely

Keep Kysely's query builder; run its queries as Effects.

```ts
import * as EffectKysely from '@slayers/effect-kysely';

class Database extends Context.Service<Database, EffectKysely.EffectKysely<DB>>()('app/Database') {
  static readonly layer = Layer.effect(
    this,
    EffectKysely.scoped(
      Effect.sync(() => new Kysely<DB>({ dialect: new PostgresDialect({ pool }) })),
    ),
  );
}

const findOrder = (id: number) =>
  Database.use(
    (db) =>
      db
        .selectFrom('orders')
        .selectAll()
        .where('id', '=', id)
        .$call(db.executeTakeFirstOrUndefined), // Effect<Order | undefined, SqlError>
  );
```

`$call(f)` is Kysely's own method: it calls `f` with the builder. Ending a chain with
`.$call(db.execute)` is the same as `db.execute(query)`; it just reads in the order the query runs.

## Transactions

```ts
// A repository function: it knows the database, not whether a transaction is open.
const insertOrder = (order: NewOrder) =>
  Database.use((db) => db.insertInto('orders').values(order).$call(db.execute));

const placeOrder = Effect.fn('Orders.place')(function* (order: NewOrder) {
  const db = yield* Database;
  yield* insertOrder(order); // joins the transaction
  yield* reserveStock(order); // and so does every query this one runs
  yield* db.afterCommit(sendConfirmation(order)); // only once the transaction commits
}, EffectKysely.transactional(Database));
```

Inside a transaction, every query run through `db` (or a `db.withSchema(…)` derived from it), at
any depth of the call stack, runs on that transaction's connection. Nothing to pass down.

| API                                    | What it does                                                                                      |
| -------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `db.transaction(effect)`               | Runs `effect` in a transaction. Pipeable: `effect.pipe(db.transaction)`.                          |
| `EffectKysely.transactional(Database)` | The same, as the last argument of an `Effect.fn`: the whole use case is one transaction.          |
| `db.transactionWith(options)`          | With `isolationLevel`, `accessMode`, or `retry` (re-runs on retryable `SqlError`s only).          |
| `db.savepoint(label)`                  | Pipeable: a failure inside only undoes its own writes. A `transaction` inside one is a savepoint. |
| `db.afterCommit(effect)`               | Runs once the outer transaction commits, never if its scope rolled back; at once outside one.     |
| `db.inTransaction`                     | `Effect<boolean>`.                                                                                |

A transaction commits when its effect succeeds and rolls back when it fails, dies or is
interrupted. It is delimited by the effect you wrap: Effect's context is lexical, so there is no
"begin here, commit somewhere else" pair of calls; wrap the code that must be atomic.

How it works: the current transaction is fiber state. Each query gets an abort signal from its
fiber; the adapter registers that signal with the current transaction, and the database's
executor gives such a query the transaction's connection instead of a pooled one.

## Also

- **Terminal operators**: `execute`, `executeTakeFirstOrUndefined`, `executeTakeFirstOrError`
  (fails with `SqlNoFirstResult`), `executeTakeFirstOrDie`, and `stream` (an Effect `Stream`).
  Raw `sql` works too: ``db.execute(sql`…`)``.
- **Typed failures**: PostgreSQL errors become Effect's `SqlError` with a reason you can match:
  `UniqueViolation` (with the constraint), `ConstraintError`, `DeadlockError`,
  `SerializationError`, `LockTimeoutError`, `StatementTimeoutError`, `ConnectionError`…
- **Interruption cancels the query**: an interrupted fiber sends PostgreSQL a cancel instead of
  leaving the statement running on a pooled connection.
- **Spans**: `kysely.execute` (with `db.query.text`), `kysely.stream`, `kysely.transaction`,
  `kysely.savepoint:<label>`.

`kysely` and `effect` are peer dependencies. Tests run against PGlite (in-memory PostgreSQL), with
a driver wrapper that records which connection runs each statement.
