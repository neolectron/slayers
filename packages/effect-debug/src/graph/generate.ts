import { existsSync } from 'node:fs';
import path from 'node:path';
import type { SourceFile } from 'typescript/unstable/ast';
import { API, type Snapshot } from 'typescript/unstable/sync';
import { analyze } from './analyze.ts';
import type { ArchitectureGraph } from './ArchitectureGraph.ts';

export interface GenerateOptions {
  /** Path to the `tsconfig.json` of the project to analyze. Its files are the input. */
  readonly project: string;
  /**
   * Only files under this directory are analyzed. Relative to the `tsconfig.json` directory, which
   * it defaults to: files of linked workspace packages are libraries, not part of the project.
   */
  readonly root?: string;
  /**
   * Globs of files to skip, relative to the `tsconfig.json` directory, added to
   * `defaultExclude`.
   */
  readonly exclude?: ReadonlyArray<string>;
}

/** Tests are never part of the architecture. */
export const defaultExclude: ReadonlyArray<string> = ['**/*.test.*', '**/*.spec.*'];

const sourceExtension = /\.[cm]?tsx?$/;
const declarationExtension = /\.d\.[cm]?ts$/;
const nodeModules = `${path.sep}node_modules${path.sep}`;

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
    const opened = next.getProject(project);
    if (!opened) throw new Error(`TypeScript could not open ${project}`);
    const { program, checker } = opened;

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
    const sourceRoot = path.resolve(projectRoot, options.root ?? '.');
    const sourceFiles = candidates
      .filter((file) => !path.relative(sourceRoot, file).startsWith('..'))
      .flatMap((file): Array<SourceFile> => {
        const sourceFile = program.getSourceFile(file);
        return sourceFile ? [sourceFile] : [];
      });
    return analyze({ checker, sourceFiles, projectRoot });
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
