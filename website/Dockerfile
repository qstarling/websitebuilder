# Builds everything a release ships, in one place (see RELEASING.md and docker-bake.hcl):
#
#   artifacts  pb-api (with pb-load) and pb-assets for Linux and macOS on amd64 and arm64, the pb CLI and pb-host as
#              npm packages, the built editor, and SHA256SUMS: `docker buildx bake artifacts` writes them to dist/
#   pb-api, pb-assets, pb-host
#              the images: distroless, running as a non-root user, with no shell
#
# Go cross-compiles on the machine that builds, and the JavaScript is the same on every platform, so both build
# stages run on $BUILDPLATFORM: images for every platform are built without emulation. Base images are pinned by
# digest; Dependabot proposes updates.

# --- Go: every binary for every platform, once ---------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM golang:1.27.5-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS go-build
# The module's toolchain line names the Go release; fail rather than download another.
ENV GOTOOLCHAIN=local CGO_ENABLED=0
WORKDIR /src/services
COPY services/platform/go.mod services/platform/go.sum platform/
COPY services/asset-pipeline/go.mod services/asset-pipeline/go.sum asset-pipeline/
RUN --mount=type=cache,target=/go/pkg/mod \
    (cd platform && go mod download) && (cd asset-pipeline && go mod download)
COPY services .
# VERSION (a tag, v1.2.3), COMMIT and SOURCE_DATE_EPOCH (the commit's time) come from docker-bake.hcl.
ARG VERSION=dev
ARG COMMIT=
ARG SOURCE_DATE_EPOCH=
# nodynamic: without it the image codecs' purego path links the binary dynamically, which the static images can't run.
# Also an empty /data for the images.
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    set -e; date=${SOURCE_DATE_EPOCH:+$(date -u -d "@$SOURCE_DATE_EPOCH" +%Y-%m-%dT%H:%M:%SZ)}; \
    mkdir -p /data; \
    for platform in linux/amd64 linux/arm64 darwin/amd64 darwin/arm64; do \
      for cmd in platform/cmd/pb-api platform/cmd/pb-load asset-pipeline/cmd/pb-assets; do \
        module=${cmd%%/cmd/*}; \
        info=$(cd "$module" && go list -m)/internal/buildinfo; \
        mkdir -p "/out/${platform%/*}-${platform#*/}"; \
        (cd "$module" && GOOS=${platform%/*} GOARCH=${platform#*/} go build -trimpath -tags nodynamic \
          -ldflags "-s -w -X $info.Version=$VERSION -X $info.Commit=$COMMIT -X $info.Date=$date" \
          -o "/out/${platform%/*}-${platform#*/}/" "./cmd/${cmd##*/}") || exit 1; \
      done; \
    done

# --- JavaScript: the editor, pb-host and the pb CLI, which need Rust for their WebAssembly ----------------------------
FROM --platform=$BUILDPLATFORM rust:1.100.1-slim-bookworm@sha256:e7e97f5b70b6b2ddad4aa07a235d2cf56863618ea254483aebf9e93fbac6f3bc AS rust

FROM --platform=$BUILDPLATFORM node:22.23.5-bookworm@sha256:452a97b71465cc1dfb61eddf8e5f3b6f156bab7de21f37d25d8a61eaccc24844 AS node-build
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 TURBO_TELEMETRY_DISABLED=1
COPY --from=rust /usr/local/rustup /usr/local/rustup
COPY --from=rust /usr/local/cargo /usr/local/cargo
WORKDIR /src
# pnpm's version comes from package.json's packageManager; rustup installs the toolchain, components and wasm32
# target pinned in rust-toolchain.toml. The packages are fetched into this layer, not a cache mount: a layer restored
# from the Actions cache comes without the mount, and the offline install below would find nothing.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml rust-toolchain.toml ./
RUN corepack enable && pnpm fetch && rustup toolchain install
COPY . .
RUN pnpm install --offline --frozen-lockfile
ARG VERSION=dev
ARG COMMIT=
ARG SOURCE_DATE_EPOCH=
# A release (VERSION v1.2.3) numbers the npm packages 1.2.3; scripts/build-info.mjs records it for `version`.
RUN --mount=type=cache,target=/usr/local/cargo/registry --mount=type=cache,target=/src/target \
    case "$VERSION" in v[0-9]*) for app in cli host; do (cd "apps/$app" && npm pkg set "version=${VERSION#v}"); done;; esac && \
    PB_VERSION=$VERSION PB_COMMIT=$COMMIT pnpm exec turbo run build \
      --filter=@portfolio-blog/editor --filter=@portfolio-blog/host --filter=@portfolio-blog/cli

