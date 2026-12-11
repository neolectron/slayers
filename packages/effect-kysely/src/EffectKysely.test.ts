import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it as baseIt } from '@effect/vitest';
import { Context, Deferred, Effect, Fiber, Layer, Ref, Stream } from 'effect';
import { SerializationError, SqlError } from 'effect/sql/SqlError';
import {
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type TransactionSettings,
  Kysely,
  PGliteDialect,
  sql,
} from 'kysely';

import * as EffectKysely from './EffectKysely.ts';

interface DB {
  readonly settings: { readonly key: string; readonly value: string };
}

/** Every statement with the id of the connection it ran on; each acquisition gets a new id. */
const statements: Array<{ readonly connection: number; readonly sql: string }> = [];

/**
 * PGlite has one connection that every acquisition shares, so it cannot tell a query that joined
 * a transaction from one that did not. This dialect numbers each acquisition and records which
 * one ran each statement.
 */
class TrackingDialect extends PGliteDialect {
  override createDriver(): Driver {
    const driver = super.createDriver();
    const acquire = driver.acquireConnection.bind(driver);
    const ids = new WeakMap<DatabaseConnection, number>();
    let acquisitions = 0;
    const control =
      (
        statement: 'begin' | 'commit' | 'rollback',
        run: (connection: DatabaseConnection, settings: TransactionSettings) => Promise<void>,
      ) =>
      (connection: DatabaseConnection, settings: TransactionSettings) => {
        const options = statement === 'begin' ? ` ${JSON.stringify(settings)}` : '';
        statements.push({ connection: ids.get(connection) ?? 0, sql: statement + options });
        return run(connection, settings);
      };
    return Object.assign(driver, {
      // PGlite runs these without an SQL statement, so they are recorded here.
      beginTransaction: control('begin', driver.beginTransaction.bind(driver)),
      commitTransaction: control('commit', driver.commitTransaction.bind(driver)),
      rollbackTransaction: control('rollback', driver.rollbackTransaction.bind(driver)),
      acquireConnection: async (): Promise<DatabaseConnection> => {
        const connection = await acquire();
        const id = ++acquisitions;
        const tracked = new Proxy(connection, {
          get(target, key) {
            if (key === 'executeQuery') {
              return (query: { readonly sql: string }, ...rest: Array<unknown>) => {
                statements.push({ connection: id, sql: query.sql });
                return Reflect.apply(target.executeQuery, target, [query, ...rest]);
              };
            }
            // PGlite cannot stream: one chunk holding every row is enough to see the connection.
            if (key === 'streamQuery') {
              return async function* (query: CompiledQuery) {
                statements.push({ connection: id, sql: query.sql });
                yield await target.executeQuery(query);
              };
            }
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        ids.set(tracked, id);
        return tracked;
      },
    });
  }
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
      return new Kysely<DB>({ dialect: new TrackingDialect({ pglite }) });
    }),
  ),
);

const TransactionDependency = Context.Service<{ readonly value: string }>(
  '@slayers/effect-kysely/test/TransactionDependency',
);

/** Whether `T`, an effect, still requires a `Transaction`: checked by the compiler. */
type RequiresTransaction<T> =
  T extends Effect.Effect<infer _A, infer _E, infer R>
    ? [Extract<R, EffectKysely.Transaction>] extends [never]
      ? false
      : true
    : never;

/** A repository function: it takes no transaction, it only knows the database service. */
const insertSetting = (key: string, value: string) =>
  DatabaseService.use((db) => db.insertInto('settings').values({ key, value }).$call(db.execute));

const settingKeys = DatabaseService.use((db) =>
  db.selectFrom('settings').select('key').orderBy('key').$call(db.execute),
).pipe(Effect.map((rows) => rows.map(({ key }) => key)));

