# LYRA Solar Performance Intelligence — Google Cloud Infrastructure Architecture

**Target Repository:** `beresdowds-afk/solar-performance`  
**Production Branch Trust Restriction:** `refs/heads/main`  
**Planning Region:** `europe-west1` (verified against target GCP project prior to execution)  
**Authentication Model:** Workload Identity Federation (GitHub OIDC) + Short-Lived Service-Account Impersonation (zero long-lived JSON keys)

---

## 1. Mandatory Repository Inspection Report

Before authoring `deploy_lyra_gcp_infrastructure.sh`, the entire repository workspace was inspected directly from source files.

### 1.1 Existing Application & Backend Capabilities (Verified in Code)
| Subsystem | Inspected Source Files | Verified State |
| :--- | :--- | :--- |
| **React / Vite Frontend** | `src/`, `index.html`, `vite.config.ts`, `package.json` | React 19 + Vite 8 + Tailwind CSS 4 SPA compiled to `dist/` via `npm run build` and served directly by Express in production. |
| **Express / Node.js Backend** | `server.ts`, `server/*.ts`, `package.json` | Node 22 ESM TypeScript server (`NODE_ENV=production node --experimental-strip-types server.ts`) listening on `Number(process.env.PORT \|\| 3000)` — directly compatible with Cloud Run's injected `PORT=8080`. |
| **Health, Readiness & Metrics** | `server.ts` (`/healthz`, `/readyz`, `/metrics`), `server/observability.ts` | Live endpoints already implemented for Cloud Run startup/liveness probes (`/healthz`), readiness (`/readyz`), and Bearer-protected Prometheus metrics (`/metrics`). |
| **Database & Persistence** | `server/db.ts`, `solar_intelligence.db` (+ `-wal`/`-shm`) | Built-in `node:sqlite` single-file SQLite database (WAL mode, schema migrations `001`–`007`, 75 tables). No ORM; direct parameterized SQL queries across `server/`. |
| **14-Manufacturer Framework** | `server/manufacturers/registry.ts`, `adapterFramework.ts`, `vendorAuth.ts`, `faultEngine.ts`, `server/multiManufacturerRoutes.ts` | Full registry, capability contracts, encrypted vendor credential storage, fault-code interpretation, and 11-step Wi-Fi inverter registration covering all 14 brands: **DEYE, Victron Energy, Growatt, MUST, Felicity Solar, Solis, SRNE, Huawei, Sungrow, LuxPower, SAKO Solar, Sunpolo, Lithtech, Think Power**. |
| **Telemetry Normalizers & Ingest** | `server/telemetryAdapters.ts`, `server.ts` (`POST /api/telemetry/ingest`) | Existing payload normalizers for **Deye Cloud**, **Victron VRM**, and **EMQX MQTT JSON**, plus canonical ingestion with ACL and quality validation. |
| **Background Cloud Polling** | `server/inverterCloudPoller.ts`, `server/db.ts` (`telemetry_integrations.polling_interval_sec`) | Live poller honoring per-device `polling_interval_sec` (validated `15`–`3600` seconds) with backoff and health tracking. Currently runs in-process inside `server.ts`. |
| **EMQX MQTT Client** | `server/mqttBrokerClient.ts`, `package.json` (`mqtt` v5.17.0) | Live MQTT client connecting to external `MQTT_BROKER_URL` (`mqtts://`/`wss://`) with TLS verification (`MQTT_TLS_REJECT_UNAUTHORIZED=true`). No broker hosted in repo. |
| **AI Diagnostics & Faults** | `server/lyra.ts`, `server/manufacturers/faultEngine.ts`, `server/engineering.ts` | Gemini API (`@google/genai`) diagnostic engine + vendor-specific fault dictionary + PV/load engineering calculations. |
| **Secure Remote Dispatch (L2)** | `server/remoteCommandDispatcher.ts`, `server/multiManufacturerRoutes.ts` | Multi-stage L2 command workflow distinguishing **requested → authorized → transmitted → acknowledged → independently physically verified**, plus rollback and audit trails. |
| **Identity, Tenancy & Security** | `server/identity.ts`, `server/config.ts`, `server/v1Routes.ts`, `server/adminRoutes.ts` | Google OIDC Authorization Code + PKCE S256, signed sessions, tenant isolation, mandatory admin TOTP MFA, time-bound support elevation (TEN-010), strict fail-fast production secret validation. |
| **Comms, Billing, Domains & Push** | `server/sendchamp.ts`, `server/payments.ts`, `server/go54Domains.ts`, `server/webPush.ts`, `server/outboxConsumer.ts`, `server/lifecycleWorker.ts` | Sendchamp (SMS/Email/WhatsApp/OTP), Paystack & OPay billing, GO54 DNS/TLS verification, VAPID Web Push, transactional outbox consumer, and subscription lifecycle worker. |

