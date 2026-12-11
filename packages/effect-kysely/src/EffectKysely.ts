import type {
  AbortableQueryOptions,
  AccessMode,
  Compilable,
  ControlledTransaction,
  ControlledTransactionBuilder,
  DialectAdapter,
  IsolationLevel,
  Kysely,
  KyselyPlugin,
  QueryExecutor,
  RawBuilder,
  StreamOptions,
} from 'kysely';

import {
  AuthenticationError,
  AuthorizationError,
  ConnectionError,
  ConstraintError,
  DeadlockError,
  LockTimeoutError,
  SerializationError,
  SqlError,
  SqlSyntaxError,
  StatementTimeoutError,
  UniqueViolation,
  UnknownError,
} from 'effect/sql/SqlError';
import { Context, Data, Duration, Effect, Exit, Option, Schedule, Schema, Stream } from 'effect';

export interface TransactionRetryPolicy {
  readonly maxRetries: number;
  readonly backoff?: Duration.Input;
}

export interface TransactionOptions {
  readonly accessMode?: AccessMode;
  readonly isolationLevel?: IsolationLevel;
  readonly retry?: TransactionRetryPolicy;
}

export interface Streamable<O> extends Compilable<O> {
  stream: (options?: StreamOptions | number) => AsyncIterableIterator<O>;
}

export interface EffectExecutor {
  /** Executes all rows as an Effect terminal operator. */
  execute: <O>(query: Query<O>) => Effect.Effect<O[], SqlError>;
  executeTakeFirstOrUndefined: <O>(query: Query<O>) => Effect.Effect<O | undefined, SqlError>;
  executeTakeFirstOrError: <O>(query: Query<O>) => Effect.Effect<O, SqlError | SqlNoFirstResult>;
  executeTakeFirstOrDie: <O>(query: Query<O>) => Effect.Effect<O, SqlError>;
  stream: <O>(query: Streamable<O>, options?: StreamOptions | number) => Stream.Stream<O, SqlError>;
}

type AfterCommitEffect = Effect.Effect<void>;

/**
 * Runs an effect in a transaction (or a savepoint). Two forms, same behavior:
 * - `db.transaction((trx) => effect)`: the classic callback. `trx` is the database itself, so
 *   `trx.insertInto(…)` and `db.insertInto(…)` run on the same transaction connection.
 * - `db.transaction(effect)` or `effect.pipe(db.transaction)`: no callback, nothing to name.
 */
/**
 * Proof, in the requirements channel, that an effect runs inside a transaction. Only
 * `db.transaction`, `db.transactionWith` and `transactional` provide it, and they remove it from
 * the requirements of what they wrap.
 *
 * Require it with `requireTransaction` on a function that is only correct inside a transaction:
 * one that locks rows (`forUpdate()`, `pg_advisory_xact_lock`), checks then writes, or sets
 * `SET LOCAL`. Outside a transaction those run without error and protect nothing, because
 * PostgreSQL releases the lock when the statement ends.
 */
export class Transaction extends Context.Service<
  Transaction,
  { readonly options: TransactionOptions }
>()('@slayers/effect-kysely/Transaction') {}

/**
 * Makes `self` require a `Transaction`: calling it outside `db.transaction` is a type error, and
 * every function that calls it inherits the requirement up to the one that opens the transaction.
 *
 * ```ts
 * const lockSlot = (id: SlotId) =>
 *   Database.use((db) =>
 *     db.selectFrom('slots').selectAll().where('id', '=', id).forUpdate().$call(db.executeTakeFirstOrDie),
 *   ).pipe(EffectKysely.requireTransaction);
 * ```
 */
