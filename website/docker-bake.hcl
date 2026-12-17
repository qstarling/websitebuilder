# What the Dockerfile builds, for `docker buildx bake` (RELEASING.md):
#
#   docker buildx bake artifacts           the release's files, into dist/
#   docker buildx bake --load              the three images, for this machine's platform, as pb/pb-api:dev and so on
#
# A release sets VERSION (the tag), COMMIT, SOURCE_DATE_EPOCH (the commit's time), REGISTRY and LATEST, and pushes the
# images for both platforms, with provenance and an SBOM attached.

variable "VERSION" {
  default = "dev"
}

variable "COMMIT" {
  default = ""
}

# Seconds since 1970 of the commit: build dates, archive dates and image layers are set from it.
variable "SOURCE_DATE_EPOCH" {
  default = ""
}

# Images are named <REGISTRY>/pb-api and so on.
variable "REGISTRY" {
  default = "pb"
}

# Whether the images are also tagged latest: a release that is not a pre-release.
variable "LATEST" {
  default = false
}

# The repository's URL, for the images' source label.
variable "SOURCE_URL" {
  default = ""
}

# "gha" on GitHub Actions: the build keeps its cache in the Actions cache. The artifacts target builds every stage
# the images build from, so its cache, with every stage in it, serves them too.
variable "CACHE" {
  default = ""
}

function "cache_from" {
  params = []
  result = CACHE == "" ? [] : ["type=${CACHE},scope=pb"]
}

function "cache_to" {
  params = []
  result = CACHE == "" ? [] : ["type=${CACHE},scope=pb,mode=max"]
}

function "tags" {
  params = [name]
  result = concat(["${REGISTRY}/${name}:${VERSION}"], LATEST ? ["${REGISTRY}/${name}:latest"] : [])
}

group "default" {
  targets = ["pb-api", "pb-assets", "pb-host"]
}

target "_common" {
  context    = "."
  dockerfile = "Dockerfile"
  args = {
    VERSION           = VERSION
    COMMIT            = COMMIT
    # Unset rather than empty, which BuildKit would read as a date.
    SOURCE_DATE_EPOCH = SOURCE_DATE_EPOCH == "" ? null : SOURCE_DATE_EPOCH
  }
}

target "artifacts" {
  inherits   = ["_common"]
  target     = "artifacts"
  output     = ["type=local,dest=dist"]
  # A provenance attestation would be written into dist/ as provenance.json; the release attests its files instead.
  attest     = ["type=provenance,disabled=true"]
  cache-from = cache_from()
  cache-to   = cache_to()
}

target "_image" {
  inherits   = ["_common"]
  cache-from = cache_from()
  labels = {
    "org.opencontainers.image.source"   = SOURCE_URL
    "org.opencontainers.image.version"  = VERSION
    "org.opencontainers.image.revision" = COMMIT
  }
}

target "pb-api" {
  inherits    = ["_image"]
  target      = "pb-api"
  tags        = tags("pb-api")
  description = "pb-api: accounts, projects and their revisions, and the editor"
}

target "pb-assets" {
  inherits    = ["_image"]
  target      = "pb-assets"
  tags        = tags("pb-assets")
  description = "pb-assets: the asset pipeline"
}

target "pb-host" {
  inherits    = ["_image"]
  target      = "pb-host"
  tags        = tags("pb-host")
  description = "pb-host: hosting for published sites, with previews"
}

# The release pushes these: every image for both platforms, with provenance and an SBOM.
group "release" {
  targets = ["pb-api-release", "pb-assets-release", "pb-host-release"]
}

target "_release" {
  platforms = ["linux/amd64", "linux/arm64"]
  attest    = ["type=provenance,mode=max", "type=sbom"]
}

target "pb-api-release" {
  inherits = ["pb-api", "_release"]
}

target "pb-assets-release" {
  inherits = ["pb-assets", "_release"]
}

target "pb-host-release" {
  inherits = ["pb-host", "_release"]
}
