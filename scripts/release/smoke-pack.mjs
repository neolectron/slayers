// Pack smoke test: proves a package's tarball works for a consumer BEFORE it is published.
//
//   node scripts/release/smoke-pack.mjs packages/policy   (one package)
//   pnpm release:smoke                                    (every package)
//
// 1. `pnpm pack` (prepack builds; pnpm applies publishConfig to the packed manifest);
// 2. checks every exported and bin target of the SHIPPED manifest is in the tarball, and that no
//    test file ships;
// 3. installs the tarball and its peer dependencies with npm in a clean directory outside the
//    repository, so workspace links cannot hide a missing file or dependency;
// 4. imports every export by its package specifier, and typechecks an import of each one against
//    the shipped declarations, with NodeNext resolution.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const packageDirectory = resolve(process.argv[2] ?? '.');
const source = JSON.parse(readFileSync(join(packageDirectory, 'package.json'), 'utf8'));

/** The exact versions the workspace builds and tests with, from the pnpm catalog. */
const catalog = Object.fromEntries(
  [
    ...readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8').matchAll(
      /^  '?([@\w/.-]+)'?: (.+)$/gm,
    ),
  ].map(([, name, version]) => [name, version.trim()]),
);

const run = (command, args, cwd) =>
  execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const workdir = mkdtempSync(join(tmpdir(), 'slayers-smoke-'));
const failures = [];
try {
  // 1. pack. Lifecycle output precedes the JSON payload on stdout.
  const packed = run('pnpm', ['pack', '--json', '--pack-destination', workdir], packageDirectory);
  const { filename, files } = JSON.parse(packed.slice(packed.indexOf('\n{') + 1));
  const shippedFiles = new Set(files.map((file) => file.path));
  const extracted = join(workdir, 'extracted');
  mkdirSync(extracted);
  run('tar', ['-xzf', filename, '-C', extracted, '--strip-components=1'], workdir);
  const shipped = JSON.parse(readFileSync(join(extracted, 'package.json'), 'utf8'));

  // 2. contents.
  const targets = [
    ...Object.values(shipped.exports ?? {}).flatMap((target) =>
      typeof target === 'string' ? [target] : Object.values(target),
    ),
    ...Object.values(shipped.bin ?? {}),
  ];
  for (const target of targets) {
    if (!target.startsWith('./dist/')) failures.push(`shipped target ${target} is not built`);
    if (!shippedFiles.has(target.slice(2))) failures.push(`shipped target ${target} is missing`);
  }
  for (const file of shippedFiles)
    if (/\.test\.[cm]?[jt]s$/.test(file)) failures.push(`test file ${file} ships`);
  for (const file of ['LICENSE', 'README.md'])
    if (!shippedFiles.has(file)) failures.push(`${file} does not ship`);

  // 3. clean consumer: the tarball and its required peer dependencies at the workspace's versions.
  const consumer = join(workdir, 'consumer');
  mkdirSync(consumer);
  const optional = new Set(
    Object.entries(shipped.peerDependenciesMeta ?? {})
      .filter(([, meta]) => meta.optional)
      .map(([name]) => name),
  );
  const peers = Object.keys(shipped.peerDependencies ?? {});
  const versionOf = (name) => catalog[name] ?? shipped.peerDependencies[name];
  writeFileSync(
    join(consumer, 'package.json'),
    JSON.stringify({
      name: 'slayers-smoke-consumer',
      private: true,
      type: 'module',
      dependencies: {
        [shipped.name]: `file:${filename}`,
        ...Object.fromEntries(
          peers.filter((name) => !optional.has(name)).map((name) => [name, versionOf(name)]),
        ),
      },
    }),
  );
  const npmInstall = (...packages) =>
    run(
      'npm',
      [
        'install',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--package-lock=false',
        ...packages,
      ],
      consumer,
    );
  npmInstall();

  // 4. runtime imports, by package specifier: without the optional peers, an export may only fail
  // for want of one of them; with them, every export imports.
  const specifiers = Object.keys(shipped.exports).map((subpath) =>
    subpath === '.' ? shipped.name : `${shipped.name}/${subpath.slice(2)}`,
  );
  const importFails = (specifier) => {
    writeFileSync(join(consumer, 'import.mjs'), `await import(${JSON.stringify(specifier)});`);
    try {
      run(process.execPath, ['import.mjs'], consumer);
      return undefined;
    } catch (error) {
      return String(error.stderr);
    }
  };
  const needOptional = [];
  for (const specifier of specifiers) {
    const error = importFails(specifier);
    if (error === undefined) continue;
    const missing = /Cannot find (?:package|module) '([^']+)'/.exec(error)?.[1];
    const peer = [...optional].find((name) => missing === name || missing?.startsWith(`${name}/`));
    if (peer === undefined)
      failures.push(`import ${specifier}: ${error.trim().split('\n').slice(0, 5).join(' ')}`);
    else needOptional.push(`${specifier} needs ${peer}`);
  }
  if (optional.size > 0) {
    npmInstall(...[...optional].map((name) => `${name}@${versionOf(name)}`));
    for (const specifier of specifiers) {
      const error = importFails(specifier);
      if (error !== undefined)
        failures.push(
          `import ${specifier} with optional peers: ${error.trim().split('\n').slice(0, 5).join(' ')}`,
        );
    }
  }

  // Declarations, with every peer installed.
  writeFileSync(
    join(consumer, 'imports.ts'),
    specifiers
      .map(
        (specifier, index) =>
          `import * as m${index} from ${JSON.stringify(specifier)};\nvoid m${index};`,
      )
      .join('\n'),
  );
  writeFileSync(
    join(consumer, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        target: 'ES2022',
        strict: true,
        noEmit: true,
        types: [],
      },
      files: ['imports.ts'],
    }),
  );
  try {
    run(join(root, 'node_modules/.bin/tsc'), ['-p', join(consumer, 'tsconfig.json')], consumer);
  } catch (error) {
    failures.push(`declarations: ${String(error.stdout).trim().split('\n').slice(0, 5).join(' ')}`);
  }

  if (failures.length > 0) {
    console.error(`smoke-pack(${shipped.name}) failed:`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
  } else {
    console.log(
      `smoke-pack(${shipped.name}@${shipped.version}): ${shippedFiles.size} files, ${specifiers.length} exports import and typecheck in a clean consumer${needOptional.length > 0 ? ` (${needOptional.join(', ')})` : ''}`,
    );
  }
} finally {
  if (existsSync(workdir)) rmSync(workdir, { recursive: true, force: true });
}
