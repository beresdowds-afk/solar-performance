# LYRA Google Cloud Infrastructure — Deployment & Operations README

This guide covers prerequisites, Workload Identity Federation (WIF) setup for GitHub Actions (`beresdowds-afk/solar-performance`), protected configuration, phased execution of `deploy_lyra_gcp_infrastructure.sh`, verification, and rollback procedures.

---

## 1. Prerequisites

1. **Google Cloud Project & Billing:** An existing GCP project with billing enabled and an audited human administrator (e.g., `adebayoolusola39@gmail.com`) solely for initial WIF bootstrap.
   - **NEVER** assign `adebayoolusola39@gmail.com` or any consumer Gmail address as a runtime or deployment service account.
   - **NEVER** create or download long-lived service-account JSON private keys.
2. **CLI Tools:** `bash` (>= 4.2), `gcloud` SDK (v450+), `sed`, `grep`, `awk`.
3. **Pre-Bootstrapped WIF Pool, Provider & Deployment SA:** The WIF pool, GitHub OIDC provider, and dedicated deployment service account must exist and grant `roles/iam.workloadIdentityUser` strictly to the approved repository and branch.

---

## 2. Workload Identity Federation (WIF) Setup for GitHub Actions

Bootstrap WIF once (by the human GCP admin in an audited session) before running automated deployments from GitHub Actions:

```bash
export GCP_PROJECT_ID="<YOUR_PROJECT_ID>"
export GCP_PROJECT_NUMBER="<YOUR_PROJECT_NUMBER>"
export WIF_POOL_ID="lyra-github-pool"
export WIF_PROVIDER_ID="lyra-github-oidc"
export DEPLOY_SA="lyra-infra-deploy@${GCP_PROJECT_ID}.iam.gserviceaccount.com"

# 1. Create dedicated deployment service account (separate from runtime/telemetry/MQTT SAs)
gcloud iam service-accounts create lyra-infra-deploy \
  --project="${GCP_PROJECT_ID}" \
  --display-name="LYRA Infrastructure Deployment SA (WIF Impersonated)"

# 2. Create Workload Identity Pool (reuse if one already exists)
gcloud iam workload-identity-pools create "${WIF_POOL_ID}" \
  --project="${GCP_PROJECT_ID}" \
  --location="global" \
  --display-name="LYRA GitHub Actions OIDC Pool"

# 3. Create GitHub OIDC Provider locked to beresdowds-afk/solar-performance and refs/heads/main
gcloud iam workload-identity-pools providers create-oidc "${WIF_PROVIDER_ID}" \
  --project="${GCP_PROJECT_ID}" \
  --location="global" \
  --workload-identity-pool="${WIF_POOL_ID}" \
  --display-name="LYRA GitHub Actions Provider" \
  --issuer-uri="https://token.actions.githubusercontent.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref,attribute.actor=assertion.actor" \
  --attribute-condition="assertion.repository == 'beresdowds-afk/solar-performance' && assertion.ref == 'refs/heads/main'"

# 4. Bind federated principal to impersonate ONLY the deployment service account
gcloud iam service-accounts add-iam-policy-binding "${DEPLOY_SA}" \
  --project="${GCP_PROJECT_ID}" \
  --role="roles/iam.workloadIdentityUser" \
  --member="principalSet://iam.googleapis.com/projects/${GCP_PROJECT_NUMBER}/locations/global/workloadIdentityPools/${WIF_POOL_ID}/attribute.repository/beresdowds-afk/solar-performance"
```

### Reference GitHub Actions Step (No Static Credentials in Secrets)
```yaml
permissions:
  contents: read
  id-token: write

steps:
  - uses: actions/checkout@v4
  - uses: google-github-actions/auth@v2
    with:
      workload_identity_provider: ${{ vars.WIF_PROVIDER_RESOURCE }}
      service_account: ${{ vars.DEPLOYMENT_SERVICE_ACCOUNT }}
      token_format: access_token
  - name: Inspect & Plan LYRA GCP Infrastructure
    run: ./deploy_lyra_gcp_infrastructure.sh --phase 1 --plan --non-interactive
```

---

## 3. Protected Configuration File

Create a local or CI-injected configuration file with `chmod 600` permissions (the script refuses world-readable config files and refuses any file containing JSON private keys):

```bash
cat > ./lyra-gcp.env <<'EOF'
GCP_PROJECT_ID=your-gcp-project-id
GCP_PROJECT_NUMBER=123456789012
GCP_REGION=europe-west1

WIF_POOL_ID=lyra-github-pool
WIF_PROVIDER_ID=lyra-github-oidc
WIF_PROVIDER_RESOURCE=projects/123456789012/locations/global/workloadIdentityPools/lyra-github-pool/providers/lyra-github-oidc
WIF_AUDIENCE=//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/lyra-github-pool/providers/lyra-github-oidc
WIF_SUBJECT=repo:beresdowds-afk/solar-performance:ref:refs/heads/main

DEPLOYMENT_SERVICE_ACCOUNT=lyra-infra-deploy@your-gcp-project-id.iam.gserviceaccount.com
RUNTIME_SERVICE_ACCOUNT=lyra-app-runtime@your-gcp-project-id.iam.gserviceaccount.com
TELEMETRY_SERVICE_ACCOUNT=lyra-telemetry-worker@your-gcp-project-id.iam.gserviceaccount.com
MQTT_SERVICE_ACCOUNT=lyra-mqtt-ingest@your-gcp-project-id.iam.gserviceaccount.com

DATABASE_INSTANCE_NAME=lyra-postgres-prod
DATABASE_TIER=db-custom-1-3840
DATABASE_STORAGE_GB=20
DATABASE_AVAILABILITY_TYPE=ZONAL

GCS_BUCKET_NAME=lyra-production-data
ARTIFACT_REGISTRY_REPOSITORY=lyra-registry
EOF
chmod 600 ./lyra-gcp.env
```

