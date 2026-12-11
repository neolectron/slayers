/**
 * The JSON contract between the analyzer and the dashboard. `file` paths are relative to the
 * directory of the analyzed `tsconfig.json`, with `/` separators; `line` is 1-based.
 */

/** Where a node is declared. */
export interface SourceLocation {
  readonly file: string;
  readonly line: number;
}

/** A method of a service. Its `spanName` is the name of the span it opens at runtime. */
export interface ArchitectureMethod extends SourceLocation {
  /** `<Service>.<method>`. */
  readonly id: string;
  readonly name: string;
  /** The literal passed to `Effect.fn(...)` or `Effect.withSpan(...)`, else `<Service>.<method>`. */
  readonly spanName: string;
}

/** A `Context.Service` class. */
export interface ArchitectureService extends SourceLocation {
  /** The class name. */
  readonly id: string;
  readonly name: string;
  /** From the class name suffix: `repository`, `adapter`, `service` or `context`. */
  readonly kind: string;
  /** The service key (`'app/Orders'`), or the class name when none contains a `/`. */
  readonly key: string;
  /** The first directory under the source root. */
  readonly domain: string;
  readonly methods: ReadonlyArray<ArchitectureMethod>;
  /** Names of the services this one yields in its implementation. */
  readonly dependencies: ReadonlyArray<string>;
}

/** An exported `Effect.fn` program in a use-case file. */
export interface ArchitectureUseCase extends SourceLocation {
  /** `usecase:<spanName>`. */
  readonly id: string;
  /** The exported variable name. */
  readonly name: string;
  readonly spanName: string;
  readonly domain: string;
  /** Names of the services it yields. */
  readonly dependencies: ReadonlyArray<string>;
  /** Method ids (`<Service>.<method>`) it calls. */
  readonly calls: ReadonlyArray<string>;
}

/** Anything that opens a span: use cases, service methods and other named `Effect.fn`s. */
export interface ArchitectureProgram extends SourceLocation {
  /** A use case or method id, or `program:<spanName>`. */
  readonly id: string;
  readonly name: string;
  readonly spanName: string;
  readonly domain: string;
  /** `usecase`, a service kind, or the role of its file (see `GenerateOptions.groups`). */
  readonly group: string;
  /** The service that owns it, for methods. */
  readonly owner: string | null;
  readonly dependencies?: ReadonlyArray<string>;
  readonly calls?: ReadonlyArray<string>;
}

/**
 * `requires`: a service yields another one (`from`/`to` are service names).
 * `calls`: a method calls a method of another service (`from`/`to` are method ids).
 */
export interface ArchitectureEdge {
  readonly kind: 'requires' | 'calls';
  readonly from: string;
  readonly to: string;
  readonly sourceService: string;
  readonly targetService: string;
  /** The local helper of the source service the call goes through. */
  readonly via?: string;
}

/** A variable built with `Layer.mergeAll` that provides services. */
export interface ArchitectureLayerRoot extends SourceLocation {
  readonly id: string;
  readonly name: string;
  readonly services: ReadonlyArray<string>;
}

export interface ArchitectureStats {
  readonly services: number;
  readonly methods: number;
  readonly programs: number;
  readonly useCases: number;
  readonly useCaseCalls: number;
  readonly serviceDependencies: number;
  readonly methodCalls: number;
}

export interface ArchitectureGraph {
  readonly generatedAt: string;
  readonly services: ReadonlyArray<ArchitectureService>;
  readonly useCases: ReadonlyArray<ArchitectureUseCase>;
  /** Every known span name, sorted by span name. The dashboard matches runtime spans here. */
  readonly programs: ReadonlyArray<ArchitectureProgram>;
  readonly edges: ReadonlyArray<ArchitectureEdge>;
  readonly layerRoots: ReadonlyArray<ArchitectureLayerRoot>;
  readonly stats: ArchitectureStats;
}
