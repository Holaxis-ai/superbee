# Releasing browser-local

`@superbee/browser-local` has no release process of its own. It ships with every other public
package at one version from one `v<version>` tag: `.github/workflows/release.yml` builds and packs
it once from `main`, proves it, and publishes it through npm trusted publishing after Core and
Server and before the CLI library. Prereleases go to `next`; stable versions are staged for a
maintainer's `npm stage approve`. See [Releases in the maintainers' guide](../../docs/maintainers.md#releases)
for the version command, the maintainer's npm settings and fix-forward rollback.

Its exact `@superbee/core` dependency always names the version released with it. A consumer pins
browser-local and Core at that same version; do not override the peer graph or install local
tarball paths.
