/**
 * The JSON contract between the analyzer and the dashboard, read from the TypeScript checker.
 * Services are named by their key (`'app/Orders'`): the key the running app knows them by, so the
 * dashboard joins this graph with the layers it saw built and the spans it received. `file` paths
 * are relative to the directory of the analyzed `tsconfig.json`, with `/` separators; `line` is
 * 1-based.
 */

/** Where a node is declared. */
export interface SourceLocation {
  readonly file: string;
  readonly line: number;
}

/** A method of a service: a property of its shape that returns an `Effect`. */
export interface ArchitectureMethod extends SourceLocation {
  /** `<service key>#<method>`. */
  readonly id: string;
  readonly name: string;
  /** The literal given to `Effect.fn(…)` or `Effect.withSpan(…)` in its implementation, if any. */
  readonly spanName: string | null;
  /** Ids of the methods and programs it calls, through local helpers included. */
  readonly calls: ReadonlyArray<string>;
}

/** A `Context.Service` class of the project. */
export interface ArchitectureService extends SourceLocation {
  /** The service key, from the literal type of its `key`. */
  readonly key: string;
  /** The class name. */
  readonly name: string;
  readonly methods: ReadonlyArray<ArchitectureMethod>;
  /** Keys of the services its layers require, from their `Layer<_, _, RIn>` type. */
  readonly requires: ReadonlyArray<string>;
  /** Ids of the layers that provide it. */
  readonly layers: ReadonlyArray<string>;
}

/** A top-level `Effect`, or function returning one, that is no service method. */
export interface ArchitectureProgram extends SourceLocation {
  /** `<file>#<name>`. */
  readonly id: string;
  readonly name: string;
  readonly spanName: string | null;
  readonly exported: boolean;
  /** Keys of the services it requires, from its `Effect<_, _, R>` type. */
  readonly requires: ReadonlyArray<string>;
  /** Ids of the methods and programs it calls. */
  readonly calls: ReadonlyArray<string>;
}

/** A declaration typed `Layer<ROut, E, RIn>`. */
export interface ArchitectureLayer extends SourceLocation {
  /** `<Class>.<property>` for a static property, else the variable name. */
  readonly id: string;
  /** Keys of the services it provides (ROut). */
  readonly provides: ReadonlyArray<string>;
  /** Keys of the services it requires (RIn). */
  readonly requires: ReadonlyArray<string>;
  /** Its error types (E), as TypeScript prints them. */
  readonly errors: ReadonlyArray<string>;
  /** Ids of the layers it is built from. */
  readonly uses: ReadonlyArray<string>;
}

export interface ArchitectureStats {
  readonly services: number;
  readonly methods: number;
  readonly programs: number;
  readonly layers: number;
  readonly calls: number;
}

export interface ArchitectureGraph {
  readonly version: 2;
  readonly generatedAt: string;
  readonly services: ReadonlyArray<ArchitectureService>;
  readonly programs: ReadonlyArray<ArchitectureProgram>;
  readonly layers: ReadonlyArray<ArchitectureLayer>;
  readonly stats: ArchitectureStats;
}
