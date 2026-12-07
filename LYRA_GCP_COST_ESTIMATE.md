# LYRA Google Cloud Infrastructure Cost Estimate

**Reference Region:** `europe-west1` (Belgium)  
**Currency:** USD (planning estimates based on standard Google Cloud on-demand list pricing; confirm exact rates with Google Cloud Pricing Calculator prior to `--apply`)  
**Cost Posture:** Minimal recurring spend with scale-to-zero compute, modest initial PostgreSQL 16 sizing, GCS lifecycle tiering, and zero premature BigQuery/Redis/GKE spend.

---

## 1. Phase 1 & Phase 2 Baseline Monthly Cost Estimate

| Service / Component | Initial Configuration | Est. Low (Early Launch) | Est. Moderate (Active Fleet ~500 Inverters) | Cost Control Mechanism |
| :--- | :--- | ---: | ---: | :--- |
| **Cloud Run Service (`lyra-app-prod`)** | 1 vCPU, 1 GiB RAM, `min-instances=0`, `max-instances=10`, concurrency 80 | `$5.00` | `$25.00` | Scale-to-zero during idle windows; combined SPA + API avoids double billing. |
| **Cloud SQL PostgreSQL 16 (`lyra-postgres-prod`)** | `db-custom-1-3840` (1 vCPU, 3.75 GB RAM), 20 GB SSD, `ZONAL`, automated backups + 7d PITR logs | `$55.00` | `$75.00` | Modest starting tier; separately gated behind `--approve-cloudsql`; auto-increase capped at 100 GB. *(See Section 2 for alternatives.)* |
| **VPC, Subnet, PSA & Direct VPC Egress** | Custom VPC `lyra-vpc`, private IP peering, Direct VPC egress (no Serverless VPC Access connector VMs!) | `$0.00` | `$5.00` | Direct VPC egress eliminates ~$14–$30/mo Serverless VPC Connector f1-micro VM charges. |
| **Artifact Registry (`lyra-registry`)** | Private Docker repo, ~2–5 GB stored image layers | `$0.20` | `$0.60` | Keep lifecycle cleanup policy for untagged/stale dev builds. |
| **Cloud Storage (`gs://lyra-production-data`)** | Standard -> Nearline (90d) -> Coldline (365d), 10–100 GB | `$0.50` | `$4.50` | Lifecycle rules automatically tier `raw-telemetry/` and delete noncurrent versions after 30d. |
| **Secret Manager (32 containers)** | 32 active secret versions (~$0.06/version/mo + access ops) | `$2.00` | `$3.50` | Empty containers incur `$0` until populated; app caches read secrets in memory per container instance. |
| **Cloud Pub/Sub (6 topics + DLQ)** | 7-day retention, 1M–15M small JSON messages/mo (~1–15 GB) | `$0.50` | `$5.00` | Free tier covers first 10 GB/mo; compact normalized JSON keeps egress minimal. |
| **Cloud Scheduler (2 jobs)** | `lyra-poller-schedule` + `lyra-lifecycle-schedule` | `$0.00` | `$0.00` | Within GCP's 3-jobs-per-billing-account monthly free tier (`$0.10/job` beyond 3). |
| **Cloud Run Jobs (2 jobs)** | `lyra-poller-job` (short 5–15s runs) + `lyra-lifecycle-job` (every 15m) | `$2.00` | `$10.00` | On-demand execution only; zero always-on worker VM cost. |
| **Cloud Logging & Cloud Monitoring** | Structured JSON logs + 3 log-based metrics + baseline alerts | `$0.00` | `$10.00` | First 50 GiB/mo logging ingestion is free; exclude verbose debug telemetry payloads from stdout. |
| **Subtotal — Phase 1 + Phase 2 GCP** | **Production Foundation (ZONAL PG16)** | **`~$65.20 / mo`** | **`~$138.60 / mo`** | |

---

## 2. Cloud SQL PostgreSQL 16 Sizing Options (Reviewed Before `--approve-cloudsql`)