export const requireTransaction = <A, E, R>(
  self: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | Transaction> => Effect.flatMap(Transaction, () => self);

export type InTransaction<DB, Requires = never> = <
  X extends
    | Effect.Effect<unknown, unknown, unknown>
    | ((trx: EffectKysely<DB>) => Effect.Effect<unknown, unknown, unknown>),
>(
  effectOrUse: X,
) => Transacted<X extends (trx: never) => infer F ? F : X, Requires>;

/**
 * The effect a transaction returns: the wrapped one, which may also fail with `SqlError`, and no
 * longer requires a `Transaction` (a savepoint still does: it needs one around it).
 */
export type Transacted<F, Requires = never> =
  F extends Effect.Effect<infer A, infer E, infer R>
    ? Effect.Effect<A, E | SqlError, Exclude<R, Transaction> | Requires>
    : never;

export interface EffectKysely<DB>
  extends
    Omit<
      Kysely<DB>,
      | 'connection'
      | 'executeQuery'
      | 'startTransaction'
      | 'transaction'
      | 'withPlugin'
      | 'withoutPlugins'
      | 'withSchema'
      | 'withTables'
    >,
    EffectExecutor {
  /**
   * Runs `effect` in a transaction. Every query `effect` runs through this database joins it, at
   * any depth of the call stack: nothing has to be passed down. It commits when `effect` succeeds
   * and rolls back when it fails, dies or is interrupted. Inside another transaction it becomes a
   * savepoint. Pipeable: `effect.pipe(db.transaction)`, or the last argument of `Effect.fn`.
   */
  transaction: InTransaction<DB>;
  /** `transaction` with an isolation level, an access mode or retries of retryable failures. */
  transactionWith: (options: TransactionOptions) => InTransaction<DB>;
  /** Runs `effect` in a savepoint of the current transaction: a failure only undoes its own writes. */
  savepoint: (label: string) => InTransaction<DB, Transaction>;
  /**
   * Runs `effect` once the current transaction commits, and never if the scope that registered it
   * rolls back. Outside a transaction there is nothing to wait for: it runs at once.
   */
  afterCommit: (effect: AfterCommitEffect) => Effect.Effect<void>;
  /** Whether the current fiber is inside a transaction of this database. */
  inTransaction: Effect.Effect<boolean>;
  withPlugin: (plugin: KyselyPlugin) => EffectKysely<DB>;
  withoutPlugins: () => EffectKysely<DB>;
  withSchema: (schema: string) => EffectKysely<DB>;
  withTables: <T extends Record<string, Record<string, unknown>>>() => EffectKysely<DB & T>;
}

interface TransactionFrame<DB> {
  readonly transaction: ControlledTransaction<DB, string[]>;
  readonly createSavepoint: (name: string) => Promise<ControlledTransaction<DB, string[]>>;
  readonly rollbackToSavepoint: (name: string) => Promise<ControlledTransaction<DB, string[]>>;
  readonly releaseSavepoint: (name: string) => Promise<ControlledTransaction<DB, string[]>>;
  readonly hooks: AfterCommitEffect[];
  readonly counter: { value: number };
}

/**
 * How a query finds the transaction it belongs to. The transaction is fiber state (the
 * `current` reference), but Kysely asks its executor for a connection from a promise, outside the
 * fiber. The abort signal each query is given carries it there: `execute` registers the signal
 * with the current transaction, and the executor hands such a query the transaction's connection.
 */
interface Routing<DB> {
  readonly current: Context.Reference<TransactionFrame<DB> | undefined>;
  readonly connections: WeakMap<AbortSignal, ControlledTransaction<DB, string[]>>;
}

let databaseInstanceId = 0;

/** Makes `executor` run the queries registered with a transaction on that transaction's connection. */
const routeToTransactions = <DB>(executor: QueryExecutor, routing: Routing<DB>) => {
  const pooled = executor.provideConnection.bind(executor);
  const routed: QueryExecutor['provideConnection'] = (consumer, options) => {
    const transaction =
      options?.signal === undefined ? undefined : routing.connections.get(options.signal);
    return transaction === undefined
      ? pooled(consumer, options)
      : transaction.getExecutor().provideConnection(consumer);
  };
  Object.assign(executor, { provideConnection: routed });
};

/** Registers `signal` with the current transaction, if any, then runs `run`. */
const inCurrentTransaction = <DB, A>(
  routing: Routing<DB>,
  run: (signal: AbortSignal) => Promise<A>,
  onError: (cause: unknown) => SqlError,
) =>
  Effect.flatMap(routing.current, (frame) =>
    Effect.tryPromise({
      try: (signal) => {
        if (frame !== undefined) routing.connections.set(signal, frame.transaction);
        return run(signal);
      },
      catch: onError,
    }),
  );

const make = <DB>(kysely: Kysely<DB>, routing: Routing<DB>): EffectKysely<DB> => {
  routeToTransactions(kysely.getExecutor(), routing);
  const derive = <DB2>(derived: Kysely<DB2>) => make(derived, routing as unknown as Routing<DB2>);
  const withPlugin = kysely.withPlugin.bind(kysely);
  const withoutPlugins = kysely.withoutPlugins.bind(kysely);
  const withSchema = kysely.withSchema.bind(kysely);
  const withTables = kysely.withTables.bind(kysely);
  const executeAll = execute(kysely, routing);
  const takeFirstOrError = executeTakeFirstOrError(executeAll);
  // Filled by `Object.assign` below: the callback form hands this very object to its callback.
  let self: EffectKysely<DB> | undefined;
  const inTransaction =
    <Requires = never>(
      run: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | SqlError, R>,
    ): InTransaction<DB, Requires> =>
    (effectOrUse) =>
      // The signature carries the types; inside, both forms are an effect of unknowns.
      run(
        Effect.isEffect(effectOrUse)
          ? effectOrUse
          : Effect.suspend(() => effectOrUse(self as EffectKysely<DB>)),
      ) as never;
  const transactionWith = (options: TransactionOptions) =>
    inTransaction((effect) =>
      runTransaction(
        () => kysely.startTransaction(),
        routing.current,
        options,
        Effect.provideService(effect, Transaction, { options }),
      ),
    );

  self = Object.assign(kysely, {
    execute: executeAll,
    executeTakeFirstOrUndefined: <O>(query: Query<O>) =>
      executeAll(query).pipe(Effect.map((rows) => rows[0])),
    executeTakeFirstOrError: takeFirstOrError,
    executeTakeFirstOrDie: <O>(query: Query<O>) =>
      takeFirstOrError(query).pipe(orDieOnNoFirstResult),
    stream: stream(kysely, routing),
    transaction: transactionWith({}),
    transactionWith,
    savepoint: (label: string) =>
      inTransaction<Transaction>((effect) =>
        Effect.flatMap(routing.current, (frame) =>
          frame === undefined
            ? Effect.die(new Error(`savepoint ${label} needs a transaction`))
            : runSavepoint(frame, routing.current, label, effect),
        ),
      ),
    afterCommit: (effect: AfterCommitEffect) =>
      Effect.flatMap(routing.current, (frame) =>
        frame === undefined
          ? effect
          : Effect.sync(() => {
              frame.hooks.push(effect);
            }),
      ),
    inTransaction: Effect.map(routing.current, (frame) => frame !== undefined),
    withPlugin: (plugin: KyselyPlugin) => derive(withPlugin(plugin)),
    withoutPlugins: () => derive(withoutPlugins()),
    withSchema: (schema: string) => derive(withSchema(schema)),
    withTables: <T extends Record<string, Record<string, unknown>>>() => derive(withTables<T>()),
  });
  return self;
};

/**
 * Turns a Kysely instance into an `EffectKysely`: the same query builder, plus terminal operators
 * (`execute`, `executeTakeFirstOrError`, `stream`, …) that return Effects failing with
 * `SqlError`, and transactions that queries join wherever they run.
 */
export const fromKysely = <DB>(kysely: Kysely<DB>): EffectKysely<DB> =>
  make(kysely, {
    current: Context.Reference<TransactionFrame<DB> | undefined>(
      `@slayers/effect-kysely/current-transaction/${databaseInstanceId++}`,
      { defaultValue: () => undefined },
    ),
    connections: new WeakMap(),
  });

/**
 * `transaction` of the database behind `database`, as a pipeable that requires it: the last
 * argument of an `Effect.fn` makes the whole use case one transaction.
 *
 * ```ts
 * const placeOrder = Effect.fn('Orders.place')(function* (order: NewOrder) {
 *   yield* insertOrder(order);
 * }, EffectKysely.transactional(Database));
 * ```
 */
export const transactional =
  <I, DB>(database: Context.Service<I, EffectKysely<DB>>, options: TransactionOptions = {}) =>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | SqlError, Exclude<R, Transaction> | I> =>
    Effect.flatMap(database, (db) => db.transactionWith(options)(effect));

/**
 * Acquires a Kysely instance as an `EffectKysely` and destroys it when the scope closes. Wrap it in
 * a layer: `Layer.effect(Database, EffectKysely.scoped(connect))`.
 */
export const scoped = <DB, E, R>(connect: Effect.Effect<Kysely<DB>, E, R>) =>
  Effect.acquireRelease(Effect.map(connect, fromKysely), (db) =>
    Effect.promise(() => db.destroy()),
  );

export interface Executable<O> extends Compilable<O> {
  execute: (options?: AbortableQueryOptions) => Promise<undefined | O[]>;
}

export type Query<O> = Executable<O> | RawBuilder<O>;

const isRawBuilder = <O>(query: Compilable<O> | RawBuilder<O>): query is RawBuilder<O> =>
  `isRawBuilder` in query && query.isRawBuilder;

const compileQuery = <DB>(client: Kysely<DB>, query: Query<unknown> | Streamable<unknown>) =>
  isRawBuilder(query) ? query.compile(client) : query.compile();

const executeSpan = <DB>(client: Kysely<DB>, query: Query<unknown>) =>
  Effect.withSpan(
    `kysely.execute`,
    { kind: 'client', attributes: { 'db.query.text': compileQuery(client, query).sql } },
    { captureStackTrace: false },
  );

type SqlErrorOptions = {
  readonly operation: string;
  readonly message?: string;
};

const PostgresDriverError = Schema.Struct({ code: Schema.String });
const PostgresConstraintError = Schema.Struct({ constraint: Schema.NonEmptyString });
const NestedError = Schema.Struct({ cause: Schema.Unknown });

/** Converts node-postgres/PGlite SQLSTATE failures into Effect's structured SQL reasons. */
const classifyPostgresError = (
  cause: unknown,
  { operation, message }: SqlErrorOptions,
): SqlError => {
  let driverCause = cause;
  let postgresError = Schema.decodeUnknownOption(PostgresDriverError)(driverCause);
  for (let depth = 1; depth < 4 && Option.isNone(postgresError); depth++) {
    const nested = Schema.decodeUnknownOption(NestedError)(driverCause);
    if (
      Option.isNone(nested) ||
      nested.value.cause === undefined ||
      nested.value.cause === driverCause
    ) {
      break;
    }
    driverCause = nested.value.cause;
    postgresError = Schema.decodeUnknownOption(PostgresDriverError)(driverCause);
  }
  const code = Option.getOrUndefined(postgresError)?.code;
  const fields = { cause, operation, message };

  if (code === '23505') {
    return new SqlError({
      reason: new UniqueViolation({
        ...fields,
        constraint: Schema.decodeUnknownOption(PostgresConstraintError)(driverCause).pipe(
          Option.map(({ constraint }) => constraint),
          Option.getOrElse(() => 'unknown'),
        ),
      }),
    });
  }
  if (code !== undefined && code.startsWith('23')) {
    return new SqlError({ reason: new ConstraintError(fields) });
  }
  if (code === '40P01') return new SqlError({ reason: new DeadlockError(fields) });
  if (code === '40001') return new SqlError({ reason: new SerializationError(fields) });
  if (code === '55P03') return new SqlError({ reason: new LockTimeoutError(fields) });
  if (code === '57014') return new SqlError({ reason: new StatementTimeoutError(fields) });
  if (code === '42601') return new SqlError({ reason: new SqlSyntaxError(fields) });
  if (code === '28P01') return new SqlError({ reason: new AuthenticationError(fields) });
  if (code === '42501') return new SqlError({ reason: new AuthorizationError(fields) });
  if (code !== undefined && code.startsWith('08')) {
    return new SqlError({ reason: new ConnectionError(fields) });
  }
  return new SqlError({ reason: new UnknownError(fields) });
};

const queryError = <DB>(
  client: Kysely<DB>,
  query: Query<unknown> | Streamable<unknown>,
  operation: string,
  cause: unknown,
) => {
  const detail = cause instanceof Error ? cause.message : 'An unknown database error occurred';
  return classifyPostgresError(cause, {
    operation,
    message: `[${operation}] SqlError: ${detail}\n\nquery:\n${compileQuery(client, query).sql}`,
  });
};

const abortStrategies = new WeakMap<DialectAdapter, Promise<'cancel query' | 'ignore query'>>();

/**
 * An interrupted fiber aborts its query. Kysely's default only stops waiting, so PostgreSQL kept
 * running the statement and the pooled connection stayed busy until it ended. A connection that
 * can cancel its query (node-postgres sends `pg_cancel_backend` from a separate one) is told to;
 * Kysely refuses that strategy for connections that cannot, such as PGlite's single in-process
 * one, so those only stop waiting. The answer is read once per database; its root and
 * transaction executors share one dialect adapter.
 */
const inflightQueryAbortStrategy = <DB>(client: Kysely<DB>) => {
  const executor = client.getExecutor();
  const known = abortStrategies.get(executor.adapter);
  if (known !== undefined) return known;
  const strategy = executor.provideConnection(async (connection) =>
    connection.cancelQuery === undefined ? ('ignore query' as const) : ('cancel query' as const),
  );
  abortStrategies.set(executor.adapter, strategy);
  strategy.catch(() => abortStrategies.delete(executor.adapter));
  return strategy;
};

const execute =
  <DB>(client: Kysely<DB>, routing: Routing<DB>) =>
  <O>(query: Query<O>): Effect.Effect<O[], SqlError> =>
    inCurrentTransaction(
      routing,
      async (signal) => {
        const options = {
          signal,
          inflightQueryAbortStrategy: await inflightQueryAbortStrategy(client),
        };
        return isRawBuilder(query)
          ? (await query.execute(client, options)).rows
          : ((await query.execute(options)) ?? []);
      },
      (cause) => queryError(client, query, 'execute', cause),
    ).pipe(executeSpan(client, query));

/** An error raised when a query expected a first result but returned no rows. */
export class SqlNoFirstResult extends Data.TaggedError(`SqlNoFirstResult`)<{}> {
  override toString(): string {
    return `SqlNoFirstResult: query result is empty, no first row available`;
  }
}

/** Treats a missing row as a broken invariant while preserving typed query failures. */
const orDieOnNoFirstResult = <A, E, R>(
  effect: Effect.Effect<A, E | SqlNoFirstResult, R>,
): Effect.Effect<A, E, R> => Effect.catchTag(effect, 'SqlNoFirstResult', Effect.die);

const executeTakeFirstOrError =
  (executeAll: <O>(query: Query<O>) => Effect.Effect<O[], SqlError>) =>
  <O>(query: Query<O>) =>
    executeAll(query).pipe(
      Effect.flatMap((rows) => {
        const first = rows[0];
        return first === undefined ? Effect.fail(new SqlNoFirstResult()) : Effect.succeed(first);
      }),
    );

const stream =
  <DB>(client: Kysely<DB>, routing: Routing<DB>) =>
  <O>(query: Streamable<O>, options?: StreamOptions | number): Stream.Stream<O, SqlError> =>
    Stream.unwrap(
      Effect.map(routing.current, (frame) =>
        Stream.suspend(() => {
          const controller = new AbortController();
          if (frame !== undefined) routing.connections.set(controller.signal, frame.transaction);
          const streamOptions = typeof options === 'number' ? { chunkSize: options } : options;
          return Stream.fromAsyncIterable(
            query.stream({ ...streamOptions, signal: controller.signal }),
            (cause) => queryError(client, query, 'stream', cause),
          ).pipe(Stream.ensuring(Effect.sync(() => controller.abort())));
        }),
      ),
    ).pipe(
      Stream.withSpan('kysely.stream', {
        kind: 'client',
        attributes: { 'db.query.text': query.compile().sql },
      }),
    );

const transactionOperation = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      classifyPostgresError(cause, {
        operation,
        message:
          cause instanceof Error
            ? `[${operation}] SqlError: ${cause.message}`
            : `[${operation}] An error occurred while managing a transaction`,
      }),
  });

