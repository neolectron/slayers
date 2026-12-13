/**
 * A telemetry store that keeps the dashboard's data in PostgreSQL through Kysely, so it survives a
 * restart. The demo runs it on a PGlite database in a folder; any Postgres works the same way.
 */
import { PGlite } from '@electric-sql/pglite';
import { TelemetryStore } from '@slayers/effect-debug';
import * as EffectKysely from '@slayers/effect-kysely';
import { Context, Duration, Effect, Layer } from 'effect';
import { type Generated, Kysely, PGliteDialect } from 'kysely';

interface TelemetryTables {
  readonly telemetry_entry: {
    readonly id: Generated<number>;
    /** `null` for a log written outside any span. */
    readonly trace_id: string | null;
    readonly at: number;
    /** The entry, as JSON: entries are plain data, saved as they are. */
    readonly entry: string;
  };
}

class TelemetryDatabase extends Context.Service<
  TelemetryDatabase,
  EffectKysely.EffectKysely<TelemetryTables>
>()('demo/TelemetryDatabase') {}

export interface KyselyTelemetryStoreOptions {
  /** Where PGlite keeps the database. */
  readonly dataDir: string;
  /** Traces older than this are deleted. Default 7 days. */
  readonly keep?: Duration.Input;
  /** Traces the dashboard shows. Default 200. */
  readonly traces?: number;
  /** Logs written outside any span read back. Default 1 000. */
  readonly logs?: number;
}

/** `TelemetryStore.batched` writing into, and reading back from, one table. */
const store = ({
  keep = Duration.days(7),
  traces = 200,
  logs = 1_000,
}: KyselyTelemetryStoreOptions) =>
  TelemetryStore.batched({
    write: (entries) =>
      Effect.gen(function* () {
        const db = yield* TelemetryDatabase;
        yield* db
          .insertInto('telemetry_entry')
          .values(
            entries.map((entry) => ({
              trace_id: entry.traceId ?? null,
              at: entry.at,
              entry: JSON.stringify(entry),
            })),
          )
          .$call(db.execute);
        yield* db
          .deleteFrom('telemetry_entry')
          .where('at', '<', Date.now() - Duration.toMillis(keep))
          .$call(db.execute);
      }),
    // The entries of the most recent traces and the most recent logs outside any span, in the
    // order they were recorded.
    snapshot: Effect.gen(function* () {
      const db = yield* TelemetryDatabase;
      const recent = db
        .selectFrom('telemetry_entry')
        .select('trace_id')
        .where('trace_id', 'is not', null)
        .groupBy('trace_id')
        .orderBy((eb) => eb.fn.max('id'), 'desc')
        .limit(traces);
      const traced = yield* db
        .selectFrom('telemetry_entry')
        .select(['id', 'entry'])
        .where('trace_id', 'in', recent)
        .$call(db.execute);
      const spanless = yield* db
        .selectFrom('telemetry_entry')
        .select(['id', 'entry'])
        .where('trace_id', 'is', null)
        .orderBy('id', 'desc')
        .limit(logs)
        .$call(db.execute);
      return TelemetryStore.snapshotOf(
        [...traced, ...spanless]
          .toSorted((left, right) => left.id - right.id)
          .map((row) => JSON.parse(row.entry) as TelemetryStore.TelemetryEntry),
        { historyLimit: traces, logLimit: logs },
      );
    }),
  });

/** The table, in a PGlite database kept in `dataDir`. */
const database = ({ dataDir }: KyselyTelemetryStoreOptions) =>
  Layer.effect(
    TelemetryDatabase,
    EffectKysely.scoped(
      Effect.promise(async () => {
        const pglite = await PGlite.create(dataDir);
        await pglite.exec(`
          CREATE TABLE IF NOT EXISTS telemetry_entry (
            id serial PRIMARY KEY,
            trace_id text,
            at double precision NOT NULL,
            entry text NOT NULL
          );
          -- Logs outside any span have no trace: databases created before they were kept.
          ALTER TABLE telemetry_entry ALTER COLUMN trace_id DROP NOT NULL;
          CREATE INDEX IF NOT EXISTS telemetry_entry_trace_id ON telemetry_entry (trace_id);
        `);
        return new Kysely<TelemetryTables>({ dialect: new PGliteDialect({ pglite }) });
      }),
    ),
  );

/** Give it to `makeDebugLayer` or `LiveTelemetry.makeLiveTelemetryLayer`. */
export const layer = (options: KyselyTelemetryStoreOptions) =>
  store(options).pipe(Layer.provide(database(options)));
