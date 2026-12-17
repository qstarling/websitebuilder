# Releasing

A release is a tag. Pushing `v1.2.3` (or `v1.2.3-rc.1`, a pre-release) runs
[`.github/workflows/release.yml`](../.github/workflows/release.yml), which builds everything from [Dockerfile](Dockerfile)
with [docker-bake.hcl](docker-bake.hcl) and publishes:

| What | Where |
| --- | --- |
| `pb-api_1.2.3_<os>_<arch>.tar.gz` (pb-api and pb-load), `pb-assets_1.2.3_<os>_<arch>.tar.gz`, for linux and darwin on amd64 and arm64 | The GitHub release |
| `pb-cli-1.2.3.tgz` (the `pb` command, bundled into one file) and `pb-host-1.2.3.tgz`: npm packages, `npm install --global ./pb-cli-1.2.3.tgz` | The GitHub release |
| `pb-editor-1.2.3.tar.gz`, the built editor for `pb-api serve -editor-dir` | The GitHub release |
| `SHA256SUMS` | The GitHub release |
| `ghcr.io/qstarling/pb-api`, `pb-assets` and `pb-host`, for linux/amd64 and linux/arm64, tagged `v1.2.3`, and `latest` unless a pre-release | GitHub's container registry |

Every binary and package says what it is: `pb-api version` (`-json` too), `pb-load version`, `pb-assets version`,
`pb-host version`, `pb version`, and each service's `*_build_info` metric.

## Making one

1. Check that CI passed on the commit, `main` usually. Its `packaging` job builds the same Dockerfile and runs the
   images, the packages and [deploy/compose.yaml](deploy/compose.yaml).
2. Optionally, run Actions > Release > Run workflow on the commit, with dry-run: it builds everything for both
   platforms and publishes nothing.
3. Tag it and push the tag:

   ```sh
   git tag -a v1.2.3 -m v1.2.3 && git push origin v1.2.3
   ```

4. The release appears with notes generated from the merged pull requests; edit them to say what operators must do
   (see each service's OPERATIONS.md, Upgrade).

## What is built, and how

- Go cross-compiles every binary on the build machine, with `CGO_ENABLED=0`, `-trimpath`, and the version, commit and
  commit date set with `-ldflags -X` (`internal/buildinfo`; without them a build reports `dev` and Go's own build
  information). The JavaScript is built once. So images for both platforms are built without emulation.
- Archives are packed in name order, owned by root and dated from the commit (`SOURCE_DATE_EPOCH`), so an archive
  changes only when what it holds does.
- The images are [distroless](https://github.com/GoogleContainerTools/distroless): no shell or package manager, a
  non-root user (65532), and a health check run by the service's own `health` command. Base images are pinned by
  digest, and Dependabot proposes updates.
- BuildKit attaches an SBOM and a provenance attestation (mode max) to each image.

Build it yourself, with Docker and Buildx:

```sh
docker buildx bake artifacts     # the release files, into dist/
docker buildx bake --load        # the images for this machine, as pb/pb-api:dev and so on
VERSION=v1.2.3 docker buildx bake --print release
```

## Checking a release

Each file and image has a build provenance attestation signed through GitHub's OIDC (Sigstore), saying it was built
by this repository's release workflow from the tagged commit. With the GitHub CLI:

```sh
sha256sum --check --ignore-missing SHA256SUMS
gh attestation verify pb-api_1.2.3_linux_amd64.tar.gz --repo qstarling/websitebuilder
gh attestation verify oci://ghcr.io/qstarling/pb-api:v1.2.3 --repo qstarling/websitebuilder
```

Without it, [cosign](https://github.com/sigstore/cosign) checks the image's attestation:

```sh
cosign verify-attestation --type slsaprovenance1 \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github.com/qstarling/websitebuilder/.github/workflows/release.yml@refs/tags/v' \
  ghcr.io/qstarling/pb-api:v1.2.3
```

`docker buildx imagetools inspect ghcr.io/qstarling/pb-api:v1.2.3 --format '{{ json .SBOM }}'` prints the image's SBOM.