### 1.2 Incomplete or Missing Infrastructure Components
| Component | Status | Finding |
| :--- | :--- | :--- |
| **Dockerfile / Container Build** | Missing | No `Dockerfile` or `.dockerignore` exists yet in the repository root. |
| **GitHub Actions & WIF Workflows** | Missing | No `.github/workflows/` directory or WIF OIDC configuration exists in the repository. |
| **GCP Infrastructure Automation** | Missing (Delivered Here) | No prior Cloud Run, Cloud SQL, VPC, Artifact Registry, GCS, Pub/Sub, or Secret Manager deployment scripts existed. |
| **Cloud SQL PostgreSQL Adapter** | Incomplete | Application persistence currently targets local SQLite (`node:sqlite`). Needs a staged PostgreSQL repository driver before cutover while keeping `solar_intelligence.db` untouched. |
| **Distributed Rate-Limit / Cache** | Incomplete | `server/rateLimit.ts` uses SQLite-backed rate-limit buckets when `REDIS_URL` is unset (acceptable initially on low-concurrency Cloud Run; Memorystore intentionally deferred until measured load justifies cost). |
| **External EMQX Broker** | Missing (Separate Layer) | `server/mqttBrokerClient.ts` expects an external TLS-enabled MQTT broker (`MQTT_BROKER_URL`); no EMQX deployment exists yet. |

---

## 2. Cloud Run Hosting Decision: Single Combined Service vs. Split Services

**Recommendation:** Deploy **one combined Cloud Run service (`lyra-app-prod`)** for the React/Vite SPA and Express/Node.js API, paired with **two Cloud Run Jobs (`lyra-poller-job`, `lyra-lifecycle-job`)** invoked by Cloud Scheduler.

**Justification from Inspected Code:**
1. `server.ts` already serves both the Express REST API (`/api/*`, `/api/v1/*`, `/healthz`, `/readyz`, `/metrics`) and the compiled Vite SPA (`dist/index.html`) from a single Node.js process on `process.env.PORT`.
2. Running one combined service eliminates cross-origin (CORS) cookie complexity for Google OIDC PKCE sessions (`SameSite=Lax; HttpOnly; Secure`), halves container cold starts, simplifies Artifact Registry release promotion, and avoids extra Cloud Load Balancer/CDN costs at launch.
3. Moving scheduled polling (`server/inverterCloudPoller.ts`) and lifecycle/outbox sweeps (`server/lifecycleWorker.ts`, `server/outboxConsumer.ts`) into **Cloud Run Jobs** keeps the request-serving service cleanly scale-to-zero (`min-instances=0`) while guaranteeing deterministic per-device `polling_interval_sec` execution.

---

## 3. Target Google Cloud Architecture Diagram