baseIt.layer(TestDatabaseLayer)((base) => {
  const resetSettings = DatabaseService.use((db) => db.execute(sql`DELETE FROM settings`));
  const it = {
    effect: <A, E>(name: string, test: () => Effect.Effect<A, E, DatabaseService>) =>
      base.effect(name, () =>
        Effect.andThen(
          resetSettings.pipe(Effect.tap(() => Effect.sync(() => statements.splice(0)))),
          test(),
        ),
      ),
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

    it.effect('runs every query of a transaction on its connection, wherever it is called', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;

        yield* Effect.gen(function* () {
          yield* insertSetting('a', 'one');
          yield* db
            .withSchema('public')
            .insertInto('settings')
            .values({ key: 'b', value: 'two' })
            .$call(db.execute);
          yield* db.execute(sql`SELECT 1`);
          const inside = yield* db.inTransaction;
          expect(inside).toBe(true);
        }).pipe(db.transaction);
        yield* insertSetting('outside', 'pooled');

        const begin = statements.findIndex((statement) => /^begin/i.test(statement.sql));
        const commit = statements.findIndex((statement) => /^commit/i.test(statement.sql));
        const transactionConnection = statements[begin]?.connection;
        expect(begin).toBeGreaterThanOrEqual(0);
        expect(
          statements.slice(begin, commit + 1).map((statement) => statement.connection),
        ).toEqual([1, 1, 1, 1, 1].map(() => transactionConnection));
        expect(statements.at(-1)?.connection).not.toBe(transactionConnection);
        expect(yield* db.inTransaction).toBe(false);
      }),
    );

    it.effect('keeps the classic callback form: transaction((trx) => …)', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;

        const rows = yield* db.transaction((trx) =>
          Effect.gen(function* () {
            yield* trx
              .insertInto('settings')
              .values({ key: 'trx', value: 'one' })
              .$call(trx.execute);
            yield* trx
              .savepoint('optional')((savepoint) =>
                savepoint
                  .insertInto('settings')
                  .values({ key: 'discarded', value: 'two' })
                  .$call(savepoint.execute)
                  .pipe(Effect.andThen(Effect.fail('undo'))),
              )
              .pipe(Effect.ignore);
            return yield* trx.selectFrom('settings').select('key').$call(trx.execute);
          }),
        );
        yield* db
          .transactionWith({ isolationLevel: 'serializable' })((trx) =>
            trx.insertInto('settings').values({ key: 'rolled', value: 'back' }).$call(trx.execute),
          )
          .pipe(Effect.andThen(Effect.fail('after')), db.transaction, Effect.ignore);

        expect(rows).toEqual([{ key: 'trx' }]);
        expect(yield* settingKeys).toEqual(['trx']);
        const begin = statements.find((statement) => statement.sql.startsWith('begin'));
        const insert = statements.find((statement) => statement.sql.startsWith('insert'));
        expect(insert?.connection).toBe(begin?.connection);
      }),
    );

    it.effect('types both forms exactly', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;
        const work = Effect.succeed(1).pipe(Effect.andThen(Effect.fail('domain' as const)));

        const piped: Effect.Effect<number, 'domain' | SqlError> = work.pipe(db.transaction);
        const called: Effect.Effect<number, 'domain' | SqlError> = db.transaction(work);
        const callback: Effect.Effect<number, 'domain' | SqlError> = db.transaction(() => work);

        for (const effect of [piped, called, callback]) {
          expect(yield* Effect.flip(effect)).toBe('domain');
        }
      }),
    );

    it.effect('makes a whole Effect.fn one transaction with transactional', () =>
      Effect.gen(function* () {
        const placeOrder = Effect.fn('Orders.place')(function* (key: string) {
          yield* insertSetting(key, 'placed');
          yield* insertSetting(`${key}-line`, 'placed');
          if (key === 'refused') return yield* Effect.fail('out of stock');
        }, EffectKysely.transactional(DatabaseService));

        yield* placeOrder('accepted');
        const refused = yield* placeOrder('refused').pipe(Effect.flip);

        expect(refused).toBe('out of stock');
        expect(yield* settingKeys).toEqual(['accepted', 'accepted-line']);
      }),
    );

    it.effect('streams rows on the transaction connection inside a transaction', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;
        yield* insertSetting('streamed', 'row');

        const rows = yield* db
          .stream(db.selectFrom('settings').select('key'))
          .pipe(Stream.runCollect, db.transaction);

        expect(rows).toEqual([{ key: 'streamed' }]);
        const begin = statements.find((statement) => /^begin/i.test(statement.sql));
        const select = statements.find((statement) => /^select/i.test(statement.sql));
        expect(select?.connection).toBe(begin?.connection);
      }),
    );

    it.effect('keeps Effect services available inside a transaction', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;

        const value = yield* db
          .transaction(Effect.map(TransactionDependency, (dependency) => dependency.value))
          .pipe(Effect.provideService(TransactionDependency, { value: 'available' }));

        expect(value).toBe('available');
      }),
    );

    it.effect('rolls a transaction back when its Effect fails', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;

        const failure = yield* Effect.gen(function* () {
          yield* insertSetting('rolled-back', 'never committed');
          return yield* Effect.fail('rollback');
        }).pipe(db.transaction, Effect.flip);

        expect(failure).toBe('rollback');
        expect(yield* settingKeys).toEqual([]);
      }),
    );

    it.effect('rolls a transaction back when a query fails', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;

        const exit = yield* Effect.gen(function* () {
          yield* insertSetting('query-failure', 'first write');
          yield* insertSetting('query-failure', 'duplicate key');
        }).pipe(db.transaction, Effect.exit);

        expect(exit._tag).toBe('Failure');
        expect(yield* settingKeys).toEqual([]);
      }),
    );

    it.effect('rolls a transaction back when its fiber is interrupted', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;
        const inserted = yield* Deferred.make<void>();

        const fiber = yield* Effect.forkChild(
          insertSetting('interrupted', 'never committed').pipe(
            Effect.andThen(Deferred.succeed(inserted, undefined)),
            Effect.andThen(Effect.never),
            db.transaction,
          ),
        );

        yield* Deferred.await(inserted);
        yield* Fiber.interrupt(fiber);

        expect(yield* settingKeys).toEqual([]);
      }),
    );

    it.effect('starts the transaction with its options', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;

        yield* insertSetting('configured', 'committed').pipe(
          db.transactionWith({ isolationLevel: 'serializable', accessMode: 'read write' }),
        );

        // PGlite ignores them, so this reads what reached the driver.
        expect(statements.map((statement) => statement.sql)).toContain(
          'begin {"isolationLevel":"serializable","accessMode":"read write"}',
        );
        expect(yield* settingKeys).toEqual(['configured']);
      }),
    );

    it.effect('rolls back a failed savepoint and keeps the outer transaction usable', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;

        yield* Effect.gen(function* () {
          yield* insertSetting('outer-before', 'committed');
          yield* Effect.gen(function* () {
            yield* insertSetting('savepoint-only', 'rolled back');
            return yield* Effect.fail('discard-savepoint');
          }).pipe(db.savepoint('optional-write'), Effect.ignore);
          yield* insertSetting('outer-after', 'committed');
        }).pipe(db.transaction);

        expect(yield* settingKeys).toEqual(['outer-after', 'outer-before']);
      }),
    );

    it.effect('recovers the PostgreSQL transaction after a query fails in a savepoint', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;

        yield* Effect.gen(function* () {
          yield* insertSetting('duplicate', 'original');
          const error = yield* insertSetting('duplicate', 'rejected').pipe(
            db.savepoint('duplicate-write'),
            Effect.flip,
          );
          expect(error).toBeInstanceOf(SqlError);
          if (error instanceof SqlError) expect(error.reason._tag).toBe('UniqueViolation');
          yield* insertSetting('after-query-error', 'still committed');
        }).pipe(db.transaction);

        expect(yield* settingKeys).toEqual(['after-query-error', 'duplicate']);
      }),
    );

    it.effect(
      'refuses a savepoint outside a transaction: at compile time, and dies at runtime',
      () =>
        Effect.gen(function* () {
          const db = yield* DatabaseService;
          const outside = Effect.void.pipe(db.savepoint('nowhere'));
          const outsideNeeds: RequiresTransaction<typeof outside> = true;
          expect(outsideNeeds).toBe(true);
          // Forced past the compiler with a fake Transaction, it still finds no transaction.
          const exit = yield* outside.pipe(
            Effect.provideService(EffectKysely.Transaction, { options: {} }),
            Effect.exit,
          );
          expect(exit._tag).toBe('Failure');
        }),
    );

    it.effect('requireTransaction: only callable inside a transaction, which provides it', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;
        yield* insertSetting('slot', 'free');

        // The kind of query that needs it: the row lock ends with the statement outside one.
        const lockSlot = DatabaseService.use((db) =>
          db
            .selectFrom('settings')
            .selectAll()
            .where('key', '=', 'slot')
            .forUpdate()
            .$call(db.executeTakeFirstOrDie),
        ).pipe(EffectKysely.requireTransaction);
        const book = Effect.gen(function* () {
          const slot = yield* lockSlot;
          if (slot.value !== 'free') return yield* Effect.fail('taken');
          yield* DatabaseService.use((db) =>
            db
              .updateTable('settings')
              .set({ value: 'booked' })
              .where('key', '=', 'slot')
              .$call(db.execute),
          );
        });

        const placeSlot = Effect.fn('Slots.book')(function* () {
          yield* book;
        }, EffectKysely.transactional(DatabaseService));
        const booked = book.pipe(db.transaction);
        const placed = placeSlot();

        // The requirement reaches every caller until a transaction provides it.
        const lockNeeds: RequiresTransaction<typeof lockSlot> = true;
        const bookNeeds: RequiresTransaction<typeof book> = true;
        const bookedNeeds: RequiresTransaction<typeof booked> = false;
        const placedNeeds: RequiresTransaction<typeof placed> = false;
        expect([lockNeeds, bookNeeds, bookedNeeds, placedNeeds]).toEqual([
          true,
          true,
          false,
          false,
        ]);

        yield* booked;
        const taken = yield* placed.pipe(Effect.flip);
        expect(taken).toBe('taken');
        const lock = statements.find((statement) => statement.sql.endsWith('for update'));
        const begin = statements.find((statement) => statement.sql.startsWith('begin'));
        expect(lock?.connection).toBe(begin?.connection);
        const options = yield* EffectKysely.Transaction.pipe(
          Effect.map((transaction) => transaction.options),
          db.transactionWith({ isolationLevel: 'serializable' }),
        );
        expect(options).toEqual({ isolationLevel: 'serializable' });
      }),
    );

    it.effect('turns nested transactions into savepoints', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;

        yield* Effect.gen(function* () {
          yield* insertSetting('nested-outer', 'committed');
          yield* insertSetting('nested-inner', 'rolled back').pipe(
            Effect.andThen(Effect.fail('rollback-inner')),
            db.transaction,
            Effect.ignore,
          );
        }).pipe(db.transaction);

        expect(yield* settingKeys).toEqual(['nested-outer']);
      }),
    );

    it.effect('runs hooks after commit and discards hooks registered by rolled-back scopes', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;
        const hooks = yield* Ref.make<string[]>([]);
        const hook = (name: string) =>
          db.afterCommit(Ref.update(hooks, (values) => [...values, name]));

        yield* Effect.gen(function* () {
          yield* hook('outer');
          expect(yield* Ref.get(hooks)).toEqual([]);
          yield* hook('discarded').pipe(
            Effect.andThen(Effect.fail('rollback-savepoint')),
            db.savepoint('discard-hook'),
            Effect.ignore,
          );
          yield* hook('nested').pipe(db.transaction);
        }).pipe(db.transaction);
        expect(yield* Ref.get(hooks)).toEqual(['outer', 'nested']);

        yield* hook('failed-transaction').pipe(
          Effect.andThen(Effect.fail('rollback-outer')),
          db.transaction,
          Effect.ignore,
        );
        expect(yield* Ref.get(hooks)).toEqual(['outer', 'nested']);

        yield* hook('no-transaction');
        expect(yield* Ref.get(hooks)).toEqual(['outer', 'nested', 'no-transaction']);
      }),
    );

    it.effect('retries the whole transaction only for retryable SQL failures', () =>
      Effect.gen(function* () {
        const db = yield* DatabaseService;
        const attempts = yield* Ref.make(0);

        const row = yield* Effect.gen(function* () {
          const attempt = yield* Ref.updateAndGet(attempts, (value) => value + 1);
          if (attempt === 1) {
            return yield* new SqlError({
              reason: new SerializationError({ cause: 'test', operation: 'testTransactionRetry' }),
            });
          }
          return yield* db
            .insertInto('settings')
            .values({ key: 'retried', value: `attempt-${attempt}` })
            .returning(['key', 'value'])
            .$call(db.executeTakeFirstOrError);
        }).pipe(db.transactionWith({ retry: { maxRetries: 2 } }));

        expect(yield* Ref.get(attempts)).toBe(2);
        expect(row).toEqual({ key: 'retried', value: 'attempt-2' });

        yield* Ref.updateAndGet(attempts, (value) => value + 1).pipe(
          Effect.andThen(Effect.fail('domain-failure')),
          db.transactionWith({ retry: { maxRetries: 2 } }),
          Effect.ignore,
        );
        expect(yield* Ref.get(attempts)).toBe(3);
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
