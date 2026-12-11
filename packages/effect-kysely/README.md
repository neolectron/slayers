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

A transaction is an effect you wrap. It **begins** when the wrapped effect starts and **commits**
when it succeeds; it **rolls back** if it fails, dies or is interrupted. Three ways to write it.

The classic callback, as in Kysely:

```ts
yield* db.transaction((trx) =>
  Effect.gen(function* () {
    // BEGIN
    yield* trx.insertInto('orders').values(order).$call(trx.execute);
    yield* trx.updateTable('stock').set(…).where(…).$call(trx.execute);
    // COMMIT, or ROLLBACK if anything above failed
  }),
);
```

Or without `trx`. Inside a transaction, every query run through `db`, at any depth of the call
stack, runs on the transaction's connection, so functions deep down don't need a `trx` argument:

```ts
// Repository functions: they know the database, not whether a transaction is open.
const insertOrder = (order: NewOrder) =>
  Database.use((db) => db.insertInto('orders').values(order).$call(db.execute));
const reserveStock = (order: NewOrder) =>
  Database.use((db) => db.updateTable('stock').set(…).where(…).$call(db.execute));

yield* Effect.gen(function* () {
  // BEGIN
  yield* insertOrder(order); // joins the transaction
  yield* reserveStock(order); // so does this one
  // COMMIT, or ROLLBACK
}).pipe(db.transaction);
```

When the whole use case is the transaction, put it on the `Effect.fn` itself. The function body is
the transaction: BEGIN on its first line, COMMIT after its last:

```ts
const placeOrder = Effect.fn('Orders.place')(function* (order: NewOrder) {
  yield* insertOrder(order);
  yield* reserveStock(order);
}, EffectKysely.transactional(Database));
```

| API                                    | What it does                                                                                     |
| -------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `db.transaction((trx) => effect)`      | The classic form. `trx` is `db` itself: both run on the transaction's connection.                |
| `db.transaction(effect)`               | The same without a callback. Pipeable: `effect.pipe(db.transaction)`.                            |
| `EffectKysely.transactional(Database)` | As the last argument of an `Effect.fn`: the function body is the transaction.                    |
| `db.transactionWith(options)`          | Either form with `isolationLevel`, `accessMode`, or `retry` (retryable `SqlError`s only).        |
| `db.savepoint(label)`                  | Either form: a failure inside only undoes its own writes. A `transaction` inside one is one too. |
| `db.afterCommit(effect)`               | Runs once the outer transaction commits, never if its scope rolled back; at once outside one.    |
| `requireTransaction(effect)`           | Adds `Transaction` to `effect`'s requirements: see below.                                        |
| `db.inTransaction`                     | `Effect<boolean>`.                                                                               |

There is no separate `begin()` and `commit()`: the wrapped effect is the transaction, so it can't
be left open by an early return, a thrown error or an interruption.

### Functions that only work inside a transaction

Some queries protect nothing on their own: `forUpdate()`, `pg_advisory_xact_lock`, a read
followed by a write that depends on it, `SET LOCAL`. Outside a transaction each statement commits
alone, so PostgreSQL releases the lock as soon as it returns. They run without error, and the race
they guard against comes back.

Mark them with `requireTransaction`. They then need a `Transaction` in their requirements, every
caller inherits that, and only `db.transaction` (or `transactionWith`, `transactional`) provides it:

```ts
const lockSlot = (id: SlotId) =>
  Database.use((db) =>
    db
      .selectFrom('slots')
      .selectAll()
      .where('id', '=', id)
      .forUpdate()
      .$call(db.executeTakeFirstOrDie),
  ).pipe(EffectKysely.requireTransaction); // Effect<Slot, SqlError, Database | Transaction>

const bookSlot = (id: SlotId) =>
  Effect.gen(function* () {
    const slot = yield* lockSlot(id);
    if (slot.taken) return yield* new SlotTaken({ id });
    yield* markTaken(id);
  }); // also requires Transaction

Effect.gen(function* () {
  const db = yield* Database;
  yield* bookSlot(id); // type error: Transaction is missing
  yield* bookSlot(id).pipe(db.transaction); // ok
});
```

`db.savepoint` requires one too, since it only makes sense inside a transaction. Leave
`requireTransaction` off queries that are atomic by themselves (a single `INSERT`, an
`UPDATE … SET n = n - 1 WHERE n > 0`): it would only add noise.

How it works: the current transaction is fiber state. Each query gets an abort signal from its
fiber; the adapter registers that signal with the current transaction, and the database's
executor gives such a query the transaction's connection instead of a pooled one.

## Where things live

What needs a specific database is a method of `db`: queries, `execute*`, `stream`,
`transaction`, `transactionWith`, `savepoint`, `afterCommit`, `inTransaction`. What doesn't is in
the `EffectKysely` module: `fromKysely` and `scoped` (they create a `db`), `Transaction` and
`requireTransaction` (a marker in the requirements, which touches no database), and the types.

`EffectKysely.transactional(Database)` is the one shortcut across: the last argument of an
`Effect.fn` has no `db` in hand yet, so it takes your service and is
`(effect) => Database.use((db) => db.transaction(effect))`. Because `Transaction` belongs to no
database, it proves that a transaction is open, not on which database.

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