| Tier Option | vCPU / RAM | Availability | Storage (20 GB SSD + Backups) | Est. Monthly Cost (`europe-west1`) | Recommended Use |
| :--- | :--- | :--- | :--- | ---: | :--- |
| `db-f1-micro` *(shared core)* | Shared / 0.6 GB | Zonal | 20 GB SSD | `~$13 - $18 / mo` | Staging / low-traffic pilot only (not recommended for multi-tenant production). |
| **`db-custom-1-3840` *(Default)*** | **1 vCPU / 3.75 GB** | **Zonal** | **20 GB SSD + PITR** | **`~$55 - $75 / mo`** | **Initial production baseline (best cost/reliability ratio).** |
| `db-custom-2-7680` | 2 vCPU / 7.5 GB | Zonal | 50 GB SSD + PITR | `~$115 - $135 / mo` | Growth fleet (500–3,000 active inverters). |
| `db-custom-2-7680` (HA) | 2 vCPU / 7.5 GB | Regional HA | 50 GB SSD + PITR | `~$225 - $260 / mo` | High-availability SLA with automatic regional failover. |

---

## 3. Phase 3 — External EMQX MQTT Broker Alternatives & Cost Comparison

EMQX is **never** hosted inside a Cloud Run container and **never** auto-provisioned on GKE or Compute Engine by `deploy_lyra_gcp_infrastructure.sh`. Operators must evaluate and approve one of the following options before running Phase 3 (`--approve-emqx`):

| EMQX Deployment Option | Operational Overhead | Security & TLS Support | Est. Monthly Cost | Recommendation |
| :--- | :--- | :--- | ---: | :--- |
| **Option A: EMQX Cloud Serverless** *(Managed)* | Minimal (zero VM/cluster ops) | Built-in TLS 1.2+, per-device auth, topic ACLs, webhook/PubSub data bridge | `$0 - $49 / mo` (pay-as-you-go connections & traffic) | **Recommended for Launch** (lowest ops burden & cost; connects directly to GCP Pub/Sub or LYRA ingestion API). |
| **Option B: EMQX Cloud Dedicated** *(VPC Peered to `lyra-vpc`)* | Low (fully managed cluster) | Private VPC peering, mTLS, SLA, dedicated throughput | `$199 - $450+ / mo` | Recommended once fleet exceeds 1,000+ concurrent persistent MQTT inverter connections or requires strict private VPC peering. |
| **Option C: Self-Managed EMQX on GCE (e2-medium/e2-standard-2)** | High (OS patching, TLS cert rotation, failover, backups) | Manual TLS + firewall + monitoring setup | `$30 - $90 / mo` (single VM) or `$150+` (HA pair + LB) | Only if organization has dedicated Linux/MQTT SRE staff and strict self-hosting mandate. |
| **Option D: Self-Managed EMQX Operator on GKE** | Very High | Full cluster HA, mTLS, custom ingress | `$250 - $600+ / mo` (GKE control plane + 3 nodes + LB) | **Deferred (Phase 4)** — unjustifiable cost/complexity at initial scale. |

---

## 4. Deferred Services Savings Summary

| Deferred Service | Typical Minimum Monthly Cost Avoided | Trigger to Re-Evaluate |
| :--- | ---: | :--- |
| **BigQuery** (streaming + BI queries) | `~$25 - $150+ / mo` | Cross-tenant fleet analytics / ML training exceeds PostgreSQL 16 read performance. |
| **Memorystore for Redis** (Basic 1 GB / Standard HA) | `~$35 - $105 / mo` | Measured Cloud Run multi-instance rate-limit or hot-read DB contention. |
| **GKE Cluster** (Autopilot / Standard 3-node) | `~$200 - $500+ / mo` | Stateful workload or self-managed clustered broker requirement. |
| **Cloud Spanner** (100 PU minimum) | `~$90 - $650+ / mo` | Global multi-region strong-consistency scale requirement. |
| **Global External HTTPS LB + Cloud Armor** | `~$45 - $120+ / mo` | Custom edge WAF policies, DDoS mitigation, or multi-region failover SLA. |
| **Total Deferred Cost Avoided at Launch** | **`~$395 - $1,525+ / mo`** | |
