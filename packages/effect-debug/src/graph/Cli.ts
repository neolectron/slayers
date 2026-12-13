/**
 * The `slayers-effect-graph` command, built with `effect/cli`. Run it with `bin.ts`, or embed
 * `command` in your own CLI as a subcommand.
 */
import {
  Console,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Path,
  Ref,
  Semaphore,
  Stream,
} from 'effect';
import { CliError, Command, Flag } from 'effect/cli';
import type { ArchitectureGraph } from './ArchitectureGraph.ts';
import { createGenerator, type FileChanges, type GenerateOptions } from './generate.ts';
import * as Mermaid from './Mermaid.ts';

const formats = {
  json: (graph: ArchitectureGraph) => JSON.stringify(graph, null, 2),
  mermaid: Mermaid.services,
  layers: Mermaid.layers,
} as const;

const flags = {
  project: Flag.String('project').pipe(
    Flag.withAlias('p'),
    Flag.withDescription('tsconfig.json of the project to analyze'),
    Flag.withDefault('tsconfig.json'),
  ),
  out: Flag.String('out').pipe(
    Flag.withAlias('o'),
    Flag.withDescription('Output file (default: standard output)'),
    Flag.optional,
  ),
  format: Flag.Literals('format', ['json', 'mermaid', 'layers']).pipe(
    Flag.withAlias('f'),
    Flag.withDescription('json, mermaid (the services) or layers (the Layer roots)'),
    Flag.withDefault('json'),
  ),
  root: Flag.String('root').pipe(
    Flag.withAlias('r'),
    Flag.withDescription(
      'Analyze only files under this directory; its subdirectories are the domains (default: the deepest directory holding every source file)',
    ),
    Flag.optional,
  ),
  exclude: Flag.String('exclude').pipe(
    Flag.withAlias('x'),
    Flag.withDescription(
      'Skip files matching this glob, relative to the tsconfig directory. Repeatable. Test files are always skipped.',
    ),
    Flag.atLeast(0),
  ),
  group: Flag.KeyValuePair('group').pipe(
    Flag.withAlias('g'),
    Flag.withDescription(
      'suffix=group: files ending with the suffix get the group, e.g. .handlers.ts=http. Repeatable. The group usecase marks use-case files.',
    ),
    Flag.withDefault({}),
  ),
  kind: Flag.KeyValuePair('kind').pipe(
    Flag.withAlias('k'),
    Flag.withDescription(
      'suffix=kind: service classes ending with the suffix get the kind, e.g. Gateway=adapter. Repeatable.',
    ),
    Flag.withDefault({}),
  ),
  watch: Flag.Boolean('watch').pipe(
    Flag.withAlias('w'),
    Flag.withDescription('Regenerate when a source file changes (requires --out)'),
    Flag.withDefault(false),
  ),
};

/** The files that changed since the last run, collected while the watcher waits to settle. */
interface Pending {
  readonly changed: Set<string>;
  readonly created: Set<string>;
  readonly deleted: Set<string>;
  configChanged: boolean;
}

const emptyPending = (): Pending => ({
  changed: new Set(),
  created: new Set(),
  deleted: new Set(),
  configChanged: false,
});

const sourceFile = /\.[cm]?tsx?$/;
const tsconfigFile = /tsconfig[^/\\]*\.json$/;