const configureTransaction = <DB>(
  builder: ControlledTransactionBuilder<DB>,
  options: TransactionOptions,
) => {
  let configured = builder;
  if (options.accessMode !== undefined) configured = configured.setAccessMode(options.accessMode);
  if (options.isolationLevel !== undefined) {
    configured = configured.setIsolationLevel(options.isolationLevel);
  }
  return configured;
};

const withRetry = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  retry: TransactionRetryPolicy | undefined,
): Effect.Effect<A, E, R> => {
  if (retry === undefined || retry.maxRetries <= 0) return effect;
  if (retry.backoff === undefined) {
    return Effect.retry(effect, {
      times: retry.maxRetries,
      while: (error) => error instanceof SqlError && error.isRetryable,
    });
  }
  const schedule = Schedule.exponential(retry.backoff).pipe(
    Schedule.upTo({ times: retry.maxRetries }),
  );
  return Effect.retry(effect, {
    schedule,
    while: (error) => error instanceof SqlError && error.isRetryable,
  });
};

const releaseSavepoint = <DB>(
  frame: TransactionFrame<DB>,
  name: string,
  exit: Exit.Exit<unknown, unknown>,
) => {
  if (Exit.isSuccess(exit)) {
    return transactionOperation(`releaseSavepoint:${name}`, () => frame.releaseSavepoint(name));
  }
  return transactionOperation(`rollbackToSavepoint:${name}`, () =>
    frame.rollbackToSavepoint(name),
  ).pipe(
    Effect.andThen(
      transactionOperation(`releaseSavepoint:${name}`, () => frame.releaseSavepoint(name)),
    ),
  );
};