---

## 4. Phased Execution Commands

```bash
# Make executable (already set in repo)
chmod +x deploy_lyra_gcp_infrastructure.sh

# 0. View usage, flags, and required variables
./deploy_lyra_gcp_infrastructure.sh --help

# 1. Phase 0: Read-only environment & WIF discovery (zero mutations)
./deploy_lyra_gcp_infrastructure.sh --inspect --config ./lyra-gcp.env

# 2. Plan Phase 1: Inspect + review resource plan, DB tier, and cost estimate (zero mutations)
./deploy_lyra_gcp_infrastructure.sh --phase 1 --plan --config ./lyra-gcp.env

# 3. Apply Phase 1 (without Cloud SQL — creates APIs, SAs, AR, VPC/PSA, GCS, empty Secrets, Logging)
./deploy_lyra_gcp_infrastructure.sh --phase 1 --apply --config ./lyra-gcp.env

# 4. Apply Phase 1 INCLUDING Cloud SQL PostgreSQL 16 (requires separate explicit approval)
./deploy_lyra_gcp_infrastructure.sh --phase 1 --apply --approve-cloudsql --config ./lyra-gcp.env

# 5. Plan & Apply Phase 2 (Pub/Sub topics/subscriptions/DLQ, Cloud Scheduler, Cloud Run Jobs)
./deploy_lyra_gcp_infrastructure.sh --phase 2 --plan --config ./lyra-gcp.env
./deploy_lyra_gcp_infrastructure.sh --phase 2 --apply --config ./lyra-gcp.env

# 6. Apply Phase 3 (External EMQX TLS broker IAM wiring — ONLY after broker selection)
EMQX_BROKER_ENDPOINT="mqtts://broker.your-emqx-domain.com:8883" \
  ./deploy_lyra_gcp_infrastructure.sh --phase 3 --apply --approve-emqx --config ./lyra-gcp.env

# 7. Post-Deployment Read-Only Verification Report
./deploy_lyra_gcp_infrastructure.sh --verify --config ./lyra-gcp.env
```

---

## 5. Out-of-Band Secret Population

`deploy_lyra_gcp_infrastructure.sh` intentionally creates **empty Secret Manager containers with zero placeholder values**. Populate real production values via an audited secret-entry workflow:

```bash
printf '%s' "$REAL_SECRET_VALUE" | gcloud secrets versions add lyra-auth-session-secret \
  --project="$GCP_PROJECT_ID" \
  --data-file=-
```

---

## 6. Safe Rollback Instructions

Because `deploy_lyra_gcp_infrastructure.sh` prohibits destructive operations by design, rollbacks are controlled, non-destructive, and reversible:

1. **Cloud Scheduler Pause (Immediate Stop of Polling):**
   ```bash
   gcloud scheduler jobs pause lyra-poller-schedule --location="$GCP_REGION" --project="$GCP_PROJECT_ID"
   gcloud scheduler jobs pause lyra-lifecycle-schedule --location="$GCP_REGION" --project="$GCP_PROJECT_ID"
   ```
2. **Cloud Run Revision Rollback:** Route 100% traffic to the last verified immutable image digest via `gcloud run services update-traffic lyra-app-prod --to-revisions=<PREVIOUS_REV>=100`.
3. **IAM Binding Reversal:** Use targeted `remove-iam-policy-binding` on the specific resource (never overwrite policies with `set-iam-policy`).
4. **Cloud SQL Protection:** Deletion protection (`--deletion-protection`) and automated PITR backups (14d backups / 7d transaction logs) remain active; restore to a new clone instance rather than deleting the primary database.
5. **Local SQLite Preservation:** `solar_intelligence.db` is never modified or deleted by this automation and remains intact as the pre-migration baseline.

---

## 7. Git Feature Branch & Pull Request Delivery Note

In this sandboxed workspace environment (`/app/applet`), no `.git` metadata directory is initialized (`git status` reports `not a git repository`). All 7 deliverables are placed cleanly at repository root ready for feature-branch submission in GitHub (`beresdowds-afk/solar-performance`):

```bash
git checkout -b feat/lyra-gcp-wif-infrastructure
git add deploy_lyra_gcp_infrastructure.sh \
        LYRA_GCP_INFRASTRUCTURE_ARCHITECTURE.md \
        LYRA_GCP_INFRASTRUCTURE_README.md \
        LYRA_GCP_IAM_MATRIX.md \
        LYRA_GCP_RESOURCE_INVENTORY.md \
        LYRA_GCP_COST_ESTIMATE.md \
        LYRA_GCP_INFRASTRUCTURE_VALIDATION.md \
        tests/gcp_infra_validation.test.ts
git commit -m "feat(infra): add WIF-authenticated GCP infrastructure automation and docs"
git push -u origin feat/lyra-gcp-wif-infrastructure
# Open PR targeting main (do NOT commit directly to main or auto-merge)
```
