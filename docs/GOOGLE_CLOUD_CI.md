# Google Cloud build foundations

These files prepare builds, not a hosted service. No cloud resources, triggers,
IAM grants or deployments are created by adding them. The default local application remains
account-free and loopback-only, and refuses `CHAUKAS_ENV=production` in local mode.
Do not expose a port, tunnel/proxy the server, rewrite Host/Origin, or bind it to
`0.0.0.0` to make a container reachable. Ordinary Docker `-p` publishing does not
make the current loopback listener reachable and is not a supported launch path.
The explicit authenticated `cloud-run` target and separately approved PostgreSQL
validation job are documented in [Cloud Run pilot](CLOUD_RUN.md). They do not
change the trusted-main/manual-approval publishing boundary below.

## What is built

`Dockerfile` pins Node 24.18.0 / Debian Bookworm slim by multi-platform digest and
installs the lockfile with `npm ci`. The Dockerfile frontend is independently
pinned to 1.3.1 by registry-verified digest: `RUN --network` requires frontend
1.3 or newer, regardless of the Docker builder's bundled frontend version.
Dependencies are installed inside Linux;
host `node_modules` is never copied. ONNX uses bundled CPU binaries with
`ONNXRUNTIME_NODE_INSTALL_CUDA=skip`, so installation does not download CUDA.
Package/base-image retrieval requires network access. Neither installation nor
any build step downloads embedding weights or needs application credentials.
All lockfile tarballs use credential-free HTTPS `registry.npmjs.org` URLs.
The builder needs public npm access, not an Azure feed or a host `.npmrc`.

The `ci` stage runs typecheck and the offline regression suite with Docker
`RUN --network=none`. Tests can use loopback and synthetic temporary SQLite
stores, but cannot call Google, MaintainX, model hosts or metadata endpoints.
The final `runtime` stage contains production dependencies, application/client
source and one smoke script, not tests or development tools. `tsx` is a runtime
dependency because the existing entry point runs TypeScript directly.
It runs as user `node` (UID/GID 1000), with the original startup/access checks.

Both build contexts are explicit source allowlists. `.dockerignore` excludes
everything else from Docker; `.gcloudignore` does the same for local
`gcloud builds submit` uploads, including `.git`, `.env*`, `secrets.env*`,
databases/WAL/SHM, caches/models, recordings, traces, PDFs and other local data.
Cloud Build GitHub-connected source checkout does not use `.gcloudignore` to
redact Git history: never commit private data, and select only this repository
as source. New required source file types must be deliberately allowlisted.

With a running Linux-capable Docker daemon and BuildKit:

```bash
DOCKER_BUILDKIT=1 docker build --target ci -t chaukas-ci .
DOCKER_BUILDKIT=1 docker build --target runtime -t chaukas-runtime .
docker run --rm --network=none --read-only \
  --tmpfs=/tmp:rw,noexec,nosuid,size=64m --cap-drop=ALL \
  --security-opt=no-new-privileges chaukas-runtime \
  node --disable-warning=ExperimentalWarning --import tsx scripts/container-smoke.mjs
```

The smoke check loads built-in SQLite and the Transformers/native ONNX binding,
serves the real client over container-internal loopback with an ephemeral
synthetic development database, and checks that voice/document sharing stay off.
It never invokes `npm start`, downloads weights or calls a model/vendor.
It is not a BGE-M3 inference, production-startup or hosted-access acceptance test.
No ports or host directories are mounted. Cloud Build uses these same checks
before accepting CI or publishing a release image.

## Cloud-side setup (operator handoff)

The authenticated operator must choose the billing/credits project, region and
Artifact Registry Docker repository, enable required build/registry/logging APIs,
connect the GitHub repository, and configure triggers. None are configured here.

| Trigger | Repository config | Identity and boundary |
|---|---|---|
| PR checks | `cloudbuild.ci.yaml` | Dedicated unprivileged build service account; Cloud Logging writer and only necessary source/build-storage access. No Artifact Registry writer, Secret Manager access, Vertex/model permissions, VM/deploy permissions or application credentials. Target base branch `^main$`; set `COMMENTS_ENABLED_FOR_EXTERNAL_CONTRIBUTORS_ONLY` so trusted owner/collaborator PRs run automatically while external PRs require maintainer authorization. Configure the resulting check in branch protection. |
| Main image release | `cloudbuild.release.yaml` | Separate push trigger matching exactly `^main$`, approval required in the trigger, with chosen `_REGION` and `_REPOSITORY`. Dedicated identity with writer on only the chosen Artifact Registry repository, logging and necessary source/build-storage access; no application, secret or deployment permissions. |

