import { existsSync } from 'node:fs';
import path from 'node:path';
import type { SourceFile } from 'typescript/unstable/ast';
import { API, type Snapshot } from 'typescript/unstable/sync';
import { analyze, defaultConventions } from './analyze.ts';
import type { ArchitectureGraph } from './ArchitectureGraph.ts';

export interface GenerateOptions {
  /** Path to the `tsconfig.json` of the project to analyze. Its files are the input. */
  readonly project: string;
  /**
   * Only files under this directory are analyzed, and its first-level subdirectories name the
   * domains. Relative to the `tsconfig.json` directory. Defaults to the deepest directory that
   * contains every analyzed file.
   */
  readonly root?: string;
  /**
   * Globs of files to skip, relative to the `tsconfig.json` directory, added to
   * `defaultExclude`.
   */
  readonly exclude?: ReadonlyArray<string>;
  /** File name suffix → program group, merged over `defaultConventions.groups`. */
  readonly groups?: Readonly<Record<string, string>>;
  /** Service class name suffix → service kind, merged over `defaultConventions.kinds`. */
  readonly kinds?: Readonly<Record<string, string>>;
}

/** Tests are never part of the architecture. */
export const defaultExclude: ReadonlyArray<string> = ['**/*.test.*', '**/*.spec.*'];

const sourceExtension = /\.[cm]?tsx?$/;
const declarationExtension = /\.d\.[cm]?ts$/;
const nodeModules = `${path.sep}node_modules${path.sep}`;

const commonDirectory = (files: ReadonlyArray<string>) => {
  const [first, ...rest] = files.map((file) => path.dirname(file).split(path.sep));
  if (!first) return undefined;
  let length = first.length;
  for (const segments of rest) {
    let index = 0;
    while (index < length && segments[index] === first[index]) index++;
    length = index;
  }
  return first.slice(0, length).join(path.sep) || path.sep;
};

/** Absolute paths of the files that changed since the previous run. */
export interface FileChanges {
  readonly changed?: ReadonlyArray<string>;
  readonly created?: ReadonlyArray<string>;
  readonly deleted?: ReadonlyArray<string>;
}

/** A generator keeps the TypeScript server running between runs, for `--watch`. */
export interface Generator extends Disposable {
  /**
   * Analyzes the project. Without `changes`, a later run re-reads every known file, but only
   * sees files created since the first run when they are listed in `changes.created`.
   */
  readonly generate: (changes?: FileChanges) => ArchitectureGraph;
  readonly close: () => void;
}

export const createGenerator = (options: GenerateOptions): Generator => {
  const project = path.resolve(options.project);
  if (!existsSync(project)) throw new Error(`No such tsconfig: ${project}`);
  const projectRoot = path.dirname(project);
  const exclude = [...defaultExclude, ...(options.exclude ?? [])];
  const conventions = {
    groups: { ...defaultConventions.groups, ...options.groups },
    kinds: { ...defaultConventions.kinds, ...options.kinds },
  };
  const api = new API({ cwd: projectRoot });
  let snapshot: Snapshot | undefined;

  const generate = (changes?: FileChanges) => {
    const next = api.updateSnapshot(
      snapshot
        ? {
            fileChanges: changes
              ? {
                  changed: [...(changes.changed ?? [])],
                  created: [...(changes.created ?? [])],
                  deleted: [...(changes.deleted ?? [])],
                }
              : { invalidateAll: true },
          }
        : { openProjects: [project] },
    );
    snapshot?.dispose();
    snapshot = next;
    const program = next.getProject(project)?.program;
    if (!program) throw new Error(`TypeScript could not open ${project}`);

    const candidates = program
      .getSourceFileNames()
      .map((file) => path.resolve(file))
      .filter(
        (file) =>
          sourceExtension.test(file) &&
          !declarationExtension.test(file) &&
          !file.includes(nodeModules) &&
          !exclude.some((pattern) => path.matchesGlob(path.relative(projectRoot, file), pattern)),
      );
    const sourceRoot = options.root
      ? path.resolve(projectRoot, options.root)
      : (commonDirectory(candidates) ?? projectRoot);
    const sourceFiles = candidates
      .filter((file) => !path.relative(sourceRoot, file).startsWith('..'))
      .flatMap((file): Array<SourceFile> => {
        const sourceFile = program.getSourceFile(file);
        return sourceFile ? [sourceFile] : [];
      });
    return analyze({ sourceFiles, projectRoot, sourceRoot, conventions });
  };

  const close = () => {
    snapshot?.dispose();
    snapshot = undefined;
    api.close();
  };

  return { generate, close, [Symbol.dispose]: close };
};

/** Analyzes the project once. Starts and stops a TypeScript server (`tsgo`). */
export const generate = (options: GenerateOptions): ArchitectureGraph => {
  const generator = createGenerator(options);
  try {
    return generator.generate();
  } finally {
    generator.close();
  }
};
