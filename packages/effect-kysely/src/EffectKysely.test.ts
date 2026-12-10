import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it as baseIt } from '@effect/vitest';
import { Context, Deferred, Effect, Fiber, Layer, Ref, Stream } from 'effect';
import { SerializationError, SqlError } from 'effect/sql/SqlError';
import { Kysely, PGliteDialect, sql } from 'kysely';

import * as EffectKysely from './EffectKysely.ts';

interface DB {
  readonly settings: { readonly key: string; readonly value: string };
}

class DatabaseService extends Context.Service<DatabaseService, EffectKysely.EffectKysely<DB>>()(
  '@slayers/effect-kysely/test/DatabaseService',
) {}

const TestDatabaseLayer = Layer.effect(
  DatabaseService,
  EffectKysely.scoped(
    Effect.promise(async () => {
      const pglite = await PGlite.create();
      await pglite.exec('CREATE TABLE settings (key text PRIMARY KEY, value text NOT NULL)');
      return new Kysely<DB>({ dialect: new PGliteDialect({ pglite }) });
    }),
  ),
);

const TransactionDependency = Context.Service<{ readonly value: string }>(
  '@slayers/effect-kysely/test/TransactionDependency',
);

baseIt.layer(TestDatabaseLayer)((base) => {
  const resetSettings = DatabaseService.use((db) => db.execute(sql`DELETE FROM settings`));
  const it = {
    effect: <A, E>(name: string, test: () => Effect.Effect<A, E, DatabaseService>) =>
      base.effect(name, () => Effect.andThen(resetSettings, test())),
  };

  describe('EffectKysely', () => {
    it.effect('composes execution at the end of a Kysely query', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;

        yield* db
          .insertInto('settings')
          .values({ key: 'composition', value: 'works' })
          .returningAll()
          .$call(db.executeTakeFirstOrError);

        const rows = yield* db.selectFrom('settings').select(['key', 'value']).$call(db.execute);

        expect(rows).toEqual([{ key: 'composition', value: 'works' }]);
      }),
    );

    it.effect('keeps Effect services available inside a transaction', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;

        const value = yield* db
          .transaction(() => TransactionDependency)
          .pipe(Effect.provideService(TransactionDependency, { value: 'available' }));

        expect(value).toEqual({ value: 'available' });
      }),
    );

    it.effect('rolls a transaction back when its Effect fails', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;

        const failure = yield* db
          .transaction((transaction) =>
            Effect.gen(function* () {
              yield* transaction
                .insertInto('settings')
                .values({ key: 'rolled-back', value: 'never committed' })
                .$call(transaction.execute);
              return yield* Effect.fail('rollback');
            }),
          )
          .pipe(Effect.flip);

        const row = yield* db
          .selectFrom('settings')
          .selectAll()
          .where('key', '=', 'rolled-back')
          .$call(db.executeTakeFirstOrUndefined);

        expect(failure).toBe('rollback');
        expect(row).toBeUndefined();
      }),
    );

    it.effect('rolls a transaction back when a query fails', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;

        const exit = yield* db
          .transaction((transaction) =>
            Effect.gen(function* () {
              yield* transaction
                .insertInto('settings')
                .values({ key: 'query-failure', value: 'first write' })
                .$call(transaction.execute);
              yield* transaction
                .insertInto('settings')
                .values({ key: 'query-failure', value: 'duplicate key' })
                .$call(transaction.execute);
            }),
          )
          .pipe(Effect.exit);

        const row = yield* db
          .selectFrom('settings')
          .selectAll()
          .where('key', '=', 'query-failure')
          .$call(db.executeTakeFirstOrUndefined);

        expect(exit._tag).toBe('Failure');
        expect(row).toBeUndefined();
      }),
    );

    it.effect('rolls a transaction back when its fiber is interrupted', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;
        const inserted = yield* Deferred.make<void>();

        const fiber = yield* Effect.forkChild(
          db.transaction((transaction) =>
            transaction
              .insertInto('settings')
              .values({ key: 'interrupted', value: 'never committed' })
              .$call(transaction.execute)
              .pipe(
                Effect.andThen(Deferred.succeed(inserted, undefined)),
                Effect.andThen(Effect.never),
              ),
          ),
        );

        yield* Deferred.await(inserted);
        yield* Fiber.interrupt(fiber);

        const row = yield* db
          .selectFrom('settings')
          .selectAll()
          .where('key', '=', 'interrupted')
          .$call(db.executeTakeFirstOrUndefined);
        expect(row).toBeUndefined();
      }),
    );

    it.effect('preserves Effect execution after configuring a transaction', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;

        const row = yield* db.transaction({ isolationLevel: 'serializable' }, (transaction) =>
          transaction
            .insertInto('settings')
            .values({ key: 'configured', value: 'committed' })
            .returning(['key', 'value'])
            .$call(transaction.executeTakeFirstOrError),
        );

        const persistedRow = yield* db
          .selectFrom('settings')
          .select(['key', 'value'])
          .where('key', '=', 'configured')
          .$call(db.executeTakeFirstOrError);

        expect(row).toEqual({ key: 'configured', value: 'committed' });
        expect(persistedRow).toEqual(row);
      }),
    );

    it.effect('rolls back a failed savepoint and keeps the outer transaction usable', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;

        yield* db.transaction((transaction) =>
          Effect.gen(function* () {
            yield* transaction
              .insertInto('settings')
              .values({ key: 'outer-before', value: 'committed' })
              .$call(transaction.execute);

            yield* transaction
              .savepoint('optional-write', (savepoint) =>
                Effect.gen(function* () {
                  yield* savepoint
                    .insertInto('settings')
                    .values({ key: 'savepoint-only', value: 'rolled back' })
                    .$call(savepoint.execute);
                  return yield* Effect.fail('discard-savepoint');
                }),
              )
              .pipe(Effect.ignore);

            yield* transaction
              .insertInto('settings')
              .values({ key: 'outer-after', value: 'committed' })
              .$call(transaction.execute);
          }),
        );

        const rows = yield* db
          .selectFrom('settings')
          .select('key')
          .orderBy('key')
          .$call(db.execute);

        expect(rows.map(({ key }) => key)).toEqual(['outer-after', 'outer-before']);
      }),
    );

    it.effect('recovers the PostgreSQL transaction after a query fails in a savepoint', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;

        yield* db.transaction((transaction) =>
          Effect.gen(function* () {
            yield* transaction
              .insertInto('settings')
              .values({ key: 'duplicate', value: 'original' })
              .$call(transaction.execute);

            const error = yield* transaction
              .savepoint('duplicate-write', (savepoint) =>
                savepoint
                  .insertInto('settings')
                  .values({ key: 'duplicate', value: 'rejected' })
                  .$call(savepoint.execute),
              )
              .pipe(Effect.flip);

            expect(error).toBeInstanceOf(SqlError);
            if (error instanceof SqlError) expect(error.reason._tag).toBe('UniqueViolation');

            yield* transaction
              .insertInto('settings')
              .values({ key: 'after-query-error', value: 'still committed' })
              .$call(transaction.execute);
          }),
        );

        const count = yield* db
          .selectFrom('settings')
          .select((eb) => eb.cast<number>(eb.fn.countAll(), 'integer').as('count'))
          .$call(db.executeTakeFirstOrError);
        expect(count.count).toBe(2);
      }),
    );

    it.effect('turns nested transactions into savepoints', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;

        yield* db.transaction((outer) =>
          Effect.gen(function* () {
            yield* outer
              .insertInto('settings')
              .values({ key: 'nested-outer', value: 'committed' })
              .$call(outer.execute);

            yield* db
              .transaction((inner) =>
                inner
                  .insertInto('settings')
                  .values({ key: 'nested-inner', value: 'rolled back' })
                  .$call(inner.execute)
                  .pipe(Effect.andThen(Effect.fail('rollback-inner'))),
              )
              .pipe(Effect.ignore);
          }),
        );

        const rows = yield* db.selectFrom('settings').select('key').$call(db.execute);
        expect(rows).toEqual([{ key: 'nested-outer' }]);
      }),
    );

    it.effect('runs hooks after commit and discards hooks registered by rolled-back scopes', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;
        const hooks = yield* Ref.make<string[]>([]);

        yield* db.transaction((transaction) =>
          Effect.gen(function* () {
            yield* transaction.afterCommit(Ref.update(hooks, (values) => [...values, 'outer']));
            const hooksBeforeCommit = yield* Ref.get(hooks);
            expect(hooksBeforeCommit).toEqual([]);

            yield* transaction
              .savepoint('discard-hook', (savepoint) =>
                savepoint
                  .afterCommit(Ref.update(hooks, (values) => [...values, 'discarded']))
                  .pipe(Effect.andThen(Effect.fail('rollback-savepoint'))),
              )
              .pipe(Effect.ignore);

            yield* db.transaction((nested) =>
              nested.afterCommit(Ref.update(hooks, (values) => [...values, 'nested'])),
            );
          }),
        );

        const committedHooks = yield* Ref.get(hooks);
        expect(committedHooks).toEqual(['outer', 'nested']);

        yield* db
          .transaction((transaction) =>
            transaction
              .afterCommit(Ref.update(hooks, (values) => [...values, 'failed-transaction']))
              .pipe(Effect.andThen(Effect.fail('rollback-outer'))),
          )
          .pipe(Effect.ignore);

        const hooksAfterRollback = yield* Ref.get(hooks);
        expect(hooksAfterRollback).toEqual(['outer', 'nested']);
      }),
    );

    it.effect('retries the whole transaction only for retryable SQL failures', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;
        const attempts = yield* Ref.make(0);

        const row = yield* db.transaction({ retry: { maxRetries: 2 } }, (transaction) =>
          Effect.gen(function* () {
            const attempt = yield* Ref.updateAndGet(attempts, (value) => value + 1);
            if (attempt === 1) {
              return yield* new SqlError({
                reason: new SerializationError({
                  cause: 'test',
                  operation: 'testTransactionRetry',
                }),
              });
            }
            return yield* transaction
              .insertInto('settings')
              .values({ key: 'retried', value: `attempt-${attempt}` })
              .returning(['key', 'value'])
              .$call(transaction.executeTakeFirstOrError);
          }),
        );

        const attemptsAfterRetry = yield* Ref.get(attempts);
        expect(attemptsAfterRetry).toBe(2);
        expect(row).toEqual({ key: 'retried', value: 'attempt-2' });

        yield* db
          .transaction({ retry: { maxRetries: 2 } }, () =>
            Ref.updateAndGet(attempts, (value) => value + 1).pipe(
              Effect.andThen(Effect.fail('domain-failure')),
            ),
          )
          .pipe(Effect.ignore);
        const attemptsAfterFailure = yield* Ref.get(attempts);
        expect(attemptsAfterFailure).toBe(3);
      }),
    );

    it.effect('streams typed query rows through Effect Stream', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;
        const query = db.selectFrom('settings').select(['key', 'value']).orderBy('key');
        let released = false;
        const streamable = {
          compile: () => query.compile(),
          stream: async function* () {
            try {
              yield { key: 'stream-1', value: 'one' };
              yield { key: 'stream-2', value: 'two' };
              yield { key: 'stream-3', value: 'three' };
            } finally {
              released = true;
            }
          },
        };

        const rows = yield* db.stream(streamable).pipe(Stream.take(2), Stream.runCollect);

        expect(rows).toEqual([
          { key: 'stream-1', value: 'one' },
          { key: 'stream-2', value: 'two' },
        ]);
        expect(released).toBe(true);
      }),
    );
  });
});