/**
 * Kysely sends transaction-control statements straight to the connection. Issued while an
 * interrupted query is still being cancelled, such a statement makes Kysely skip that
 * cancellation and wait for the whole query. Kysely releases the connection only once the
 * interrupted query has settled, so wait for that release first.
 */
const afterInterruptedQuery = <DB, A>(
  transaction: ControlledTransaction<DB, string[]>,
  statement: () => Promise<A>,
) =>
  transaction
    .getExecutor()
    .provideConnection(async () => {})
    .then(statement);

const makeTransactionFrame = <DB>(
  transaction: ControlledTransaction<DB, string[]>,
  counter: { value: number },
): TransactionFrame<DB> => {
  const nativeSavepoint = transaction.savepoint.bind(transaction);
  const nativeRollbackToSavepoint = transaction.rollbackToSavepoint.bind(transaction);
  const nativeReleaseSavepoint = transaction.releaseSavepoint.bind(transaction);

  return {
    transaction,
    hooks: [],
    counter,
    createSavepoint: (name) => nativeSavepoint(name).execute(),
    rollbackToSavepoint: (name) =>
      afterInterruptedQuery(transaction, () => nativeRollbackToSavepoint(name).execute()),
    releaseSavepoint: (name) =>
      afterInterruptedQuery(transaction, () => nativeReleaseSavepoint(name).execute()),
  };
};

