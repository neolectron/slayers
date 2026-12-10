import type {
  AbortableQueryOptions,
  AccessMode,
  Compilable,
  ControlledTransaction,
  ControlledTransactionBuilder,
  DialectAdapter,
  IsolationLevel,
  Kysely,
  RawBuilder,
  StreamOptions,
  Transaction,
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

export interface EffectTransaction<DB>
  extends
    Omit<
      Transaction<DB>,
      'connection' | 'destroy' | 'executeQuery' | 'startTransaction' | 'transaction'
    >,
    EffectExecutor {
  /** Runs an Effect in a savepoint, rolling it back on failure or interruption. */
  savepoint: <A, E, R>(
    label: string,
    f: (trx: EffectTransaction<DB>) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | SqlError, R>;
  /** Registers an infallible Effect that runs only after the outer transaction commits. */
  afterCommit: (effect: AfterCommitEffect) => Effect.Effect<void>;
}

export interface EffectKysely<DB>
  extends
    Omit<Kysely<DB>, 'connection' | 'executeQuery' | 'startTransaction' | 'transaction'>,
    EffectExecutor {
  transaction: {
    <A, E, R>(
      f: (trx: EffectTransaction<DB>) => Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E | SqlError, R>;
    <A, E, R>(
      options: TransactionOptions,
      f: (trx: EffectTransaction<DB>) => Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E | SqlError, R>;
  };
}

interface TransactionFrame<DB> {
  readonly transaction: ControlledTransaction<DB, string[]>;
  readonly createSavepoint: (name: string) => Promise<ControlledTransaction<DB, string[]>>;
  readonly rollbackToSavepoint: (name: string) => Promise<ControlledTransaction<DB, string[]>>;
  readonly releaseSavepoint: (name: string) => Promise<ControlledTransaction<DB, string[]>>;
  readonly hooks: AfterCommitEffect[];
  readonly counter: { value: number };
}

let databaseInstanceId = 0;

const makeExecutor = <DB>(client: Kysely<DB>): EffectExecutor => ({
  execute: execute(client),
  executeTakeFirstOrUndefined: executeTakeFirstOrUndefined(client),
  executeTakeFirstOrError: executeTakeFirstOrError(client),
  executeTakeFirstOrDie: executeTakeFirstOrDie(client),
  stream: stream(client),
});

/**
 * Turns a Kysely instance into an `EffectKysely`: the same query builder, plus terminal operators
 * (`execute`, `executeTakeFirstOrError`, `stream`, …) that return Effects failing with
 * `SqlError`, and a `transaction` that runs an Effect with savepoint nesting and after-commit hooks.
 */
export const fromKysely = <DB>(kysely: Kysely<DB>): EffectKysely<DB> => {
  const currentTransaction = Context.Reference<TransactionFrame<DB> | undefined>(
    `@slayers/effect-kysely/current-transaction/${databaseInstanceId++}`,
    { defaultValue: () => undefined },
  );
  function transaction<A, E, R>(
    use: (trx: EffectTransaction<DB>) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | SqlError, R>;
  function transaction<A, E, R>(
    options: TransactionOptions,
    use: (trx: EffectTransaction<DB>) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | SqlError, R>;
  function transaction<A, E, R>(
    optionsOrUse: TransactionOptions | ((trx: EffectTransaction<DB>) => Effect.Effect<A, E, R>),
    use?: (trx: EffectTransaction<DB>) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | SqlError, R> {
    if (typeof optionsOrUse === 'function') {
      return runTransaction(kysely.startTransaction(), currentTransaction, {}, optionsOrUse);
    }

    if (use === undefined) return Effect.die(new Error('A transaction callback is required'));
    return runTransaction(kysely.startTransaction(), currentTransaction, optionsOrUse, use);
  }

  return Object.assign(kysely, {
    ...makeExecutor(kysely),
    transaction,
  });
};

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
  <DB>(client: Kysely<DB>) =>
  <O>(query: Query<O>) =>
    Effect.tryPromise({
      try: async (signal) => {
        const options = {
          signal,
          inflightQueryAbortStrategy: await inflightQueryAbortStrategy(client),
        };
        return isRawBuilder(query)
          ? (await query.execute(client, options)).rows
          : ((await query.execute(options)) ?? []);
      },
      catch: (cause) => queryError(client, query, 'execute', cause),
    }).pipe(executeSpan(client, query));

const executeTakeFirstOrUndefined =
  <DB>(client: Kysely<DB>) =>
  <O>(query: Query<O>) =>
    execute(client)(query).pipe(Effect.map((rows) => rows[0]));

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
  <DB>(client: Kysely<DB>) =>
  <O>(query: Query<O>) =>
    execute(client)(query).pipe(
      Effect.flatMap((rows) => {
        const first = rows[0];
        return first === undefined ? Effect.fail(new SqlNoFirstResult()) : Effect.succeed(first);
      }),
    );

const executeTakeFirstOrDie =
  <DB>(client: Kysely<DB>) =>
  <O>(query: Query<O>) =>
    executeTakeFirstOrError(client)(query).pipe(orDieOnNoFirstResult);

const stream =
  <DB>(client: Kysely<DB>) =>
  <O>(query: Streamable<O>, options?: StreamOptions | number): Stream.Stream<O, SqlError> =>
    Stream.suspend(() =>
      Stream.fromAsyncIterable(query.stream(options), (cause) =>
        queryError(client, query, 'stream', cause),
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

const makeEffectTransaction = <DB>(
  frame: TransactionFrame<DB>,
  currentTransaction: Context.Reference<TransactionFrame<DB> | undefined>,
): EffectTransaction<DB> =>
  Object.assign(frame.transaction, makeExecutor(frame.transaction), {
    savepoint: <A, E, R>(
      label: string,
      f: (trx: EffectTransaction<DB>) => Effect.Effect<A, E, R>,
    ) => runSavepoint(frame, currentTransaction, label, f),
    afterCommit: (effect: AfterCommitEffect) =>
      Effect.sync(() => {
        frame.hooks.push(effect);
      }),
  });

const runSavepoint = <DB, A, E, R>(
  parent: TransactionFrame<DB>,
  currentTransaction: Context.Reference<TransactionFrame<DB> | undefined>,
  label: string,
  f: (trx: EffectTransaction<DB>) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError, R> => {
  const name = `effect_sp_${++parent.counter.value}`;

  return Effect.acquireUseRelease(
    transactionOperation(`savepoint:${label}`, async () =>
      makeTransactionFrame(await parent.createSavepoint(name), parent.counter),
    ),
    (child) =>
      f(makeEffectTransaction(child, currentTransaction)).pipe(
        Effect.provideService(currentTransaction, child),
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
  builder: ControlledTransactionBuilder<DB>,
  currentTransaction: Context.Reference<TransactionFrame<DB> | undefined>,
  options: TransactionOptions,
  use: (trx: EffectTransaction<DB>) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError, R> =>
  Effect.flatMap(currentTransaction, (active) => {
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
      return runSavepoint(active, currentTransaction, 'nested-transaction', use);
    }

    const configured = configureTransaction(builder, options);
    const transaction = Effect.acquireUseRelease(
      transactionOperation('beginTransaction', async () =>
        makeTransactionFrame(await configured.execute(), { value: 0 }),
      ),
      (frame) =>
        use(makeEffectTransaction(frame, currentTransaction)).pipe(
          Effect.provideService(currentTransaction, frame),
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
