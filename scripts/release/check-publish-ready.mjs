// Release preflight: every package under packages/ is publishable as-is. Runs in CI and before a
// release; it reads manifests only, so it is fast and needs no build.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const license = readFileSync(join(root, 'LICENSE'), 'utf8');
const required = [
  'name',
  'version',
  'description',
  'license',
  'repository',
  'homepage',
  'bugs',
  'keywords',
  'files',
  'exports',
  'publishConfig',
  'engines',
  'peerDependencies',
];
const failures = [];
const directories = readdirSync(join(root, 'packages'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join(root, 'packages', entry.name));

for (const directory of directories) {
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  const fail = (message) => failures.push(`${manifest.name}: ${message}`);
  if (manifest.private === true) fail('is private');
  if (!manifest.name.startsWith('@slayers/')) fail('is not in the @slayers scope');
  for (const key of required) if (manifest[key] == null) fail(`missing ${key}`);
  if (manifest.license !== 'MIT') fail('license must be MIT');
  if (manifest.repository?.url !== 'git+https://github.com/neolectron/slayers.git')
    fail('repository.url must be git+https://github.com/neolectron/slayers.git');
  if (!existsSync(join(directory, 'README.md'))) fail('missing README.md');
  if (!existsSync(join(directory, 'LICENSE'))) fail('missing LICENSE');
  else if (readFileSync(join(directory, 'LICENSE'), 'utf8') !== license)
    fail('LICENSE differs from the root LICENSE');
  if (manifest.publishConfig?.access !== 'public') fail('publishConfig.access must be public');
  if (manifest.publishConfig?.provenance !== true) fail('publishConfig.provenance must be true');
  if (manifest.scripts?.prepack !== 'pnpm run build') fail('prepack must be `pnpm run build`');
  // Workspace exports point at sources; the published ones must point at the build.
  for (const [subpath, target] of Object.entries(manifest.publishConfig?.exports ?? {})) {
    if (!(subpath in manifest.exports)) fail(`publishConfig.exports ${subpath} is not exported`);
    for (const file of Object.values(target))
      if (!file.startsWith('./dist/')) fail(`publishConfig.exports ${subpath} must point in dist`);
  }
  for (const subpath of Object.keys(manifest.exports))
    if (!(subpath in (manifest.publishConfig?.exports ?? {})))
      fail(`export ${subpath} has no publishConfig.exports entry: it would ship as TypeScript`);
  for (const [dependency, range] of Object.entries(manifest.peerDependencies ?? {}))
    if (range.startsWith('workspace:') || range.startsWith('catalog:'))
      fail(`peerDependencies.${dependency} must be a semver range`);
}

if (failures.length > 0) {
  console.error('release preflight failed:');
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exitCode = 1;
} else {
  console.log(`release preflight: ${directories.length} packages publishable`);
}
