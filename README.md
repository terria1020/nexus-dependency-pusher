# Dependency Pusher

Air-gap dependency staging, bundling, and publishing prototype based on
`dependency-push-design-review.html`.

The intended flow is:

```text
stage -> verify -> pack -> publish
```

`publish` does not download from public registries. It only reads staged
artifacts and `manifest.json`.

## Quick Start

```bash
cd etc/dependency-pusher
```

### 1. Stage On The External Network

npm staging runs `npm ci` once, then harvests original tarballs from npm's
content-addressed cache. If a lockfile entry exists but the current platform did
not cache that tarball, the tool downloads the lockfile `resolved` URL and
verifies `integrity` before staging it.

```bash
node bin/dependency-pusher.js stage \
  --ecosystem npm \
  --project ../../fe \
  --out ./staging/npm
```

Maven staging uses system Maven by default.

```bash
node bin/dependency-pusher.js stage \
  --ecosystem maven \
  --project ../../backend-apps \
  --out ./staging/maven \
  --phase verify
```

If the project must be staged with Maven Wrapper, opt in explicitly.

```bash
node bin/dependency-pusher.js stage \
  --ecosystem maven \
  --project ../../backend-spark \
  --out ./staging/maven \
  --maven-command ./mvnw \
  --goals "clean package -Dmaven.test.skip=true"
```

If `repository/` already exists but `manifest.json` is missing, rebuild only the
manifest and checksums:

```bash
node bin/dependency-pusher.js stage \
  --ecosystem maven \
  --out ./staging/maven \
  --skip-build
```

### 2. Verify

```bash
node bin/dependency-pusher.js verify --staging ./staging/npm
node bin/dependency-pusher.js verify --staging ./staging/maven
```

### 3. Pack For Import

```bash
node bin/dependency-pusher.js pack \
  --staging ./staging/npm \
  --out ./npm-bundle.tar
```

`pack` emits byte progress while the tar file is being written and creates
`<bundle>.sha256`.

### 4. Publish On The Air-Gap Network

Publish from an extracted staging directory:

```bash
NEXUS_USERNAME=admin NEXUS_PASSWORD=... \
node bin/dependency-pusher.js publish \
  --staging ./staging/npm \
  --nexus-url http://nexus:8081 \
  --repo npm-hosted
```

Or publish directly from an imported tar bundle:

```bash
NEXUS_USERNAME=admin NEXUS_PASSWORD=... \
node bin/dependency-pusher.js publish \
  --bundle ./npm-bundle.tar \
  --nexus-url http://nexus:8081 \
  --repo npm-hosted
```

When `--bundle` is used, the tool extracts the tar file, finds the staging root
that contains `manifest.json`, verifies checksums, and then publishes from that
manifest.

`publish` emits upload byte progress for each multipart upload.

## Local UI

```bash
node bin/dependency-pusher.js ui --port 4877
```

Open:

```text
http://localhost:4877
```

The UI exposes the same flow in this order:

```text
Stage -> Verify -> Pack -> Publish
```

Publish supports both input modes:

- `Staging directory`
- `Bundle tar`

The Publish screen accepts Nexus username/password directly. Credentials are
posted to the local server as a one-time job payload and injected into the child
process environment as `NEXUS_USERNAME` and `NEXUS_PASSWORD`.

For Maven Stage, the UI has a `Maven runner` control:

- `System Maven` is the default.
- `Maven Wrapper` runs `./mvnw` from the project root.

## Generated Files

- `manifest.json`: artifact coordinates, file path, package metadata, size,
  SHA-256, and publish status
- `SHA256SUMS`: SHA-256 list for staged files
- `state.json`: publish success state for idempotent reruns
- `*.tar`: portable import bundle
- `*.tar.sha256`: bundle checksum

## Design Notes

- Artifacts are staged as original `.jar`, `.pom`, `.tgz`, and related files.
- Per-artifact zip files are not created.
- Idempotency and retry behavior come from `manifest.json` and `state.json`.
- npm publish never runs `npm pack`.
- Maven publish uploads artifacts listed in the manifest.
- Maven Stage defaults to system `mvn`; use `--maven-command ./mvnw` when the
  internal build will use Maven Wrapper.
