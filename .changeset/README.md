# Changesets

Every pull request that changes what a published package does adds a changeset:

```sh
pnpm changeset
```

Pick the packages, the bump (`patch`, `minor`, `major`) and write one line for the changelog.
`release.yml` turns the pending changesets into a "chore: version packages" pull request; merging
it publishes to npm. See [PUBLISHING.md](../PUBLISHING.md).