export const command = Command.make('slayers-effect-graph', flags).pipe(
  Command.withDescription(
    "Writes the architecture graph of an Effect project: its services, their methods, its use cases, and who requires and calls whom. Point the dashboard's EFFECT_DEBUG_SERVICE_GRAPH at the file.",
  ),
  Command.withExamples([
    {
      command: 'slayers-effect-graph -p tsconfig.json -o effect-graph.json --watch',
      description: 'Keep effect-graph.json up to date while you work',
    },
    {
      command: "slayers-effect-graph -r src/lib -x 'src/lib/db/migrations/**' -o effect-graph.json",
      description: 'A src/lib/<domain>/<domain>.service.ts layout',
    },
  ]),
  Command.withHandler(
    Effect.fnUntraced(function* (input) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      if (input.watch && Option.isNone(input.out)) {
        return yield* new CliError.UserError({ cause: '--watch requires --out' });
      }

      const project = path.resolve(input.project);
      const projectRoot = path.dirname(project);
      const out = Option.map(input.out, (file) => path.resolve(file));
      const render = formats[input.format];
      const options: GenerateOptions = {
        project,
        ...Option.match(input.root, {
          onNone: () => ({}),
          onSome: (root) => ({ root: path.relative(projectRoot, path.resolve(root)) }),
        }),
        exclude: input.exclude,
        groups: input.group,
        kinds: input.kind,
      };

      // The TypeScript server (`tsgo`) stays up between runs and stops with the command.
      const open = Effect.try({
        try: () => createGenerator(options),
        catch: (cause) => new CliError.UserError({ cause }),
      });
      const generator = yield* Effect.acquireRelease(
        open.pipe(Effect.flatMap((initial) => Ref.make(initial))),
        (current) => Ref.get(current).pipe(Effect.map((last) => last.close())),
      );

      const run = Effect.fnUntraced(function* (changes?: FileChanges) {
        const started = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const current = yield* Ref.get(generator);
        const graph = yield* Effect.try({
          try: () => current.generate(changes),
          catch: (cause) => new CliError.UserError({ cause }),
        });
        const output = render(graph);
        if (Option.isNone(out)) return yield* Console.log(output);
        // Write then rename, so a reader never sees half a file.
        yield* fs.makeDirectory(path.dirname(out.value), { recursive: true });
        const temporary = `${out.value}.${process.pid}.tmp`;
        yield* fs.writeFileString(temporary, `${output}\n`);
        yield* fs.rename(temporary, out.value);
        const elapsed = (yield* Effect.clockWith((clock) => clock.currentTimeMillis)) - started;
        const { services, methods, useCases, programs } = graph.stats;
        const shown = path.relative(process.cwd(), out.value);
        yield* Console.error(
          `${shown.startsWith('..') ? out.value : shown}: ${services} services, ${methods} methods, ${useCases} use cases, ${programs} programs (${elapsed} ms)`,
        );
      });

      if (!input.watch) return yield* run();

      // One run at a time: a change seen during a run is generated after it.
      const lock = yield* Semaphore.make(1);
      const pending = yield* Ref.make(emptyPending());
      const flush = Effect.gen(function* () {
        const changes = yield* Ref.getAndSet(pending, emptyPending());
        if (changes.configChanged) {
          // A tsconfig change can change the file list: start a new TypeScript server.
          const next = yield* open;
          const previous = yield* Ref.getAndSet(generator, next);
          previous.close();
          return yield* run();
        }
        yield* run({
          changed: [...changes.changed],
          created: [...changes.created],
          deleted: [...changes.deleted],
        });
      }).pipe(
        lock.withPermits(1),
        // A broken file must not stop the watcher: report it and wait for the next change.
        Effect.catch((error) => Console.error(`slayers-effect-graph: ${String(error.cause)}`)),
      );

      // Watch before the first run: a file saved while it runs (or right after it reports) is
      // seen, not lost between the report and the watcher starting.
      const watching = yield* fs.watch(projectRoot, { recursive: true }).pipe(
        Stream.map((event) => ({ ...event, path: path.resolve(projectRoot, event.path) })),
        Stream.filter(
          (event) =>
            !event.path.includes(`${path.sep}node_modules${path.sep}`) &&
            (tsconfigFile.test(event.path) || sourceFile.test(event.path)),
        ),
        Stream.tap((event) =>
          Ref.update(pending, (changes) => {
            if (tsconfigFile.test(event.path)) {
              changes.configChanged = true;
              return changes;
            }
            for (const set of [changes.changed, changes.created, changes.deleted]) {
              set.delete(event.path);
            }
            const set =
              event._tag === 'Remove'
                ? changes.deleted
                : event._tag === 'Create'
                  ? changes.created
                  : changes.changed;
            set.add(event.path);
            return changes;
          }),
        ),
        Stream.debounce(Duration.millis(120)),
        Stream.runForEach(() => flush),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      yield* run().pipe(lock.withPermits(1));
      yield* Fiber.join(watching);
    }, Effect.scoped),
  ),
);

/** Runs `command` on the process arguments. Needs a platform: see `bin.ts`. */
export const run = Command.run(command, { version: '0.1.0' });