```text
                       +----------------------------------------------------+
                       |    GitHub Actions (beresdowds-afk/solar-performance|
                       |              branch: refs/heads/main)              |
                       +-------------------------+--------------------------+
                                                 | OIDC Short-Lived Token
                                                 v
                       +----------------------------------------------------+
                       |   Workload Identity Federation (Pool + Provider)   |
                       |   Impersonates: DEPLOYMENT_SERVICE_ACCOUNT         |
                       +-----------+------------------------+---------------+
                                   | Push Digest            | Provision / Configure
                                   v                        v
                       +---------------------+   +----------------------------------+
                       | Artifact Registry   |   | Secret Manager (Empty Containers)|
                       | (lyra-registry)     |   | - 14 Manufacturer Credentials    |
                       | Private, Immutable  |   | - Core Platform / OIDC / AI / DB |
                       +----------+----------+   | - EMQX TLS / Broker Credentials  |
                                  | Pull Image   +-----+---------------+------------+
                                  v                    | (platform)    | (mfg/poller)
+-------------------+   +---------------------------+  |               |
| Inverter Cloud    |   | Cloud Run Service         |<-+               |
| APIs (14 Brands)  |   | (lyra-app-prod)           |                  |
+---------+---------+   | SA: RUNTIME_SA            |                  |
          |             | - React SPA + Express API |                  |
          |             | - /healthz, /readyz       |                  |
          |             | - Diagnostics (Gemini)    |                  |
          |             | - L2 Remote Dispatch      |                  |
          |             +---+-----+-----+-------+---+                  |
          |                 |     |     |       |                      |
          |   +-------------+     |     |       +---------------+      |
          |   | Direct VPC Egress |     |                       |      |
          |   v                   |     |                       v      v
          |  +--------------------+---+ |             +---------------------------+
          |  | VPC: lyra-vpc          | |             | Cloud Run Jobs            |
          |  | Subnet: 10.250.0.0/20  | |             | - lyra-poller-job         |
          |  | PSA:    10.251.0.0/16  | |             |   (SA: TELEMETRY_SA)      |
          |  +------------+-----------+ |             | - lyra-lifecycle-job      |
          |               | Private IP  |             |   (SA: RUNTIME_SA)        |
          |               v             |             +------^-----------+--------+
          |  +------------------------+ |                    | OIDC      | Poll 14 APIs
          |  | Cloud SQL PostgreSQL 16| |                    | Trigger   +--------------+
          |  | (lyra-postgres-prod)   | |             +------+--------------------+     |
          |  | Public IP: DISABLED    | |             | Cloud Scheduler           |     |
          |  | 11 Logical Schemas     | |             | - lyra-poller-schedule    |     |
          |  | Automated Backups+PITR | |             |   (honors polling_interval|     |
          |  +------------------------+ |             |    _sec per device)       |     |
          |                             |             | - lyra-lifecycle-schedule |     |
          |                             v             +---------------------------+     |
          |  +-------------------------------------------------------------------+      |
          |  | Cloud Pub/Sub (7d Retention + lyra-events-dlq Dead-Letter Topic)  |      |
          |  | - lyra-telemetry-raw         - lyra-telemetry-normalized          |<-----+
          |  | - lyra-device-status         - lyra-device-faults                 |
          |  | - lyra-diagnostic-events     - lyra-dispatch-events (RUNTIME ONLY)|
          |  +------------------------^------------------------------------------+
          |                           | Publish Raw Telemetry (SA: MQTT_SA)
          |  +------------------------+------------------------------------------+
          |  | External EMQX MQTT Broker (Phase 3 — Separate Layer, NEVER Cloud  |
          |  | Run / NEVER auto-GKE) — mqtts:// TLS + Device Auth + Tenant ACLs  |
          |  +------------------------^------------------------------------------+
          |                           | Physical Inverter Wi-Fi / MQTT Push
          +---------------------------+------------------------------------------+
                                      |
          +---------------------------v------------------------------------------+
          | Cloud Storage (gs://lyra-production-data — Private, UBLA + PAP)      |
          | Prefixes: raw-telemetry/ (90d Nearline -> 365d Coldline),            |
          |           diagnostic-reports/, customer-exports/, system-exports/,   |
          |           integration-archives/                                      |
          +----------------------------------------------------------------------+
          | Cloud Logging & Monitoring (Metrics: lyra_polling_failures,          |
          |   lyra_mqtt_ingest_failures, lyra_dispatch_audit_events)             |
          +----------------------------------------------------------------------+
```

---

## 4. End-to-End Service Interactions & Identity Boundaries

| Flow | Source -> Target | Authorized Identity | Security & Idempotency Controls |
| :--- | :--- | :--- | :--- |
| **1. Scheduled Manufacturer Polling** | Cloud Scheduler -> Cloud Run Job (`lyra-poller-job`) -> 14 Manufacturer APIs -> `lyra-telemetry-raw` | `TELEMETRY_SERVICE_ACCOUNT` | Scheduler runs every 1 minute; worker queries PostgreSQL for due devices (`now() >= last_polled_at + polling_interval_sec`) with advisory row lock preventing overlapping polls. Zero remote-dispatch permissions. |
| **2. Physical Wi-Fi / MQTT Ingestion** | Inverter Wi-Fi Dongle -> External EMQX (`mqtts://`) -> Pub/Sub `lyra-telemetry-raw` | `MQTT_SERVICE_ACCOUNT` | TLS 1.2+, per-device client auth, tenant-scoped EMQX topic ACLs. `MQTT_SERVICE_ACCOUNT` can ONLY access `lyra-emqx-*` secrets and publish to `lyra-telemetry-raw` / `lyra-device-status`. |
| **3. Unified Telemetry Convergence** | `lyra-telemetry-raw` -> Canonical Normalizers (`telemetryAdapters.ts` + `adapterFramework.ts`) -> `lyra-telemetry-normalized` -> Cloud SQL PG16 + GCS `raw-telemetry/` | `TELEMETRY_SERVICE_ACCOUNT` -> `RUNTIME_SERVICE_ACCOUNT` | MQTT and Cloud API payloads converge on the exact same normalizer pipeline. Deduplication key `(tenant_id, installation_id, device_serial, recorded_at)` prevents duplicate rows during Pub/Sub retries. |
| **4. Diagnostics & Fault Engine** | `lyra-device-faults` / `lyra-diagnostic-events` -> `lyra-app-prod` (`faultEngine.ts` + `lyra.ts`) -> Cloud SQL PG16 + GCS `diagnostic-reports/` | `RUNTIME_SERVICE_ACCOUNT` | Interprets vendor fault codes + normalized telemetry using Gemini API key from Secret Manager; writes immutable diagnostic reports. |
| **5. L2 Remote Inverter Dispatch** | Authenticated Admin (TOTP MFA + Tenant ACL) -> `lyra-app-prod` (`remoteCommandDispatcher.ts`) -> `lyra-dispatch-events` -> Vendor Cloud/MQTT -> Verification Poller | `RUNTIME_SERVICE_ACCOUNT` ONLY | Tracks 5 distinct states: **requested**, **authorized**, **transmitted**, **acknowledged**, and **physically verified**. API HTTP 200 or MQTT PUBACK is never recorded as physical verification until independent post-command telemetry confirms state change. |

