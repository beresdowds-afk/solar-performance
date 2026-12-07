# LYRA Google Cloud Resource Inventory

Classification of all application and Google Cloud infrastructure resources following mandatory repository inspection (`beresdowds-afk/solar-performance`). Live GCP project resources are discovered non-destructively at runtime via `./deploy_lyra_gcp_infrastructure.sh --inspect` before any Phase 1–3 creation.

---

## Legend
- **Existing (Repo)** — Already implemented and verified in the repository.
- **Reusable** — Existing application module or GCP resource reused directly without duplication.
- **Requiring Modification** — Existing component that needs targeted adaptation for GCP production cutover.
- **Missing** — Genuinely absent from the repository/project and provisioned by `deploy_lyra_gcp_infrastructure.sh` (when explicitly authorized) or follow-up CI/CD.
- **Deferred** — Intentionally excluded from initial deployment until measured workload thresholds justify cost.

---

## 1. Application & Repository Components

| Component | Classification | Location / Identifier | Notes |
| :--- | :--- | :--- | :--- |
| React 19 + Vite 8 Frontend & Express Node 22 Backend | **Existing / Reusable** | `src/`, `server.ts`, `package.json` | Combined SPA + API server listens on `process.env.PORT` (Cloud Run ready). |
| Health, Readiness & Prometheus Endpoints | **Existing / Reusable** | `server.ts` (`/healthz`, `/readyz`, `/metrics`), `server/observability.ts` | Directly compatible with Cloud Run probes and Cloud Monitoring. |
| 14-Manufacturer Registry, Adapters, Fault Engine & Onboarding | **Existing / Reusable** | `server/manufacturers/*`, `server/multiManufacturerRoutes.ts` | Covers DEYE, Victron, Growatt, MUST, Felicity, Solis, SRNE, Huawei, Sungrow, LuxPower, SAKO, Sunpolo, Lithtech, Think Power. |
| Canonical Telemetry Normalizers (Deye, Victron, EMQX) | **Existing / Reusable** | `server/telemetryAdapters.ts` | MQTT and vendor cloud APIs converge on one normalizer pipeline. |
| Per-Device Cloud Poller (`polling_interval_sec`) | **Requiring Modification** | `server/inverterCloudPoller.ts` | Works in-process today; add CLI worker entry flag (`LYRA_WORKER_MODE=inverter_poller`) for Cloud Run Job execution. |
| L2 Remote Dispatch & Physical-State Verification | **Existing / Reusable** | `server/remoteCommandDispatcher.ts` | Distinguishes requested, authorized, transmitted, acknowledged, and physically verified states. |
| SQLite Operational Database (`solar_intelligence.db`) | **Existing / Requiring Modification** | `server/db.ts`, `solar_intelligence.db` | Preserved untouched. Needs dual-mode PostgreSQL 16 repository adapter for staged Cloud SQL cutover. |
| Rate-Limit Buckets (`server/rateLimit.ts`) | **Existing / Reusable** | `server/rateLimit.ts` | SQLite/PostgreSQL-backed initially; optional `REDIS_URL` already supported when Memorystore is justified later. |
| `Dockerfile` & `.dockerignore` | **Missing** | Repo root (follow-up CI/CD PR) | Required to build immutable Node 22 container images into Artifact Registry. |
| `.github/workflows/` OIDC WIF CI/CD Pipeline | **Missing** | `.github/workflows/` (follow-up CI/CD PR) | Authenticates via GitHub OIDC WIF (`refs/heads/main`) without static keys. |

---

## 2. Google Cloud Infrastructure Resources

