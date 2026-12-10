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

const order =
  yield *
  db.selectFrom('orders').selectAll().where('id', '=', id).$call(db.executeTakeFirstOrUndefined); // Effect<Order | undefined, SqlError>
```

- **Terminal operators** you `$call` at the end of any query: `execute`,
  `executeTakeFirstOrUndefined`, `executeTakeFirstOrError` (fails with `SqlNoFirstResult`),
  `executeTakeFirstOrDie`, and `stream` (an Effect `Stream`). Raw `sql` works too:
  ``db.execute(sql`…`)``.
- **Typed failures**: PostgreSQL errors become Effect's `SqlError` with a reason you can match:
  `UniqueViolation` (with the constraint), `ConstraintError`, `DeadlockError`,
  `SerializationError`, `LockTimeoutError`, `StatementTimeoutError`, `ConnectionError`…
- **Interruption cancels the query**: an interrupted fiber sends PostgreSQL a cancel instead of
  leaving the statement running on a pooled connection.
- **Transactions are Effects**: `db.transaction((trx) => …)` commits on success and rolls back on
  failure, defect or interruption, with your services still available inside. Options:
  `isolationLevel`, `accessMode`, and `retry` (for retryable `SqlError`s only).
- **Nesting is savepoints**: a `transaction` inside a transaction, or `trx.savepoint(label, …)`,
  rolls back only its own writes.
- **After-commit hooks**: `trx.afterCommit(effect)` runs once the outer transaction commits, and
  never if the scope that registered it rolled back.
- **Spans**: `kysely.execute` (with `db.query.text`), `kysely.stream`, `kysely.transaction`,
  `kysely.savepoint:<label>`.

`kysely` and `effect` are peer dependencies. Tests run against PGlite (in-memory PostgreSQL).