# --- What a release publishes ----------------------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM node-build AS package
COPY --from=go-build /out /out
ARG VERSION=dev
ARG SOURCE_DATE_EPOCH=
# Archives list their files in order, owned by root, dated SOURCE_DATE_EPOCH, so a commit always packs the same bytes.
# The npm packages need nothing installed beside them: pb is bundled into dist/pb.mjs, and pb-host has no
# dependencies.
RUN set -e; v=${VERSION#v}; mkdir /dist /tmp/npm; \
    pack() { tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@${SOURCE_DATE_EPOCH:-0}" -C "$1" -cf - . | gzip -9n > "/dist/$2"; }; \
    for dir in /out/*; do \
      platform=$(basename "$dir" | tr - _); \
      mkdir -p "/tmp/api-$platform" "/tmp/assets-$platform"; \
      cp "$dir/pb-api" "$dir/pb-load" "/tmp/api-$platform/"; cp "$dir/pb-assets" "/tmp/assets-$platform/"; \
      pack "/tmp/api-$platform" "pb-api_${v}_$platform.tar.gz"; pack "/tmp/assets-$platform" "pb-assets_${v}_$platform.tar.gz"; \
    done; \
    pack apps/editor/dist "pb-editor-$v.tar.gz"; \
    (cd apps/cli && npm pkg delete dependencies devDependencies scripts && npm pack --silent --pack-destination /tmp/npm); \
    (cd apps/host && npm pkg delete devDependencies scripts && npm pack --silent --pack-destination /tmp/npm); \
    mv /tmp/npm/portfolio-blog-cli-*.tgz "/dist/pb-cli-$v.tgz"; mv /tmp/npm/portfolio-blog-host-*.tgz "/dist/pb-host-$v.tgz"; \
    cd /dist && sha256sum -- * > SHA256SUMS

FROM scratch AS artifacts
COPY --from=package /dist/ /

# --- Images ---------------------------------------------------------------------------------------------------------
# Each serves on every interface of its container on its usual port, keeps its data in /data (owned by the nonroot
# user, so a new volume mounted there is too), and checks its own health with no shell: compose.yaml's
# service_healthy waits on these checks.

FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab AS pb-api
ARG TARGETOS TARGETARCH
COPY --from=go-build /out/${TARGETOS}-${TARGETARCH}/pb-api /out/${TARGETOS}-${TARGETARCH}/pb-load /usr/local/bin/
COPY --from=go-build --chown=65532:65532 /data /data
# The editor, served at / with -editor-dir.
COPY --from=node-build /src/apps/editor/dist /usr/share/pb/editor
WORKDIR /data
EXPOSE 8791
HEALTHCHECK --interval=10s --timeout=6s --start-period=30s CMD ["/usr/local/bin/pb-api", "health", "-addr", ":8791"]
ENTRYPOINT ["/usr/local/bin/pb-api"]
CMD ["serve", "-addr", ":8791", "-editor-dir", "/usr/share/pb/editor"]

FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab AS pb-assets
ARG TARGETOS TARGETARCH
COPY --from=go-build /out/${TARGETOS}-${TARGETARCH}/pb-assets /usr/local/bin/
COPY --from=go-build --chown=65532:65532 /data /data
WORKDIR /data
EXPOSE 8787
HEALTHCHECK --interval=10s --timeout=6s --start-period=30s CMD ["/usr/local/bin/pb-assets", "health", "-addr", ":8787"]
ENTRYPOINT ["/usr/local/bin/pb-assets"]
CMD ["serve", "-addr", ":8787", "-store", "/data"]

FROM gcr.io/distroless/nodejs22-debian12:nonroot@sha256:13593b7570658e8477de39e2f4a1dd25db2f836d68a0ba771251572d23bb4f8e AS pb-host
COPY --from=node-build /src/apps/host/package.json /usr/lib/pb-host/
COPY --from=node-build /src/apps/host/dist /usr/lib/pb-host/dist
COPY --from=go-build --chown=65532:65532 /data /data
WORKDIR /data
EXPOSE 8790
HEALTHCHECK --interval=10s --timeout=6s --start-period=30s CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:8790/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["/nodejs/bin/node", "/usr/lib/pb-host/dist/bin.js"]
CMD ["serve", "--addr", "0.0.0.0:8790", "--root", "/data"]