Both configurations use `logging: LEGACY` to retain logs in Cloud Logging and
the explicit private GCS bucket `gs://chaukas-ci-logs-$PROJECT_NUMBER`.
`PROJECT_NUMBER` is a built-in substitution; no log-bucket trigger substitution
is needed. The operator must create that bucket in the chosen build region,
with uniform bucket-level access and public access prevention, before submitting.
Grant each build identity `roles/logging.logWriter` on the build project,
`roles/storage.objectViewer` on its source-staging bucket, and
`roles/storage.objectUser` plus `roles/storage.legacyBucketReader` on only this
log bucket. The former permits log-object updates/composition and cleanup;
create/read-only object roles did not permit log finalization in Linux validation.
The latter permits bucket metadata preflight as well as bucket/object listing
and related read metadata; object access alone did not pass the bucket check.
Do not grant project-wide storage access or bucket administration.
Keep logs private and configure an appropriate lifecycle; do not apply a
retention lock that prevents Cloud Build log writes. Preserve the build ID,
source archive generation/checksum and raw logs when diagnosing failures.
CI still needs no registry writer; only release needs repository-scoped
`roles/artifactregistry.writer`.
Do not enable `--include-logs-with-status` under these minimum roles: embedding
raw logs in GitHub additionally requires log-viewer access on the trigger
identity. Keep raw logs private; GitHub can still link to build/check results.

Do not use the default broadly privileged Compute/Cloud Build service account.
Use a separate CI project for untrusted PRs if shared-project metadata/resources
cannot be adequately isolated. Build configuration and Dockerfiles are executable
code: a contributor can change guards, so the YAML main-branch check is only an
accident guard, not authorization. Protect main, trigger/IAM editing, connection
administration and the build service accounts; approve only reviewed source.
Do not give PR contributors release-trigger execution or `actAs` on the release
identity. Build approvers must be explicitly assigned; the approval requirement
is a trigger setting and cannot be enforced by this build YAML.

CI does not publish images. Release reruns checks, builds and smokes the runtime,
then publishes a full-commit-SHA tag to
`REGION-docker.pkg.dev/PROJECT/REPOSITORY/chaukas:COMMIT_SHA`.
Configure repository tag immutability and retain the resolved image digest for
promotion/rollback; deployment must reference the digest, not a moving tag.
Manual source uploads do not establish trusted-main provenance and are not the
release path. Cloud Build's build results must confirm Linux/native smoke
success before the image is treated as usable. Match the VM CPU architecture
to the image platform; the multi-platform base alone does not publish a
multi-platform application manifest.

## Deployment is intentionally blocked

The target VM, region, machine/CPU size, private access design and operating
identity are not yet selected. No VM, firewall, ingress, SSH, deployment script
or deployment IAM is specified. Image-publication approval does not authorize
service exposure, data transfer, model calls or production deployment.

Before any deployment, agree and validate deployment access controls without
bypassing current runtime restrictions. Also select a persistent local filesystem
for one process owning SQLite, define WAL-aware backup/restore and rollback,
and arrange explicit plant/site onboarding with no copied live databases.
Mount the whole database directory at `/data`, writable by UID/GID 1000;
do not mount only the `.db` file or separate its WAL/SHM siblings. Do not share
this database between replicas.

Prepare BGE-M3 only in a separately authorized provisioning step with the
explicit command `npm run embedding-setup -- bge-m3` from a dependency-equipped
source checkout, setting `RAG_LOCAL_MODEL_DIR` to the chosen external model
directory. The bare command currently defaults to e5-small and is not correct
for this runtime. Preserve its revision/checksum manifest and mount the model
root at `/models` read-only. Models, databases and credentials must never be
baked into the image. Configure `PLANT_TENANT`/`PLANT_SITE`, any separately
approved backend identity and excerpt-sharing consent outside the build.

Finally verify BGE-M3 CPU inference on the chosen Linux machine, persistence
across restart, graceful shutdown, backup restore, memory/latency, permitted
browser/microphone access and all existing local-access/confirmation gates.
Current CI/smoke checks do not prove these deployment prerequisites. No service
has been deployed by this preparation.
