# Publishing

The four packages under `packages/` publish to npm as `@slayers/*`, each with its own version,
through [Changesets](https://github.com/changesets/changesets). `examples/` is private and never
published.

## Every change

A pull request that changes what a published package does adds a changeset:

```sh
pnpm changeset
```

Pick the packages and the bump. While a package is `0.x`, a breaking change is a `minor`.

## Releasing

Nothing to run by hand. On every push to `main`, [`release.yml`](.github/workflows/release.yml):

1. runs `pnpm check` and `pnpm release:smoke`;
2. with changesets pending, opens or updates the **chore: version packages** pull request: new
   versions, `CHANGELOG.md` per package, changesets consumed;
3. with none pending (you just merged that pull request), publishes every package version npm does
   not have yet, with provenance, then pushes a `@slayers/<name>@<version>` tag and a GitHub
   release for each.

So releasing is: review and merge the version pull request.

## Checks

| Command                          | What it proves                                                                                                                                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm release:check`             | Every manifest is publishable: license, repository, `publishConfig` (public, provenance, exports into `dist`), `prepack`, a `LICENSE` identical to the root one. Part of `pnpm check`.                             |
| `pnpm release:smoke`             | Packs every package as npm would, then installs the tarball with its peers in a clean npm project outside the repository: every export imports on Node and typechecks against the shipped declarations (NodeNext). |
| `pnpm test:effect-floor 4.0.0 …` | Typechecks and tests packages at the lowest `effect` their peer range accepts (CI job `effect-floor`). Rewrites the catalog and lockfile: run it on a throwaway checkout.                                          |

## One-time setup

1. **npm scope.** The `@slayers` scope already exists on the registry, with no public package.
   Check you own it (`npm org ls slayers` once logged in, or npmjs.com → your organizations). If
   it isn't yours, rename the packages before anything else: a published name can't be moved.
2. **First publish.** Trusted publishing can only be configured on a package that exists, so the
   first one uses a token: add an `NPM_TOKEN` Actions secret (granular token, read and write on
   `@slayers/*`, allowed to bypass 2FA), then merge the version pull request. Publish from CI
   only: `publishConfig.provenance` needs its OIDC token to sign.
3. **Trusted publishing.** On npmjs.com, for each of the four packages: Settings → Trusted
   publisher → GitHub Actions, repository `neolectron/slayers`, workflow `release.yml`. Then
   delete the `NPM_TOKEN` secret: the workflow's OIDC token authenticates the publish.
4. **Optional:**
   - `CHANGESETS_TOKEN` Actions secret (fine-grained token on this repository, Contents and Pull
     requests: read and write). A pull request opened with the default token does not trigger
     CI, so without it the version pull request shows no checks.
   - Install the [pkg.pr.new](https://github.com/apps/pkg-pr-new) app: every pull request then
     gets installable preview packages (CI job `preview`).
   - Settings → Actions → General: "Allow GitHub Actions to create and approve pull requests"
     must be on for the version pull request.

## After a release

From an empty directory outside the repository:

```sh
npm view @slayers/policy version
npm init -y && npm install @slayers/policy effect
node --input-type=module -e "import * as Policy from '@slayers/policy'; console.log(Object.keys(Policy))"
```