const runSavepoint = <DB, A, E, R>(
  parent: TransactionFrame<DB>,
  current: Context.Reference<TransactionFrame<DB> | undefined>,
  label: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError, R> => {
  const name = `effect_sp_${++parent.counter.value}`;

  return Effect.acquireUseRelease(
    transactionOperation(`savepoint:${label}`, async () =>
      makeTransactionFrame(await parent.createSavepoint(name), parent.counter),
    ),
    (child) =>
      effect.pipe(
        Effect.provideService(current, child),
        Effect.map((value) => ({ value, hooks: child.hooks })),
      ),
    (child, exit) => releaseSavepoint(child, name, exit),
  ).pipe(
    Effect.tap(({ hooks }) => Effect.sync(() => parent.hooks.push(...hooks))),
    Effect.map(({ value }) => value),
    Effect.withSpan(`kysely.savepoint:${label}`, {}, { captureStackTrace: false }),
  );
};

const runTransaction = <DB, A, E, R>(
  start: () => ControlledTransactionBuilder<DB>,
  current: Context.Reference<TransactionFrame<DB> | undefined>,
  options: TransactionOptions,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError, R> =>
  Effect.flatMap(current, (active) => {
    if (active !== undefined) {
      if (
        options.accessMode !== undefined ||
        options.isolationLevel !== undefined ||
        options.retry !== undefined
      ) {
        return Effect.fail(
          classifyPostgresError(undefined, {
            operation: 'nestedTransaction',
            message: 'Nested transactions cannot set transaction options',
          }),
        );
      }
      return runSavepoint(active, current, 'nested-transaction', effect);
    }

    const transaction = Effect.acquireUseRelease(
      transactionOperation('beginTransaction', async () =>
        makeTransactionFrame(await configureTransaction(start(), options).execute(), {
          value: 0,
        }),
      ),
      (frame) =>
        effect.pipe(
          Effect.provideService(current, frame),
          Effect.map((value) => ({ value, hooks: frame.hooks })),
        ),
      (frame, exit) =>
        transactionOperation(
          Exit.isSuccess(exit) ? 'commitTransaction' : 'rollbackTransaction',
          () =>
            afterInterruptedQuery(frame.transaction, () =>
              (Exit.isSuccess(exit)
                ? frame.transaction.commit()
                : frame.transaction.rollback()
              ).execute(),
            ),
        ),
    ).pipe(
      Effect.tap(({ hooks }) => Effect.forEach(hooks, (hook) => hook, { discard: true })),
      Effect.map(({ value }) => value),
      Effect.withSpan(
        'kysely.transaction',
        {
          attributes: {
            'db.transaction.access_mode': options.accessMode ?? 'default',
            'db.transaction.isolation_level': options.isolationLevel ?? 'default',
          },
        },
        { captureStackTrace: false },
      ),
    );

    return withRetry(transaction, options.retry);
  });