| Resource | Planned Identifier / Spec | Phase | Classification | Reuse / Gating Rule |
| :--- | :--- | :--- | :--- | :--- |
| **GCP Project & Billing** | Configured via `GCP_PROJECT_ID` / `GCP_PROJECT_NUMBER` | Phase 0 | **Existing (Verify at Runtime)** | Verified via `--inspect`; never assumed. |
| **WIF Pool & GitHub OIDC Provider** | `WIF_POOL_ID`, `WIF_PROVIDER_ID` (`beresdowds-afk/solar-performance`, `refs/heads/main`) | Phase 0 | **Existing / Reusable (Bootstrap Once)** | Inspected & validated; refuses unrestricted `attributeCondition`. |
| **Deployment Service Account** | `DEPLOYMENT_SERVICE_ACCOUNT` | Phase 0 | **Existing / Reusable (Bootstrap Once)** | Impersonated via short-lived WIF token; never used as runtime SA. |
| **Dedicated Application & Worker SAs** | `RUNTIME_SERVICE_ACCOUNT`, `TELEMETRY_SERVICE_ACCOUNT`, `MQTT_SERVICE_ACCOUNT` | Phase 1 | **Missing** (or reused if present) | Strict separation of duties; telemetry SA isolated from L2 dispatch. |
| **Required Google Cloud APIs (15)** | `run`, `sqladmin`, `compute`, `servicenetworking`, `artifactregistry`, `storage`, `secretmanager`, `pubsub`, `cloudscheduler`, `iam`, `iamcredentials`, `sts`, `logging`, `monitoring`, `vpcaccess` | Phase 1 | **Missing / Reusable** | Only missing APIs are enabled. |
| **Artifact Registry Docker Repo** | `lyra-registry` (`europe-west1`, private, `--immutable-tags`) | Phase 1 | **Missing** (or reused if present) | Private repo; CI pushes immutable digests. |
| **Custom VPC, Subnet & PSA Peering** | `lyra-vpc`, `lyra-app-subnet` (`10.250.0.0/20`), `lyra-psa-range` (`10.251.0.0/16`) | Phase 1 | **Missing** (or reused if present) | Private Google Access + `servicenetworking.googleapis.com` peering. |
| **Cloud SQL for PostgreSQL 16** | `lyra-postgres-prod` (`POSTGRES_16`, `db-custom-1-3840`, 20 GB SSD, private IP only, PITR, deletion protection) | Phase 1 | **Missing** (**Separately Gated**) | Requires explicit `--approve-cloudsql`; Public IP disabled; 11 logical schemas; native PG partitioning. |
| **Private Cloud Storage Bucket** | `gs://lyra-production-data` (UBLA + PAP + 90d/365d lifecycle) | Phase 1 | **Missing** (or reused if present) | Prefixes: `raw-telemetry/`, `diagnostic-reports/`, `customer-exports/`, `system-exports/`, `integration-archives/`. |
| **Secret Manager Containers (32)** | 14 core platform/DB/AI/payment/comms + 1 poller DB + 3 EMQX + 14 manufacturer containers | Phase 1 | **Missing** (or reused if present) | Created as **empty metadata containers only** (zero placeholder values); per-secret IAM. |
| **Cloud Run Service** | `lyra-app-prod` (`europe-west1`, `min=0`, `max=10`, Direct VPC egress) | Phase 1 | **Missing** (infra config ready; app deploy excluded) | Script configures existing service infra only; never deploys app code as side effect. |
| **Cloud Logging & Monitoring Metrics** | `lyra_polling_failures`, `lyra_mqtt_ingest_failures`, `lyra_dispatch_audit_events` | Phase 1 | **Missing** | Structured JSON log metrics; zero credential logging. |
| **Pub/Sub Topics (7) & Subscriptions (6)** | `lyra-events-dlq` + `lyra-telemetry-raw`, `lyra-telemetry-normalized`, `lyra-device-status`, `lyra-device-faults`, `lyra-diagnostic-events`, `lyra-dispatch-events` | Phase 2 | **Missing** | 7d retention, exponential backoff, DLQ after 5 attempts, per-topic/sub IAM. |
| **Cloud Run Jobs (2)** | `lyra-poller-job`, `lyra-lifecycle-job` | Phase 2 | **Missing** (requires immutable image digest) | Runs on-demand via Cloud Scheduler; zero idle cost. |
| **Cloud Scheduler Jobs (2)** | `lyra-poller-schedule` (1m OIDC -> respects `polling_interval_sec`), `lyra-lifecycle-schedule` (15m OIDC) | Phase 2 | **Missing** | Authenticated OIDC triggers; avoids 1-job-per-inverter anti-pattern. |
| **External EMQX MQTT Broker** | Separate broker layer (`mqtts://`, TLS, device auth, tenant topic ACLs) | Phase 3 | **Missing** (**Separately Gated**) | Requires `--approve-emqx`; NEVER inside Cloud Run; NEVER auto-provisioned on GKE/GCE. |
| **BigQuery** | Fleet analytical warehouse | Phase 4 | **Deferred** | Defer until cross-tenant analytics/ML exceeds PG16 materialized views. |
| **Memorystore for Redis** | Distributed cache & rate-limit store | Phase 4 | **Deferred** | Defer until measured multi-instance Cloud Run concurrency requires sub-ms cache. |
| **Google Kubernetes Engine (GKE)** | Container orchestration | Phase 4 | **Deferred** | Unnecessary while Cloud Run + Jobs + managed EMQX cover all workloads. |
| **Cloud Spanner** | Global distributed SQL | Phase 4 | **Deferred** | Overkill for initial regional operational database. |
| **Cloud Load Balancer + Cloud Armor** | Global edge WAF/DDoS | Phase 4 | **Deferred** | Assess once public traffic volume and custom multi-region routing justify recurring cost. |