---

## 5. Cloud SQL PostgreSQL 16 Schema Architecture & Safe SQLite Migration Plan

### 5.1 Logical Schema Layout (Single Database `lyra`, 11 Schemas)
Native PostgreSQL 16 range partitioning (monthly partitions on `telemetry.telemetry_points(recorded_at)`) is used instead of third-party extensions such as TimescaleDB.

| Logical Schema | Existing SQLite Tables Mapped |
| :--- | :--- |
| `identity` | `platform_users`, `user_identities`, `user_contacts`, `verification_challenges`, `oidc_transactions`, `user_devices`, `user_sessions`, `user_consents` |
| `tenancy` | `tenants`, `tenant_users`, `organisation_profiles`, `organisation_memberships`, `organisation_invitations`, `installation_access_grants`, `tenant_brand_profiles`, `tenant_domains` |
| `manufacturers` | `inverter_manufacturers`, `inverter_models`, `manufacturer_fault_codes`, `equipment_models`, `equipment_documents` |
| `devices` | `customers`, `installations`, `installation_revisions`, `load_items`, `registered_inverters`, `inverter_wifi_onboarding`, `warranty_records`, `maintenance_schedules` |
| `integrations` | `telemetry_integrations`, `inverter_vendor_credentials`, `pwa_install_events`, `push_subscriptions` |
| `telemetry` | `telemetry_points` (native monthly range-partitioned by `recorded_at`), `weather_cache`, `telemetry_alerts` |
| `diagnostics` | `calculation_runs`, `diagnostic_runs`, `inverter_fault_events`, `support_cases`, `case_messages`, `work_orders` |
| `dispatch` | `remote_commands`, `inverter_command_verifications` |
| `analytics` | Future rollup materialized views and fleet KPI summary tables (deferring BigQuery) |
| `billing` | `plans`, `subscriptions`, `payment_transactions`, `billing_events`, `invoices`, `usage_records`, `provisioning_jobs`, `provisioning_steps` |
| `audit` | `audit_events`, `outbox_events`, `support_elevation_grants`, `rate_limit_buckets` |

### 5.2 Non-Destructive SQLite-to-PostgreSQL Migration Plan
Existing SQLite files (`solar_intelligence.db`, `solar_intelligence.db-wal`, `solar_intelligence.db-shm`) MUST NEVER be deleted, truncated, or overwritten during infrastructure setup.

1. **Snapshot & Integrity Check (Read-Only):** Run SQLite online backup (`VACUUM INTO 'backups/solar_intelligence_pre_pg_YYYYMMDD.db'`) and verify SHA-256 checksum + row counts across all 75 tables.
2. **Schema Provisioning in Staging PG16:** Create the 11 logical schemas, partitioned `telemetry.telemetry_points` table, foreign keys, and least-privilege PostgreSQL roles (`lyra_app_role` for `RUNTIME_SERVICE_ACCOUNT`, `lyra_poller_role` restricted to `devices`/`integrations`/`telemetry`/`manufacturers` for `TELEMETRY_SERVICE_ACCOUNT` with ZERO write access to `dispatch` or `billing`).
3. **Repository Adapter Dual-Support:** Introduce a PostgreSQL client pool (`pg`) behind the existing `server/db.ts` query boundary selected via `DATABASE_URL` / Cloud SQL IAM auth socket, keeping SQLite intact for local/CI tests.
4. **Staged ETL & Reconciliation:** Export SQLite tables in dependency order (`identity` -> `tenancy` -> `manufacturers` -> `devices` -> `integrations` -> `telemetry` -> `diagnostics` -> `dispatch` -> `billing` -> `audit`) using idempotent `INSERT ... ON CONFLICT DO NOTHING`, then validate row counts and sample hashes between SQLite and PostgreSQL.
5. **Cutover & Archival:** Put staging/prod in brief read-only maintenance mode, run final delta sync, verify `/readyz` against PostgreSQL 16, switch Cloud Run traffic, and archive the immutable SQLite snapshot to `gs://lyra-production-data/system-exports/sqlite-archive/`.
