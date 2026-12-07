#!/usr/bin/env bash
# ==============================================================================
# LYRA — Solar Performance Intelligence
# Secure Google Cloud Infrastructure Deployment Automation (WIF + Impersonation)
#
# Target Repository: beresdowds-afk/solar-performance
# Default Branch Trust Restriction: refs/heads/main
#
# Modes:
#   --help       Show usage, variables, phases, and safety gates
#   --inspect    Phase 0 read-only GCP environment discovery (zero mutations)
#   --plan       Read-only discovery + proposed changes & cost summary (zero mutations)
#   --apply      Apply selected phase(s) using short-lived SA impersonation
#   --verify     Read-only post-deployment verification & security report
#
# Safety Guarantees:
#   - Mandatory Workload Identity Federation (WIF) + short-lived SA impersonation
#   - Strictly rejects long-lived service-account JSON private keys
#   - Strictly rejects consumer Gmail accounts (e.g. adebayoolusola39@gmail.com) as runtime/SA identities
#   - Never grants roles/owner or roles/editor; never uses blind set-iam-policy
#   - Never executes destructive commands (project/SQL/bucket/data deletion)
#   - Separate explicit approval gate (--approve-cloudsql) required before Cloud SQL creation/resizing
#   - Separate explicit approval gate (--approve-emqx) required before Phase 3 MQTT wiring
#   - Never deploys application code, modifies DNS, or runs unapproved SQLite-to-PG migrations
# ==============================================================================

set -Eeuo pipefail
IFS=$'\n\t'

SCRIPT_NAME="$(basename "$0")"
SCRIPT_VERSION="1.0.0"

# ------------------------------------------------------------------------------
# Default Planning Configuration (verified against live GCP during --inspect)
# ------------------------------------------------------------------------------
GCP_PROJECT_ID="${GCP_PROJECT_ID:-}"
GCP_PROJECT_NUMBER="${GCP_PROJECT_NUMBER:-}"
GCP_REGION="${GCP_REGION:-europe-west1}"

WIF_POOL_ID="${WIF_POOL_ID:-}"
WIF_PROVIDER_ID="${WIF_PROVIDER_ID:-}"
WIF_PROVIDER_RESOURCE="${WIF_PROVIDER_RESOURCE:-}"
WIF_AUDIENCE="${WIF_AUDIENCE:-}"
WIF_SUBJECT="${WIF_SUBJECT:-}"

GITHUB_REPOSITORY="${GITHUB_REPOSITORY:-beresdowds-afk/solar-performance}"
GITHUB_ALLOWED_BRANCH_REF="${GITHUB_ALLOWED_BRANCH_REF:-refs/heads/main}"

DEPLOYMENT_SERVICE_ACCOUNT="${DEPLOYMENT_SERVICE_ACCOUNT:-}"
RUNTIME_SERVICE_ACCOUNT="${RUNTIME_SERVICE_ACCOUNT:-}"
TELEMETRY_SERVICE_ACCOUNT="${TELEMETRY_SERVICE_ACCOUNT:-}"
MQTT_SERVICE_ACCOUNT="${MQTT_SERVICE_ACCOUNT:-}"

DATABASE_INSTANCE_NAME="${DATABASE_INSTANCE_NAME:-lyra-postgres-prod}"
DATABASE_NAME="${DATABASE_NAME:-lyra}"
DATABASE_VERSION="${DATABASE_VERSION:-POSTGRES_16}"
DATABASE_TIER="${DATABASE_TIER:-db-custom-1-3840}"
DATABASE_STORAGE_GB="${DATABASE_STORAGE_GB:-20}"
DATABASE_STORAGE_MAX_GB="${DATABASE_STORAGE_MAX_GB:-100}"
DATABASE_AVAILABILITY_TYPE="${DATABASE_AVAILABILITY_TYPE:-ZONAL}"

VPC_NETWORK_NAME="${VPC_NETWORK_NAME:-lyra-vpc}"
VPC_SUBNET_NAME="${VPC_SUBNET_NAME:-lyra-app-subnet}"
VPC_SUBNET_CIDR="${VPC_SUBNET_CIDR:-10.250.0.0/20}"
PSA_RANGE_NAME="${PSA_RANGE_NAME:-lyra-psa-range}"
PSA_RANGE_CIDR="${PSA_RANGE_CIDR:-10.251.0.0/16}"

GCS_BUCKET_NAME="${GCS_BUCKET_NAME:-lyra-production-data}"
ARTIFACT_REGISTRY_REPOSITORY="${ARTIFACT_REGISTRY_REPOSITORY:-lyra-registry}"

CLOUD_RUN_SERVICE_NAME="${CLOUD_RUN_SERVICE_NAME:-lyra-app-prod}"
CLOUD_RUN_IMAGE_DIGEST="${CLOUD_RUN_IMAGE_DIGEST:-}"
CLOUD_RUN_MIN_INSTANCES="${CLOUD_RUN_MIN_INSTANCES:-0}"
CLOUD_RUN_MAX_INSTANCES="${CLOUD_RUN_MAX_INSTANCES:-10}"
CLOUD_RUN_CPU="${CLOUD_RUN_CPU:-1}"
CLOUD_RUN_MEMORY="${CLOUD_RUN_MEMORY:-1Gi}"
CLOUD_RUN_CONCURRENCY="${CLOUD_RUN_CONCURRENCY:-80}"
CLOUD_RUN_TIMEOUT="${CLOUD_RUN_TIMEOUT:-300}"

CLOUD_RUN_POLLER_JOB_NAME="${CLOUD_RUN_POLLER_JOB_NAME:-lyra-poller-job}"
CLOUD_RUN_LIFECYCLE_JOB_NAME="${CLOUD_RUN_LIFECYCLE_JOB_NAME:-lyra-lifecycle-job}"
SCHEDULER_POLLER_JOB_NAME="${SCHEDULER_POLLER_JOB_NAME:-lyra-poller-schedule}"
SCHEDULER_POLLER_CRON="${SCHEDULER_POLLER_CRON:-* * * * *}"
SCHEDULER_LIFECYCLE_JOB_NAME="${SCHEDULER_LIFECYCLE_JOB_NAME:-lyra-lifecycle-schedule}"
SCHEDULER_LIFECYCLE_CRON="${SCHEDULER_LIFECYCLE_CRON:-*/15 * * * *}"

EMQX_BROKER_ENDPOINT="${EMQX_BROKER_ENDPOINT:-}"
EMQX_TLS_ENABLED="${EMQX_TLS_ENABLED:-true}"

# CLI / Execution state
MODE=""
SELECTED_PHASE=""
CONFIG_FILE=""
APPROVE_CLOUDSQL="${CONFIRM_CLOUDSQL_COST:-no}"
APPROVE_EMQX="${CONFIRM_EMQX_INTEGRATION:-no}"
NON_INTERACTIVE="false"
STAGE_COUNTER=0

# Reporting trackers
declare -a CREATED_RESOURCES=()
declare -a REUSED_RESOURCES=()
declare -a MODIFIED_RESOURCES=()
declare -a MISSING_RESOURCES=()
declare -a REMEDIATION_ITEMS=()
declare -a MANUAL_CONFIG_ITEMS=()
declare -a SECURITY_CONCERNS=()
declare -a RECORDED_IDENTIFIERS=()

# Required Google Cloud APIs for Phase 1 & 2
REQUIRED_APIS=(
  "run.googleapis.com"
  "sqladmin.googleapis.com"
  "compute.googleapis.com"
  "servicenetworking.googleapis.com"
  "artifactregistry.googleapis.com"
  "storage.googleapis.com"
  "secretmanager.googleapis.com"
  "pubsub.googleapis.com"
  "cloudscheduler.googleapis.com"
  "iam.googleapis.com"
  "iamcredentials.googleapis.com"
  "sts.googleapis.com"
  "logging.googleapis.com"
  "monitoring.googleapis.com"
  "vpcaccess.googleapis.com"
)

# Secret Manager container definitions (NO placeholder values created!)
CORE_SECRET_CONTAINERS=(
  "lyra-auth-session-secret"
  "lyra-payment-webhook-secret"
  "lyra-push-encryption-key"
  "lyra-metrics-bearer-token"
  "lyra-google-oidc-client-secret"
  "lyra-gemini-api-key"
  "lyra-sendchamp-public-key"
  "lyra-paystack-live-secret-key"
  "lyra-opay-live-secret-key"
  "lyra-vapid-private-key"
  "lyra-go54-api-key"
  "lyra-go54-cpanel-token"
  "lyra-outbox-webhook-secret"
  "lyra-db-app-password"
)

POLLER_DB_SECRET_CONTAINERS=(
  "lyra-db-poller-password"
)

EMQX_SECRET_CONTAINERS=(
  "lyra-emqx-broker-username"
  "lyra-emqx-broker-password"
  "lyra-emqx-tls-ca-cert"
)

# All 14 supported inverter manufacturers
MANUFACTURER_SECRET_CONTAINERS=(
  "lyra-mfg-deye-credentials"
  "lyra-mfg-victron-credentials"
  "lyra-mfg-growatt-credentials"
  "lyra-mfg-must-credentials"
  "lyra-mfg-felicity-credentials"
  "lyra-mfg-solis-credentials"
  "lyra-mfg-srne-credentials"
  "lyra-mfg-huawei-credentials"
  "lyra-mfg-sungrow-credentials"
  "lyra-mfg-luxpower-credentials"
  "lyra-mfg-sako-credentials"
  "lyra-mfg-sunpolo-credentials"
  "lyra-mfg-lithtech-credentials"
  "lyra-mfg-thinkpower-credentials"
)

# Pub/Sub topics and dead-letter topic
PUBSUB_DLQ_TOPIC="lyra-events-dlq"
PUBSUB_TOPICS=(
  "lyra-telemetry-raw"
  "lyra-telemetry-normalized"
  "lyra-device-status"
  "lyra-device-faults"
  "lyra-diagnostic-events"
  "lyra-dispatch-events"
)

# ------------------------------------------------------------------------------
# Logging & Output Redaction
# ------------------------------------------------------------------------------
redact_sensitive() {
  sed -E \
    -e 's/(ya29\.[A-Za-z0-9._-]+)/[REDACTED_OAUTH_TOKEN]/g' \
    -e 's/(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/[REDACTED_JWT]/g' \
    -e 's/(Bearer[[:space:]]+)[A-Za-z0-9._~+\/=-]+/\1[REDACTED_TOKEN]/gi' \
    -e 's/(sk_(live|test)_[A-Za-z0-9]+)/[REDACTED_PAYMENT_KEY]/g' \
    -e 's/(AIza[0-9A-Za-z_-]{20,})/[REDACTED_API_KEY]/g' \
    -e 's/(gh[pousr]_[A-Za-z0-9_]{20,})/[REDACTED_GITHUB_TOKEN]/g' \
    -e 's/((password|secret|private_key|api_key|access_token|client_secret)[[:space:]]*[:=][[:space:]]*)([^[:space:]",}]+)/\1[REDACTED]/gi'
}

emit_line() {
  local level="$1"
  shift
  local msg="$*"
  printf '[%s] [%s] %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$level" "$msg" | redact_sensitive
}

log_info()  { emit_line "INFO"  "$*"; }
log_ok()    { emit_line "OK"    "$*"; }
log_warn()  { emit_line "WARN"  "$*" >&2; }
log_error() { emit_line "ERROR" "$*" >&2; }

log_stage() {
  STAGE_COUNTER=$((STAGE_COUNTER + 1))
  printf '\n==============================================================================\n'
  printf 'STAGE %02d: %s\n' "$STAGE_COUNTER" "$*" | redact_sensitive
  printf '==============================================================================\n'
}

on_error() {
  local exit_code=$?
  local line_no="${1:-unknown}"
  log_error "Execution halted at line ${line_no} (exit code ${exit_code}). No further commands will be executed."
  exit "$exit_code"
}
trap 'on_error "$LINENO"' ERR

# ------------------------------------------------------------------------------
# Usage / Help
# ------------------------------------------------------------------------------
usage() {
  cat <<'EOF'
LYRA Solar Performance Intelligence — Google Cloud Infrastructure Automation

USAGE:
  ./deploy_lyra_gcp_infrastructure.sh --help
  ./deploy_lyra_gcp_infrastructure.sh --inspect [--config FILE]
  ./deploy_lyra_gcp_infrastructure.sh --plan [--phase 0|1|2|3|4|all] [--config FILE]
  ./deploy_lyra_gcp_infrastructure.sh --apply --phase <1|2|3|4> [OPTIONS]
  ./deploy_lyra_gcp_infrastructure.sh --verify [--config FILE]

MODES (mutually exclusive):
  --help                 Print this help message and exit.
  --inspect              Phase 0 read-only inspection of GCP project, WIF, IAM, and resources.
                         Guaranteed zero mutations.
  --plan                 Read-only inspection plus proposed resource changes, tier sizing,
                         and monthly cost summary. Guaranteed zero mutations.
                         (Explicit inspection/plan gate; does not pretend GCP has native dry-run.)
  --apply                Apply infrastructure changes for the selected phase using short-lived
                         Workload Identity Federation (WIF) + Service Account impersonation.
  --verify               Read-only post-deployment verification report covering identity, WIF,
                         security posture, resources, remediation items, and costs.

PHASES (--phase):
  0                      Read-only discovery & prerequisite audit.
  1                      Core infrastructure (APIs, SAs, Artifact Registry, VPC/PSA,
                         Cloud SQL PG16 [separately gated], Cloud Storage, Secret Manager
                         empty containers, Cloud Run infra config, Logging/Monitoring).
  2                      Event processing & background execution (Pub/Sub topics/subscriptions/DLQ,
                         Cloud Run Jobs, Cloud Scheduler respecting polling_interval_sec).
  3                      EMQX MQTT broker integration (requires --approve-emqx and broker config;
                         never auto-provisions GKE or Compute Engine).
  4                      Advanced analytics & scaling advisory (BigQuery, Memorystore/Redis,
                         GKE, Cloud Spanner, Cloud Armor — intentionally deferred).
  all                    Inspection/Plan/Verify across all phases (for --apply, specify 1, 2, or 3).

OPTIONS:
  --config <FILE>        Source configuration from a protected env file (must not be world-readable
                         and must not contain JSON private keys or plaintext secret values).
  --approve-cloudsql     Explicit separate approval gate for Cloud SQL PostgreSQL 16 creation
                         or tier/storage modification (or set CONFIRM_CLOUDSQL_COST=yes).
  --approve-emqx         Explicit separate approval gate for Phase 3 EMQX MQTT broker wiring
                         (or set CONFIRM_EMQX_INTEGRATION=yes).
  --non-interactive      Disable interactive confirmation prompts (for CI/GitHub Actions OIDC).
                         Explicit --apply and --approve-cloudsql/--approve-emqx flags still apply.

REQUIRED CONFIGURATION VARIABLES (env vars or --config file):
  GCP_PROJECT_ID                Target GCP Project ID (never assumed)
  GCP_PROJECT_NUMBER            Target GCP Project Number (verified against project ID)
  GCP_REGION                    Target region (planning default: europe-west1)
  WIF_POOL_ID                   Workload Identity Pool ID
  WIF_PROVIDER_ID               Workload Identity Provider ID
  WIF_PROVIDER_RESOURCE         Full provider resource path:
                                projects/<NUM>/locations/global/workloadIdentityPools/<POOL>/providers/<PROV>
  WIF_AUDIENCE                  Expected WIF OIDC audience URI
  WIF_SUBJECT                   Expected federated subject (e.g. repo:beresdowds-afk/solar-performance:ref:refs/heads/main)
  DEPLOYMENT_SERVICE_ACCOUNT    Dedicated deployment SA (never human Gmail, never permanent runtime SA)
  RUNTIME_SERVICE_ACCOUNT       Dedicated Cloud Run application runtime SA
  TELEMETRY_SERVICE_ACCOUNT     Dedicated telemetry polling & ingestion worker SA
  MQTT_SERVICE_ACCOUNT          Dedicated EMQX MQTT integration SA
  DATABASE_INSTANCE_NAME        Cloud SQL instance name (planning default: lyra-postgres-prod)
  GCS_BUCKET_NAME               Private Cloud Storage bucket name (planning default: lyra-production-data)
  ARTIFACT_REGISTRY_REPOSITORY  Private Artifact Registry Docker repo (planning default: lyra-registry)

EXAMPLES:
  ./deploy_lyra_gcp_infrastructure.sh --inspect --config ./lyra-gcp.env
  ./deploy_lyra_gcp_infrastructure.sh --phase 1 --plan --config ./lyra-gcp.env
  ./deploy_lyra_gcp_infrastructure.sh --phase 1 --apply --approve-cloudsql --config ./lyra-gcp.env
  ./deploy_lyra_gcp_infrastructure.sh --phase 2 --plan --config ./lyra-gcp.env
  ./deploy_lyra_gcp_infrastructure.sh --phase 2 --apply --config ./lyra-gcp.env
  ./deploy_lyra_gcp_infrastructure.sh --verify --config ./lyra-gcp.env
EOF
}

# ------------------------------------------------------------------------------
# Argument Parsing & Protected Config Loading
# ------------------------------------------------------------------------------
parse_args() {
  if [[ $# -eq 0 ]]; then
    usage
    exit 1
  fi

  while [[ $# -gt 0 ]]; do
    case "$1" in
      -h|--help)
        usage
        exit 0
        ;;
      --inspect)
        [[ -z "$MODE" ]] || { log_error "Only one mode (--inspect, --plan, --apply, --verify) may be specified."; exit 2; }
        MODE="inspect"
        shift
        ;;
      --plan)
        [[ -z "$MODE" ]] || { log_error "Only one mode (--inspect, --plan, --apply, --verify) may be specified."; exit 2; }
        MODE="plan"
        shift
        ;;
      --apply)
        [[ -z "$MODE" ]] || { log_error "Only one mode (--inspect, --plan, --apply, --verify) may be specified."; exit 2; }
        MODE="apply"
        shift
        ;;
      --verify)
        [[ -z "$MODE" ]] || { log_error "Only one mode (--inspect, --plan, --apply, --verify) may be specified."; exit 2; }
        MODE="verify"
        shift
        ;;
      --phase)
        shift
        [[ $# -gt 0 ]] || { log_error "--phase requires an argument (0, 1, 2, 3, 4, or all)."; exit 2; }
        SELECTED_PHASE="$1"
        shift
        ;;
      --config)
        shift
        [[ $# -gt 0 ]] || { log_error "--config requires a file path."; exit 2; }
        CONFIG_FILE="$1"
        shift
        ;;
      --approve-cloudsql)
        APPROVE_CLOUDSQL="yes"
        shift
        ;;
      --approve-emqx)
        APPROVE_EMQX="yes"
        shift
        ;;
      --non-interactive)
        NON_INTERACTIVE="true"
        shift
        ;;
      *)
        log_error "Unknown argument: $1. Run with --help for usage."
        exit 2
        ;;
    esac
  done

  if [[ -z "$MODE" ]]; then
    log_error "No execution mode specified. Choose one of: --inspect, --plan, --apply, --verify."
    exit 2
  fi

  if [[ -z "$SELECTED_PHASE" ]]; then
    case "$MODE" in
      inspect) SELECTED_PHASE="0" ;;
      plan)    SELECTED_PHASE="all" ;;
      verify)  SELECTED_PHASE="all" ;;
      apply)   SELECTED_PHASE="1" ;;
    esac
  fi

  case "$SELECTED_PHASE" in
    0|1|2|3|4|all) ;;
    *)
      log_error "Invalid --phase value '${SELECTED_PHASE}'. Must be 0, 1, 2, 3, 4, or all."
      exit 2
      ;;
  esac

  if [[ "$MODE" == "apply" && "$SELECTED_PHASE" == "all" ]]; then
    log_error "Refusing --apply with --phase all. Select a specific phase (--phase 1, --phase 2, or --phase 3) for controlled phased rollout."
    exit 2
  fi

  if [[ "$MODE" == "apply" && "$SELECTED_PHASE" == "0" ]]; then
    log_error "Phase 0 is strictly read-only inspection. Use --inspect instead of --apply --phase 0."
    exit 2
  fi
}

load_protected_config() {
  if [[ -z "$CONFIG_FILE" ]]; then
    return 0
  fi

  if [[ ! -f "$CONFIG_FILE" ]]; then
    log_error "Configuration file not found: $CONFIG_FILE"
    exit 2
  fi

  # Check file permissions: refuse world-readable config files
  local perms=""
  if stat -c '%a' "$CONFIG_FILE" >/dev/null 2>&1; then
    perms="$(stat -c '%a' "$CONFIG_FILE")"
  elif stat -f '%Lp' "$CONFIG_FILE" >/dev/null 2>&1; then
    perms="$(stat -f '%Lp' "$CONFIG_FILE")"
  fi

  if [[ -n "$perms" ]]; then
    local other_perm="${perms: -1}"
    if [[ "$other_perm" != "0" ]]; then
      log_error "Configuration file '${CONFIG_FILE}' has overly permissive mode (${perms}). Restrict with: chmod 600 '${CONFIG_FILE}'."
      exit 2
    fi
  fi

  # Reject embedded JSON private keys or service-account credentials inside config file
  if grep -Eq '"private_key"|"type"[[:space:]]*:[[:space:]]*"service_account"|BEGIN[[:space:]]+PRIVATE[[:space:]]+KEY' "$CONFIG_FILE"; then
    log_error "SECURITY VIOLATION: Configuration file '${CONFIG_FILE}' appears to contain a private key or service-account JSON credential. Long-lived keys are strictly prohibited."
    exit 2
  fi

  # Parse only safe KEY=VALUE lines (no arbitrary command execution via source)
  local line key val
  while IFS= read -r line || [[ -n "$line" ]]; do
    # Strip comments and blank lines
    [[ "$line" =~ ^[[:space:]]*$ ]] && continue
    [[ "$line" =~ ^[[:space:]]*# ]] && continue
    if [[ "$line" =~ ^([A-Z][A-Z0-9_]*)=(.*)$ ]]; then
      key="${BASH_REMATCH[1]}"
      val="${BASH_REMATCH[2]}"
      # Trim optional surrounding single/double quotes
      val="${val#\"}"
      val="${val%\"}"
      val="${val#\'}"
      val="${val%\'}"
      # Only set if not already explicitly provided in environment
      if [[ -z "${!key:-}" ]]; then
        printf -v "$key" '%s' "$val"
      fi
    else
      log_error "Invalid syntax in config file '${CONFIG_FILE}'. Expected KEY=VALUE lines only."
      exit 2
    fi
  done < "$CONFIG_FILE"

  log_ok "Loaded protected configuration file '${CONFIG_FILE}' (mode ${perms:-verified})."
}

# ------------------------------------------------------------------------------
# Safe gcloud Wrappers (Strict Read-Only vs Mutating + Destructive Blocklist)
# ------------------------------------------------------------------------------
is_forbidden_destructive_command() {
  local joined="$*"
  local -a forbidden_patterns=(
    'projects[[:space:]]+delete'
    'sql[[:space:]]+instances[[:space:]]+delete'
    'sql[[:space:]]+databases[[:space:]]+delete'
    'storage[[:space:]]+rm'
    'storage[[:space:]]+buckets[[:space:]]+delete'
    'gsutil[[:space:]]+rm'
    'set-iam-policy'
    'iam[[:space:]]+service-accounts[[:space:]]+keys[[:space:]]+create'
    'roles/owner'
    'roles/editor'
    'container[[:space:]]+clusters[[:space:]]+create'
    'compute[[:space:]]+instances[[:space:]]+create'
    'redis[[:space:]]+instances[[:space:]]+create'
    'spanner[[:space:]]+instances[[:space:]]+create'
  )
  local pat
  for pat in "${forbidden_patterns[@]}"; do
    if [[ "$joined" =~ $pat ]]; then
      return 0
    fi
  done
  return 1
}

gcloud_ro() {
  gcloud --quiet --project="$GCP_PROJECT_ID" --impersonate-service-account="$DEPLOYMENT_SERVICE_ACCOUNT" "$@"
}

gcloud_mut() {
  if [[ "$MODE" != "apply" ]]; then
    log_error "SAFETY GUARD VIOLATION: Attempted mutating gcloud command outside --apply mode (mode=${MODE})."
    exit 99
  fi

  if is_forbidden_destructive_command "$*"; then
    log_error "SAFETY GUARD VIOLATION: Blocked forbidden destructive or over-privileged command."
    exit 99
  fi

  gcloud --quiet --project="$GCP_PROJECT_ID" --impersonate-service-account="$DEPLOYMENT_SERVICE_ACCOUNT" "$@"
}

# ------------------------------------------------------------------------------
# Stage 1: Prerequisites, Config Validation, WIF & Impersonation Checks
# ------------------------------------------------------------------------------
validate_sa_email() {
  local var_name="$1"
  local email="$2"

  if [[ "$email" == "adebayoolusola39@gmail.com" || "$email" =~ @gmail\.com$ || "$email" =~ @googlemail\.com$ ]]; then
    log_error "IDENTITY VIOLATION: ${var_name} ('${email}') is a human/consumer Gmail account. Human accounts must NEVER be configured as Google Cloud service accounts or runtime identities."
    return 1
  fi

  if [[ ! "$email" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z0-9-]+\.iam\.gserviceaccount\.com$ ]]; then
    log_error "INVALID SERVICE ACCOUNT: ${var_name} ('${email}') does not match required GCP service account format '<name>@<project-id>.iam.gserviceaccount.com'."
    return 1
  fi

  return 0
}

validate_prerequisites_and_config() {
  log_stage "Validating Prerequisites, Configuration & WIF Security Policy"

  # 1. Required CLI tools
  local missing_tools=()
  local tool
  for tool in gcloud sed grep awk; do
    if ! command -v "$tool" >/dev/null 2>&1; then
      missing_tools+=("$tool")
    fi
  done

  if [[ ${#missing_tools[@]} -gt 0 ]]; then
    log_error "Missing required CLI tools: ${missing_tools[*]}. Install Google Cloud SDK (gcloud) before running."
    exit 3
  fi
  log_ok "Required CLI tools present (gcloud, sed, grep, awk)."

  # 2. Required configuration variables
  local required_vars=(
    "GCP_PROJECT_ID"
    "GCP_PROJECT_NUMBER"
    "GCP_REGION"
    "WIF_POOL_ID"
    "WIF_PROVIDER_ID"
    "WIF_PROVIDER_RESOURCE"
    "WIF_AUDIENCE"
    "WIF_SUBJECT"
    "DEPLOYMENT_SERVICE_ACCOUNT"
    "RUNTIME_SERVICE_ACCOUNT"
    "TELEMETRY_SERVICE_ACCOUNT"
    "MQTT_SERVICE_ACCOUNT"
    "DATABASE_INSTANCE_NAME"
    "GCS_BUCKET_NAME"
    "ARTIFACT_REGISTRY_REPOSITORY"
  )

  local missing_vars=()
  local v
  for v in "${required_vars[@]}"; do
    if [[ -z "${!v:-}" ]]; then
      missing_vars+=("$v")
    fi
  done

  if [[ ${#missing_vars[@]} -gt 0 ]]; then
    log_error "Missing required configuration variables:"
    for v in "${missing_vars[@]}"; do
      log_error "  - ${v}"
    done
    log_error "Set these via environment variables or a chmod 600 file passed to --config <FILE>. Never invent GCP project IDs or service accounts."
    exit 4
  fi

  # 3. Validate numeric project number
  if [[ ! "$GCP_PROJECT_NUMBER" =~ ^[0-9]+$ ]]; then
    log_error "GCP_PROJECT_NUMBER must be numeric (got '${GCP_PROJECT_NUMBER}')."
    exit 4
  fi

  # 4. Validate Service Account email formats & separation of duties
  local sa_invalid=0
  validate_sa_email "DEPLOYMENT_SERVICE_ACCOUNT" "$DEPLOYMENT_SERVICE_ACCOUNT" || sa_invalid=1
  validate_sa_email "RUNTIME_SERVICE_ACCOUNT"    "$RUNTIME_SERVICE_ACCOUNT"    || sa_invalid=1
  validate_sa_email "TELEMETRY_SERVICE_ACCOUNT"  "$TELEMETRY_SERVICE_ACCOUNT"  || sa_invalid=1
  validate_sa_email "MQTT_SERVICE_ACCOUNT"       "$MQTT_SERVICE_ACCOUNT"       || sa_invalid=1
  if [[ "$sa_invalid" -ne 0 ]]; then
    exit 5
  fi

  if [[ "$DEPLOYMENT_SERVICE_ACCOUNT" == "$RUNTIME_SERVICE_ACCOUNT" || \
        "$DEPLOYMENT_SERVICE_ACCOUNT" == "$TELEMETRY_SERVICE_ACCOUNT" || \
        "$DEPLOYMENT_SERVICE_ACCOUNT" == "$MQTT_SERVICE_ACCOUNT" ]]; then
    log_error "SEPARATION OF DUTIES VIOLATION: DEPLOYMENT_SERVICE_ACCOUNT must be strictly separate from runtime/telemetry/MQTT service accounts."
    exit 5
  fi

  if [[ "$RUNTIME_SERVICE_ACCOUNT" == "$TELEMETRY_SERVICE_ACCOUNT" ]]; then
    log_error "SEPARATION OF DUTIES VIOLATION: TELEMETRY_SERVICE_ACCOUNT must be separate from RUNTIME_SERVICE_ACCOUNT so telemetry polling does not inherit remote-dispatch permissions."
    exit 5
  fi

  # 5. Validate WIF Provider Resource consistency
  local expected_provider="projects/${GCP_PROJECT_NUMBER}/locations/global/workloadIdentityPools/${WIF_POOL_ID}/providers/${WIF_PROVIDER_ID}"
  if [[ "$WIF_PROVIDER_RESOURCE" != "$expected_provider" ]]; then
    log_error "WIF_PROVIDER_RESOURCE mismatch. Expected '${expected_provider}', got '${WIF_PROVIDER_RESOURCE}'."
    exit 5
  fi

  # 6. Strictly prohibit long-lived service-account JSON private keys
  if [[ -n "${GOOGLE_APPLICATION_CREDENTIALS:-}" ]]; then
    if [[ ! -f "$GOOGLE_APPLICATION_CREDENTIALS" ]]; then
      log_error "GOOGLE_APPLICATION_CREDENTIALS points to a non-existent file."
      exit 6
    fi
    if grep -Eq '"type"[[:space:]]*:[[:space:]]*"service_account"|"private_key"' "$GOOGLE_APPLICATION_CREDENTIALS"; then
      log_error "SECURITY VIOLATION: GOOGLE_APPLICATION_CREDENTIALS references a long-lived service-account JSON private key. Only Workload Identity Federation ('external_account') credentials are permitted."
      exit 6
    fi
    if ! grep -Eq '"type"[[:space:]]*:[[:space:]]*"external_account"' "$GOOGLE_APPLICATION_CREDENTIALS"; then
      log_error "SECURITY VIOLATION: GOOGLE_APPLICATION_CREDENTIALS must be a WIF 'external_account' credential configuration, not a static key."
      exit 6
    fi
    log_ok "Verified GOOGLE_APPLICATION_CREDENTIALS uses WIF external_account federation (no static private key)."
  fi

  log_ok "All 15 required configuration variables and identity separation rules validated."
}

verify_wif_and_impersonation() {
  log_stage "Verifying WIF Authentication, Trust Conditions & Service-Account Impersonation"

  # 1. Verify active gcloud identity exists
  local active_account=""
  if ! active_account="$(gcloud --quiet auth list --filter="status:ACTIVE" --format="value(account)" 2>/dev/null | head -n 1)"; then
    log_error "Failed to query active gcloud identity. Authenticate via Workload Identity Federation (GitHub OIDC / external_account) first."
    exit 7
  fi

  if [[ -z "$active_account" ]]; then
    log_error "No active authenticated gcloud identity found. Authenticate via Workload Identity Federation before running."
    exit 7
  fi
  log_info "Active outer identity detected: ${active_account}"

  if [[ "$active_account" == "$DEPLOYMENT_SERVICE_ACCOUNT" ]]; then
    log_error "AUTH POLICY VIOLATION: Active outer identity equals DEPLOYMENT_SERVICE_ACCOUNT directly without WIF impersonation. Authenticate as a federated WIF identity and impersonate the deployment SA."
    exit 7
  fi

  if [[ "$active_account" == "adebayoolusola39@gmail.com" ]]; then
    log_warn "Outer identity is human administrator (${active_account}). Ensure human admin uses short-lived impersonation ONLY for bootstrap/audit; CI/CD MUST execute via GitHub OIDC WIF."
    SECURITY_CONCERNS+=("Outer caller is human admin (${active_account}) rather than GitHub OIDC WIF federated principal; acceptable only for audited bootstrap/inspection.")
  fi

  # 2. Verify short-lived access token minting via Service Account impersonation (NEVER print token!)
  if ! gcloud --quiet auth print-access-token --impersonate-service-account="$DEPLOYMENT_SERVICE_ACCOUNT" >/dev/null 2>&1; then
    log_error "IMPERSONATION FAILED: Unable to mint short-lived access token for '${DEPLOYMENT_SERVICE_ACCOUNT}'."
    log_error "Verify roles/iam.workloadIdentityUser (for WIF) or roles/iam.serviceAccountTokenCreator is granted on '${DEPLOYMENT_SERVICE_ACCOUNT}'."
    exit 8
  fi
  log_ok "Short-lived impersonated token verified for deployment SA: ${DEPLOYMENT_SERVICE_ACCOUNT} (token redacted)."

  # 3. Verify project identity, project number, and billing status
  local discovered_number=""
  if ! discovered_number="$(gcloud_ro projects describe "$GCP_PROJECT_ID" --format="value(projectNumber)" 2>/dev/null)"; then
    log_error "Unable to describe GCP project '${GCP_PROJECT_ID}' using impersonated deployment SA."
    exit 8
  fi
  if [[ "$discovered_number" != "$GCP_PROJECT_NUMBER" ]]; then
    log_error "PROJECT NUMBER MISMATCH: Configured GCP_PROJECT_NUMBER=${GCP_PROJECT_NUMBER}, but GCP returned ${discovered_number} for project '${GCP_PROJECT_ID}'."
    exit 8
  fi
  log_ok "Verified GCP Project '${GCP_PROJECT_ID}' (projectNumber=${discovered_number})."
  RECORDED_IDENTIFIERS+=("project:${GCP_PROJECT_ID}:${discovered_number}")

  local billing_enabled=""
  billing_enabled="$(gcloud_ro billing projects describe "$GCP_PROJECT_ID" --format="value(billingEnabled)" 2>/dev/null || echo "UNKNOWN")"
  if [[ "$billing_enabled" != "True" && "$billing_enabled" != "true" ]]; then
    log_warn "Billing status for '${GCP_PROJECT_ID}' is '${billing_enabled}'."
    if [[ "$MODE" == "apply" ]]; then
      log_error "Cannot run --apply while billing is not confirmed enabled (status=${billing_enabled})."
      exit 8
    fi
    REMEDIATION_ITEMS+=("Project '${GCP_PROJECT_ID}' billing status is '${billing_enabled}'; billing must be active before Phase 1.")
  else
    log_ok "Billing enabled verified on project '${GCP_PROJECT_ID}'."
  fi

  # 4. Inspect WIF Pool & Provider and enforce narrow GitHub repo/branch trust condition
  if ! gcloud_ro iam workload-identity-pools describe "$WIF_POOL_ID" --location="global" --format="value(name)" >/dev/null 2>&1; then
    log_error "WIF pool '${WIF_POOL_ID}' not found or inaccessible in project '${GCP_PROJECT_ID}'."
    exit 8
  fi
  log_ok "Verified WIF Pool '${WIF_POOL_ID}' exists."

  local provider_condition=""
  if ! provider_condition="$(gcloud_ro iam workload-identity-pools providers describe "$WIF_PROVIDER_ID" \
      --location="global" --workload-identity-pool="$WIF_POOL_ID" \
      --format="value(attributeCondition)" 2>/dev/null)"; then
    log_error "WIF provider '${WIF_PROVIDER_ID}' not found in pool '${WIF_POOL_ID}'."
    exit 8
  fi

  if [[ -z "$provider_condition" ]]; then
    log_error "WIF TRUST VIOLATION: Provider '${WIF_PROVIDER_ID}' has an EMPTY attributeCondition (unrestricted trust). Restrict to '${GITHUB_REPOSITORY}' and '${GITHUB_ALLOWED_BRANCH_REF}'."
    exit 8
  fi

  if [[ "$provider_condition" != *"$GITHUB_REPOSITORY"* ]]; then
    log_error "WIF TRUST VIOLATION: Provider attributeCondition does not restrict repository to '${GITHUB_REPOSITORY}'."
    exit 8
  fi

  if [[ "$provider_condition" != *"$GITHUB_ALLOWED_BRANCH_REF"* ]]; then
    log_warn "WIF Provider attributeCondition restricts repo '${GITHUB_REPOSITORY}' but does not reference '${GITHUB_ALLOWED_BRANCH_REF}'."
    SECURITY_CONCERNS+=("WIF provider '${WIF_PROVIDER_ID}' attributeCondition does not explicitly lock branch to '${GITHUB_ALLOWED_BRANCH_REF}'.")
  else
    log_ok "Verified WIF Provider '${WIF_PROVIDER_ID}' restricts trust to repo '${GITHUB_REPOSITORY}' and ref '${GITHUB_ALLOWED_BRANCH_REF}'."
  fi

  RECORDED_IDENTIFIERS+=("wif_provider:${WIF_PROVIDER_RESOURCE}")
}

# ------------------------------------------------------------------------------
# Resource Inspection Helpers (Strictly Read-Only)
# ------------------------------------------------------------------------------
api_is_enabled() {
  local api="$1"
  gcloud_ro services list --enabled --filter="config.name=${api}" --format="value(config.name)" 2>/dev/null | grep -qx "$api"
}

sa_exists() {
  local sa_email="$1"
  gcloud_ro iam service-accounts describe "$sa_email" --format="value(email)" >/dev/null 2>&1
}

ar_repo_exists() {
  gcloud_ro artifacts repositories describe "$ARTIFACT_REGISTRY_REPOSITORY" --location="$GCP_REGION" --format="value(name)" >/dev/null 2>&1
}

vpc_exists() {
  gcloud_ro compute networks describe "$VPC_NETWORK_NAME" --format="value(name)" >/dev/null 2>&1
}

subnet_exists() {
  gcloud_ro compute networks subnets describe "$VPC_SUBNET_NAME" --region="$GCP_REGION" --format="value(name)" >/dev/null 2>&1
}

psa_range_exists() {
  gcloud_ro compute addresses describe "$PSA_RANGE_NAME" --global --format="value(name)" >/dev/null 2>&1
}

psa_peering_exists() {
  gcloud_ro services vpc-peerings list --network="$VPC_NETWORK_NAME" --format="value(service)" 2>/dev/null | grep -q "servicenetworking.googleapis.com"
}

cloudsql_exists() {
  gcloud_ro sql instances describe "$DATABASE_INSTANCE_NAME" --format="value(name)" >/dev/null 2>&1
}

cloudsql_db_exists() {
  gcloud_ro sql databases describe "$DATABASE_NAME" --instance="$DATABASE_INSTANCE_NAME" --format="value(name)" >/dev/null 2>&1
}

gcs_bucket_exists() {
  gcloud_ro storage buckets describe "gs://${GCS_BUCKET_NAME}" --format="value(name)" >/dev/null 2>&1
}

secret_exists() {
  local secret_name="$1"
  gcloud_ro secrets describe "$secret_name" --format="value(name)" >/dev/null 2>&1
}

cloudrun_service_exists() {
  gcloud_ro run services describe "$CLOUD_RUN_SERVICE_NAME" --region="$GCP_REGION" --format="value(metadata.name)" >/dev/null 2>&1
}

cloudrun_job_exists() {
  local job_name="$1"
  gcloud_ro run jobs describe "$job_name" --region="$GCP_REGION" --format="value(metadata.name)" >/dev/null 2>&1
}

pubsub_topic_exists() {
  local topic="$1"
  gcloud_ro pubsub topics describe "$topic" --format="value(name)" >/dev/null 2>&1
}

pubsub_sub_exists() {
  local sub="$1"
  gcloud_ro pubsub subscriptions describe "$sub" --format="value(name)" >/dev/null 2>&1
}

scheduler_job_exists() {
  local job="$1"
  gcloud_ro scheduler jobs describe "$job" --location="$GCP_REGION" --format="value(name)" >/dev/null 2>&1
}

# ------------------------------------------------------------------------------
# Phase 0 — Read-Only Infrastructure Inspection
# ------------------------------------------------------------------------------
run_phase0_inspect() {
  log_stage "Phase 0: Read-Only GCP Infrastructure Discovery (Zero Mutations)"

  # Reset inspection arrays
  REUSED_RESOURCES=()
  MISSING_RESOURCES=()

  # 1. Enabled APIs
  local enabled_apis_count=0 missing_apis_count=0 api
  for api in "${REQUIRED_APIS[@]}"; do
    if api_is_enabled "$api"; then
      enabled_apis_count=$((enabled_apis_count + 1))
    else
      missing_apis_count=$((missing_apis_count + 1))
      MISSING_RESOURCES+=("api:${api}")
    fi
  done
  log_info "Required APIs: ${enabled_apis_count} enabled, ${missing_apis_count} missing."

  # 2. Service Accounts
  local sa
  for sa in "$DEPLOYMENT_SERVICE_ACCOUNT" "$RUNTIME_SERVICE_ACCOUNT" "$TELEMETRY_SERVICE_ACCOUNT" "$MQTT_SERVICE_ACCOUNT"; do
    if sa_exists "$sa"; then
      log_ok "Service Account exists (reusable): ${sa}"
      REUSED_RESOURCES+=("service-account:${sa}")
    else
      log_info "Service Account missing: ${sa}"
      MISSING_RESOURCES+=("service-account:${sa}")
    fi
  done

  # 3. Artifact Registry
  if ar_repo_exists; then
    log_ok "Artifact Registry exists (reusable): ${ARTIFACT_REGISTRY_REPOSITORY} (${GCP_REGION})"
    REUSED_RESOURCES+=("artifact-registry:${GCP_REGION}/${ARTIFACT_REGISTRY_REPOSITORY}")
  else
    log_info "Artifact Registry missing: ${ARTIFACT_REGISTRY_REPOSITORY} (${GCP_REGION})"
    MISSING_RESOURCES+=("artifact-registry:${GCP_REGION}/${ARTIFACT_REGISTRY_REPOSITORY}")
  fi

  # 4. VPC, Subnet & Private Service Access
  if vpc_exists; then
    log_ok "VPC exists (reusable): ${VPC_NETWORK_NAME}"
    REUSED_RESOURCES+=("vpc:${VPC_NETWORK_NAME}")
  else
    log_info "VPC missing: ${VPC_NETWORK_NAME}"
    MISSING_RESOURCES+=("vpc:${VPC_NETWORK_NAME}")
  fi

  if subnet_exists; then
    log_ok "Subnet exists (reusable): ${VPC_SUBNET_NAME} (${GCP_REGION})"
    REUSED_RESOURCES+=("subnet:${VPC_SUBNET_NAME}")
  else
    log_info "Subnet missing: ${VPC_SUBNET_NAME} (${VPC_SUBNET_CIDR})"
    MISSING_RESOURCES+=("subnet:${VPC_SUBNET_NAME}")
  fi

  if psa_range_exists && psa_peering_exists; then
    log_ok "Private Service Access peering active on VPC '${VPC_NETWORK_NAME}'."
    REUSED_RESOURCES+=("psa-peering:${VPC_NETWORK_NAME}/${PSA_RANGE_NAME}")
  else
    log_info "Private Service Access range/peering missing on VPC '${VPC_NETWORK_NAME}'."
    MISSING_RESOURCES+=("psa-peering:${VPC_NETWORK_NAME}/${PSA_RANGE_NAME}")
  fi

  # 5. Cloud SQL PostgreSQL
  if cloudsql_exists; then
    local sql_tier sql_ver sql_ip_pub
    sql_tier="$(gcloud_ro sql instances describe "$DATABASE_INSTANCE_NAME" --format="value(settings.tier)" 2>/dev/null || echo "unknown")"
    sql_ver="$(gcloud_ro sql instances describe "$DATABASE_INSTANCE_NAME" --format="value(databaseVersion)" 2>/dev/null || echo "unknown")"
    sql_ip_pub="$(gcloud_ro sql instances describe "$DATABASE_INSTANCE_NAME" --format="value(settings.ipConfiguration.ipv4Enabled)" 2>/dev/null || echo "unknown")"
    log_ok "Cloud SQL instance exists (reusable): ${DATABASE_INSTANCE_NAME} (version=${sql_ver}, tier=${sql_tier}, publicIP=${sql_ip_pub})"
    REUSED_RESOURCES+=("cloudsql:${DATABASE_INSTANCE_NAME}:${sql_ver}:${sql_tier}")
    if [[ "$sql_ip_pub" == "True" || "$sql_ip_pub" == "true" ]]; then
      SECURITY_CONCERNS+=("Cloud SQL instance '${DATABASE_INSTANCE_NAME}' currently has Public IP enabled; private IP only is recommended.")
      REMEDIATION_ITEMS+=("Disable public IP on Cloud SQL '${DATABASE_INSTANCE_NAME}' after verifying private VPC connectivity.")
    fi
  else
    log_info "Cloud SQL instance missing: ${DATABASE_INSTANCE_NAME} (proposed ${DATABASE_VERSION}, ${DATABASE_TIER}, ${DATABASE_STORAGE_GB}GB SSD)"
    MISSING_RESOURCES+=("cloudsql:${DATABASE_INSTANCE_NAME}")
  fi

  # 6. Cloud Storage
  if gcs_bucket_exists; then
    local ubla pap
    ubla="$(gcloud_ro storage buckets describe "gs://${GCS_BUCKET_NAME}" --format="value(uniform_bucket_level_access)" 2>/dev/null || echo "unknown")"
    pap="$(gcloud_ro storage buckets describe "gs://${GCS_BUCKET_NAME}" --format="value(public_access_prevention)" 2>/dev/null || echo "unknown")"
    log_ok "Cloud Storage bucket exists (reusable): gs://${GCS_BUCKET_NAME} (UBLA=${ubla}, PAP=${pap})"
    REUSED_RESOURCES+=("gcs-bucket:${GCS_BUCKET_NAME}")
    if [[ "$ubla" != "True" && "$ubla" != "true" ]]; then
      SECURITY_CONCERNS+=("Bucket gs://${GCS_BUCKET_NAME} does not have Uniform Bucket-Level Access enabled.")
    fi
    if [[ "$pap" != "enforced" ]]; then
      SECURITY_CONCERNS+=("Bucket gs://${GCS_BUCKET_NAME} does not have Public Access Prevention enforced.")
    fi
  else
    log_info "Cloud Storage bucket missing: gs://${GCS_BUCKET_NAME}"
    MISSING_RESOURCES+=("gcs-bucket:${GCS_BUCKET_NAME}")
  fi

  # 7. Secret Manager (metadata only — NEVER reads versions!)
  local existing_secrets=0 missing_secrets=0 s
  for s in "${CORE_SECRET_CONTAINERS[@]}" "${POLLER_DB_SECRET_CONTAINERS[@]}" "${EMQX_SECRET_CONTAINERS[@]}" "${MANUFACTURER_SECRET_CONTAINERS[@]}"; do
    if secret_exists "$s"; then
      existing_secrets=$((existing_secrets + 1))
    else
      missing_secrets=$((missing_secrets + 1))
    fi
  done
  log_info "Secret Manager containers: ${existing_secrets} existing, ${missing_secrets} missing (values never read)."
  if [[ "$missing_secrets" -gt 0 ]]; then
    MISSING_RESOURCES+=("secret-manager-containers:${missing_secrets}-missing")
  else
    REUSED_RESOURCES+=("secret-manager-containers:all-${existing_secrets}-present")
  fi

  # 8. Cloud Run Service
  if cloudrun_service_exists; then
    log_ok "Cloud Run service exists (reusable): ${CLOUD_RUN_SERVICE_NAME} (${GCP_REGION})"
    REUSED_RESOURCES+=("cloud-run-service:${CLOUD_RUN_SERVICE_NAME}")
  else
    log_info "Cloud Run service not yet created: ${CLOUD_RUN_SERVICE_NAME} (${GCP_REGION})"
    MISSING_RESOURCES+=("cloud-run-service:${CLOUD_RUN_SERVICE_NAME}")
  fi

  # 9. Pub/Sub Topics & Subscriptions
  local existing_topics=0 missing_topics=0 t
  for t in "$PUBSUB_DLQ_TOPIC" "${PUBSUB_TOPICS[@]}"; do
    if pubsub_topic_exists "$t"; then
      existing_topics=$((existing_topics + 1))
    else
      missing_topics=$((missing_topics + 1))
    fi
  done
  log_info "Pub/Sub topics: ${existing_topics} existing, ${missing_topics} missing."
  [[ "$missing_topics" -gt 0 ]] && MISSING_RESOURCES+=("pubsub-topics:${missing_topics}-missing") || REUSED_RESOURCES+=("pubsub-topics:all-${existing_topics}-present")

  # 10. Cloud Run Jobs & Cloud Scheduler
  local j
  for j in "$CLOUD_RUN_POLLER_JOB_NAME" "$CLOUD_RUN_LIFECYCLE_JOB_NAME"; do
    if cloudrun_job_exists "$j"; then
      log_ok "Cloud Run Job exists (reusable): ${j}"
      REUSED_RESOURCES+=("cloud-run-job:${j}")
    else
      log_info "Cloud Run Job missing: ${j}"
      MISSING_RESOURCES+=("cloud-run-job:${j}")
    fi
  done

  for j in "$SCHEDULER_POLLER_JOB_NAME" "$SCHEDULER_LIFECYCLE_JOB_NAME"; do
    if scheduler_job_exists "$j"; then
      log_ok "Cloud Scheduler job exists (reusable): ${j}"
      REUSED_RESOURCES+=("cloud-scheduler:${j}")
    else
      log_info "Cloud Scheduler job missing: ${j}"
      MISSING_RESOURCES+=("cloud-scheduler:${j}")
    fi
  done

  # 11. EMQX Deployment Evidence
  local emqx_evidence="none"
  if [[ -n "$EMQX_BROKER_ENDPOINT" ]]; then
    emqx_evidence="configured-endpoint"
  elif secret_exists "lyra-emqx-broker-username"; then
    emqx_evidence="secret-container-present"
  fi
  log_info "EMQX external MQTT broker evidence: ${emqx_evidence} (EMQX is NEVER hosted inside Cloud Run or auto-provisioned on GKE/GCE)."
}

# ------------------------------------------------------------------------------
# Plan & Pre-Billable Cost Summary (Zero Mutations)
# ------------------------------------------------------------------------------
print_cost_and_plan_summary() {
  log_stage "Execution Plan & Pre-Billable Cost Summary (Mode: ${MODE}, Phase: ${SELECTED_PHASE})"

  cat <<EOF
------------------------------------------------------------------------------
TARGET IDENTITY & ENVIRONMENT SUMMARY
------------------------------------------------------------------------------
  GCP Project ID:              ${GCP_PROJECT_ID}
  GCP Project Number:          ${GCP_PROJECT_NUMBER}
  Target Region:               ${GCP_REGION}
  WIF Pool / Provider:         ${WIF_POOL_ID} / ${WIF_PROVIDER_ID}
  WIF Provider Resource:       ${WIF_PROVIDER_RESOURCE}
  WIF Audience:                ${WIF_AUDIENCE}
  WIF Subject:                 ${WIF_SUBJECT}
  GitHub Repo / Branch Trust:  ${GITHUB_REPOSITORY} (${GITHUB_ALLOWED_BRANCH_REF})
  Deployment Service Account:  ${DEPLOYMENT_SERVICE_ACCOUNT}
  Runtime Service Account:     ${RUNTIME_SERVICE_ACCOUNT}
  Telemetry Service Account:   ${TELEMETRY_SERVICE_ACCOUNT}
  MQTT Service Account:        ${MQTT_SERVICE_ACCOUNT}

------------------------------------------------------------------------------
PROPOSED DATABASE CONFIGURATION (SEPARATELY GATED BY --approve-cloudsql)
------------------------------------------------------------------------------
  Instance Name:               ${DATABASE_INSTANCE_NAME}
  Engine Version:              ${DATABASE_VERSION} (native PG partitioning; no TimescaleDB assumed)
  Compute Tier:                ${DATABASE_TIER}
  Storage:                     ${DATABASE_STORAGE_GB} GB SSD (auto-increase cap ${DATABASE_STORAGE_MAX_GB} GB)
  Availability:                ${DATABASE_AVAILABILITY_TYPE}
  Networking:                  Private IP via VPC '${VPC_NETWORK_NAME}' (Public IP DISABLED)
  Backups / PITR:              Automated daily backups (14d) + PITR (7d transaction logs)
  Cloud SQL Cost Approved?:    ${APPROVE_CLOUDSQL}

------------------------------------------------------------------------------
ESTIMATED MONTHLY RECURRING COSTS (${GCP_REGION}, USD — Planning Estimates)
------------------------------------------------------------------------------
  Cloud Run (${CLOUD_RUN_SERVICE_NAME}, min=0, max=${CLOUD_RUN_MAX_INSTANCES}):  ~\$5 - \$25 / mo (scale-to-zero)
  Cloud SQL (${DATABASE_TIER}, ${DATABASE_STORAGE_GB}GB SSD, ${DATABASE_AVAILABILITY_TYPE}):     ~\$55 - \$75 / mo (~\$115+ if REGIONAL HA)
  VPC / Private Service Access / Direct VPC Egress:        ~\$0 - \$5 / mo
  Artifact Registry (${ARTIFACT_REGISTRY_REPOSITORY}, <5 GB):                 ~\$0.50 / mo
  Cloud Storage (${GCS_BUCKET_NAME}, private + lifecycle):  ~\$1 - \$5 / mo
  Secret Manager (~32 secret containers, active versions): ~\$2 - \$4 / mo
  Pub/Sub (6 operational topics + DLQ, low/med volume):    ~\$1 - \$5 / mo
  Cloud Scheduler (2 jobs — within 3-job free tier):       ~\$0 / mo
  Cloud Run Jobs (poller + lifecycle scheduled runs):      ~\$2 - \$10 / mo
  Cloud Logging & Monitoring (baseline alerts/metrics):    ~\$0 - \$10 / mo
  EMQX MQTT Broker (SEPARATE Phase 3 — NOT provisioned):   \$0 now (managed EMQX Cloud ~\$0-\$199+/mo)
  Deferred (BigQuery, Redis/Memorystore, GKE, Spanner):    \$0 (NOT provisioned)
  ----------------------------------------------------------------------------
  TOTAL ESTIMATED INITIAL GCP INFRASTRUCTURE:              ~\$67 - \$140 / mo
------------------------------------------------------------------------------
EOF

  echo "EXISTING RESOURCES TO BE REUSED (${#REUSED_RESOURCES[@]}):"
  if [[ ${#REUSED_RESOURCES[@]} -eq 0 ]]; then
    echo "  (none detected)"
  else
    local item
    for item in "${REUSED_RESOURCES[@]}"; do echo "  [REUSE]   ${item}"; done
  fi

  echo ""
  echo "MISSING RESOURCES PROPOSED FOR CREATION (${#MISSING_RESOURCES[@]}):"
  if [[ ${#MISSING_RESOURCES[@]} -eq 0 ]]; then
    echo "  (none — target phase resources already present)"
  else
    local item
    for item in "${MISSING_RESOURCES[@]}"; do echo "  [CREATE]  ${item}"; done
  fi

  echo ""
  echo "UNRESOLVED PREREQUISITES / SECURITY NOTES (${#REMEDIATION_ITEMS[@]} remediation, ${#SECURITY_CONCERNS[@]} security):"
  local r
  for r in "${REMEDIATION_ITEMS[@]}"; do echo "  [REMED]   ${r}"; done
  for r in "${SECURITY_CONCERNS[@]}";  do echo "  [SEC]     ${r}"; done
  if [[ -z "$CLOUD_RUN_IMAGE_DIGEST" ]]; then
    echo "  [MANUAL]  CLOUD_RUN_IMAGE_DIGEST not supplied; script will NOT build or deploy app code."
  fi
  echo "  [MANUAL]  Secret Manager containers are created EMPTY; populate secret values out-of-band."
  echo "  [MANUAL]  Existing SQLite file (solar_intelligence.db) is preserved; no unapproved data migration."
}

# ------------------------------------------------------------------------------
# Confirmation Gates
# ------------------------------------------------------------------------------
require_cloudsql_approval() {
  local action_desc="$1"
  if [[ "$APPROVE_CLOUDSQL" == "yes" || "$APPROVE_CLOUDSQL" == "true" ]]; then
    log_ok "Separate Cloud SQL cost approval confirmed (--approve-cloudsql / CONFIRM_CLOUDSQL_COST=yes)."
    return 0
  fi

  if [[ "$NON_INTERACTIVE" == "true" || ! -t 0 ]]; then
    log_warn "CLOUDSQL GATE BLOCKED: '${action_desc}' requires explicit separate approval."
    log_warn "Re-run with --approve-cloudsql (or CONFIRM_CLOUDSQL_COST=yes) after reviewing tier (${DATABASE_TIER}) and storage (${DATABASE_STORAGE_GB}GB SSD)."
    MANUAL_CONFIG_ITEMS+=("Cloud SQL '${DATABASE_INSTANCE_NAME}' skipped: requires explicit --approve-cloudsql cost confirmation.")
    return 1
  fi

  echo ""
  echo "SEPARATE APPROVAL REQUIRED FOR CLOUD SQL (${action_desc}):"
  echo "  Instance: ${DATABASE_INSTANCE_NAME} | Engine: ${DATABASE_VERSION}"
  echo "  Tier: ${DATABASE_TIER} | Storage: ${DATABASE_STORAGE_GB}GB SSD (max ${DATABASE_STORAGE_MAX_GB}GB) | Availability: ${DATABASE_AVAILABILITY_TYPE}"
  echo "  Estimated recurring cost: ~\$55 - \$75/month (${GCP_REGION})"
  printf "Type 'APPROVE-CLOUDSQL' to proceed (anything else skips Cloud SQL): "
  local reply=""
  read -r reply
  if [[ "$reply" == "APPROVE-CLOUDSQL" ]]; then
    APPROVE_CLOUDSQL="yes"
    return 0
  fi

  log_warn "Cloud SQL approval declined. Skipping Cloud SQL provisioning safely."
  MANUAL_CONFIG_ITEMS+=("Cloud SQL '${DATABASE_INSTANCE_NAME}' skipped by operator at confirmation prompt.")
  return 1
}

# ------------------------------------------------------------------------------
# Phase 1 — Core Infrastructure Provisioning (Idempotent)
# ------------------------------------------------------------------------------
run_phase1_apply() {
  log_stage "Phase 1: Core Infrastructure (APIs, IAM SAs, Artifact Registry, VPC/PSA, Cloud SQL, GCS, Secret Manager, Cloud Run, Observability)"

  # 1.1 Enable Required APIs
  log_info "Step 1.1: Enabling missing Google Cloud APIs..."
  local apis_to_enable=() api
  for api in "${REQUIRED_APIS[@]}"; do
    if ! api_is_enabled "$api"; then
      apis_to_enable+=("$api")
    fi
  done
  if [[ ${#apis_to_enable[@]} -gt 0 ]]; then
    gcloud_mut services enable "${apis_to_enable[@]}"
    CREATED_RESOURCES+=("apis:${#apis_to_enable[@]}-enabled")
    log_ok "Enabled ${#apis_to_enable[@]} required APIs."
  else
    log_ok "All ${#REQUIRED_APIS[@]} required APIs already enabled (reused)."
  fi

  # 1.2 Create or reuse dedicated application/worker Service Accounts
  log_info "Step 1.2: Ensuring dedicated runtime, telemetry, and MQTT service accounts..."
  ensure_service_account() {
    local sa_email="$1"
    local display_name="$2"
    local sa_id="${sa_email%@*}"
    if sa_exists "$sa_email"; then
      log_ok "Reusing existing service account: ${sa_email}"
    else
      gcloud_mut iam service-accounts create "$sa_id" --display-name="$display_name"
      CREATED_RESOURCES+=("service-account:${sa_email}")
      log_ok "Created service account: ${sa_email}"
    fi
    RECORDED_IDENTIFIERS+=("sa:${sa_email}")
  }

  ensure_service_account "$RUNTIME_SERVICE_ACCOUNT"   "LYRA Cloud Run Application Runtime"
  ensure_service_account "$TELEMETRY_SERVICE_ACCOUNT" "LYRA Telemetry Polling & Ingestion Worker"
  ensure_service_account "$MQTT_SERVICE_ACCOUNT"      "LYRA EMQX MQTT Broker Integration"

  # 1.3 Artifact Registry (Private Docker Repository with Immutable Tags)
  log_info "Step 1.3: Ensuring private Artifact Registry Docker repository..."
  if ar_repo_exists; then
    log_ok "Reusing existing Artifact Registry repo: ${ARTIFACT_REGISTRY_REPOSITORY}"
  else
    gcloud_mut artifacts repositories create "$ARTIFACT_REGISTRY_REPOSITORY" \
      --repository-format="docker" \
      --location="$GCP_REGION" \
      --description="LYRA Solar Performance Intelligence private container images" \
      --immutable-tags
    CREATED_RESOURCES+=("artifact-registry:${GCP_REGION}/${ARTIFACT_REGISTRY_REPOSITORY}")
    log_ok "Created Artifact Registry repo: ${ARTIFACT_REGISTRY_REPOSITORY} (immutable tags enabled)."
  fi
  RECORDED_IDENTIFIERS+=("ar:${GCP_REGION}-docker.pkg.dev/${GCP_PROJECT_ID}/${ARTIFACT_REGISTRY_REPOSITORY}")

  # Repo-scoped IAM (additive only — never set-iam-policy)
  gcloud_mut artifacts repositories add-iam-policy-binding "$ARTIFACT_REGISTRY_REPOSITORY" \
    --location="$GCP_REGION" \
    --member="serviceAccount:${DEPLOYMENT_SERVICE_ACCOUNT}" \
    --role="roles/artifactregistry.writer" >/dev/null
  gcloud_mut artifacts repositories add-iam-policy-binding "$ARTIFACT_REGISTRY_REPOSITORY" \
    --location="$GCP_REGION" \
    --member="serviceAccount:${RUNTIME_SERVICE_ACCOUNT}" \
    --role="roles/artifactregistry.reader" >/dev/null
  gcloud_mut artifacts repositories add-iam-policy-binding "$ARTIFACT_REGISTRY_REPOSITORY" \
    --location="$GCP_REGION" \
    --member="serviceAccount:${TELEMETRY_SERVICE_ACCOUNT}" \
    --role="roles/artifactregistry.reader" >/dev/null
  log_ok "Applied least-privilege repository-scoped Artifact Registry IAM bindings."

  # 1.4 VPC, Application Subnet & Private Service Access
  log_info "Step 1.4: Ensuring VPC '${VPC_NETWORK_NAME}', subnet '${VPC_SUBNET_NAME}', and Private Service Access..."
  if vpc_exists; then
    log_ok "Reusing existing VPC: ${VPC_NETWORK_NAME}"
  else
    gcloud_mut compute networks create "$VPC_NETWORK_NAME" --subnet-mode="custom"
    CREATED_RESOURCES+=("vpc:${VPC_NETWORK_NAME}")
    log_ok "Created custom VPC: ${VPC_NETWORK_NAME}"
  fi

  if subnet_exists; then
    log_ok "Reusing existing subnet: ${VPC_SUBNET_NAME} (${GCP_REGION})"
  else
    gcloud_mut compute networks subnets create "$VPC_SUBNET_NAME" \
      --network="$VPC_NETWORK_NAME" \
      --region="$GCP_REGION" \
      --range="$VPC_SUBNET_CIDR" \
      --enable-private-ip-google-access
    CREATED_RESOURCES+=("subnet:${VPC_SUBNET_NAME}:${VPC_SUBNET_CIDR}")
    log_ok "Created subnet: ${VPC_SUBNET_NAME} (${VPC_SUBNET_CIDR}, Private Google Access enabled)."
  fi

  local psa_prefix_len="${PSA_RANGE_CIDR#*/}"
  local psa_base_ip="${PSA_RANGE_CIDR%/*}"
  if psa_range_exists; then
    log_ok "Reusing existing Private Service Access range: ${PSA_RANGE_NAME}"
  else
    gcloud_mut compute addresses create "$PSA_RANGE_NAME" \
      --global \
      --purpose="VPC_PEERING" \
      --addresses="$psa_base_ip" \
      --prefix-length="$psa_prefix_len" \
      --network="$VPC_NETWORK_NAME"
    CREATED_RESOURCES+=("psa-range:${PSA_RANGE_NAME}:${PSA_RANGE_CIDR}")
    log_ok "Allocated Private Service Access range: ${PSA_RANGE_NAME} (${PSA_RANGE_CIDR})."
  fi

  if psa_peering_exists; then
    log_ok "Reusing existing Private Service Access peering to servicenetworking.googleapis.com."
  else
    gcloud_mut services vpc-peerings connect \
      --service="servicenetworking.googleapis.com" \
      --ranges="$PSA_RANGE_NAME" \
      --network="$VPC_NETWORK_NAME"
    CREATED_RESOURCES+=("psa-peering:${VPC_NETWORK_NAME}")
    log_ok "Established Private Service Access peering on VPC '${VPC_NETWORK_NAME}'."
  fi

  # 1.5 Cloud SQL PostgreSQL 16 (Separately Gated!)
  log_info "Step 1.5: Cloud SQL PostgreSQL 16 (${DATABASE_INSTANCE_NAME}) — checking separate cost approval gate..."
  if cloudsql_exists; then
    local existing_tier
    existing_tier="$(gcloud_ro sql instances describe "$DATABASE_INSTANCE_NAME" --format="value(settings.tier)" 2>/dev/null || echo "")"
    if [[ -n "$existing_tier" && "$existing_tier" != "$DATABASE_TIER" ]]; then
      log_warn "Existing Cloud SQL '${DATABASE_INSTANCE_NAME}' tier (${existing_tier}) differs from requested (${DATABASE_TIER})."
      if require_cloudsql_approval "resize ${DATABASE_INSTANCE_NAME} from ${existing_tier} to ${DATABASE_TIER}"; then
        gcloud_mut sql instances patch "$DATABASE_INSTANCE_NAME" --tier="$DATABASE_TIER"
        MODIFIED_RESOURCES+=("cloudsql-tier:${DATABASE_INSTANCE_NAME}:${existing_tier}->${DATABASE_TIER}")
        log_ok "Resized Cloud SQL '${DATABASE_INSTANCE_NAME}' to ${DATABASE_TIER}."
      fi
    else
      log_ok "Reusing existing Cloud SQL instance '${DATABASE_INSTANCE_NAME}' (tier=${existing_tier:-verified})."
    fi
  else
    if require_cloudsql_approval "create Cloud SQL ${DATABASE_VERSION} instance '${DATABASE_INSTANCE_NAME}'"; then
      gcloud_mut sql instances create "$DATABASE_INSTANCE_NAME" \
        --database-version="$DATABASE_VERSION" \
        --tier="$DATABASE_TIER" \
        --region="$GCP_REGION" \
        --storage-type="SSD" \
        --storage-size="${DATABASE_STORAGE_GB}GB" \
        --storage-auto-increase \
        --storage-auto-increase-limit="$DATABASE_STORAGE_MAX_GB" \
        --availability-type="$DATABASE_AVAILABILITY_TYPE" \
        --network="projects/${GCP_PROJECT_ID}/global/networks/${VPC_NETWORK_NAME}" \
        --no-assign-ip \
        --backup-start-time="02:00" \
        --enable-point-in-time-recovery \
        --retained-backups-count="14" \
        --retained-transaction-log-days="7" \
        --database-flags="cloudsql.iam_authentication=on,log_checkpoints=on,log_connections=on,log_disconnections=on" \
        --deletion-protection
      CREATED_RESOURCES+=("cloudsql:${DATABASE_INSTANCE_NAME}:${DATABASE_VERSION}:${DATABASE_TIER}")
      log_ok "Created private Cloud SQL PostgreSQL 16 instance: ${DATABASE_INSTANCE_NAME} (public IP disabled, PITR & deletion protection enabled)."
    fi
  fi

  # Ensure logical database & IAM database users if Cloud SQL exists
  if cloudsql_exists; then
    if ! cloudsql_db_exists; then
      gcloud_mut sql databases create "$DATABASE_NAME" --instance="$DATABASE_INSTANCE_NAME" --charset="UTF8"
      CREATED_RESOURCES+=("cloudsql-db:${DATABASE_INSTANCE_NAME}/${DATABASE_NAME}")
      log_ok "Created PostgreSQL database '${DATABASE_NAME}'."
    else
      log_ok "Reusing existing PostgreSQL database '${DATABASE_NAME}'."
    fi

    # Separate IAM database users for runtime app and telemetry poller
    local db_sa db_iam_user
    for db_sa in "$RUNTIME_SERVICE_ACCOUNT" "$TELEMETRY_SERVICE_ACCOUNT"; do
      db_iam_user="${db_sa%.gserviceaccount.com}"
      if ! gcloud_ro sql users list --instance="$DATABASE_INSTANCE_NAME" --format="value(name)" 2>/dev/null | grep -qx "$db_iam_user"; then
        gcloud_mut sql users create "$db_iam_user" --instance="$DATABASE_INSTANCE_NAME" --type="CLOUD_IAM_SERVICE_ACCOUNT"
        CREATED_RESOURCES+=("cloudsql-iam-user:${db_iam_user}")
      fi
    done

    # Grant least-privilege Cloud SQL connector roles to runtime and telemetry SAs
    local sql_sa
    for sql_sa in "$RUNTIME_SERVICE_ACCOUNT" "$TELEMETRY_SERVICE_ACCOUNT"; do
      gcloud_mut projects add-iam-policy-binding "$GCP_PROJECT_ID" \
        --member="serviceAccount:${sql_sa}" \
        --role="roles/cloudsql.client" \
        --condition="expression=resource.name=='projects/${GCP_PROJECT_ID}/instances/${DATABASE_INSTANCE_NAME}',title=lyra_sql_instance_scope,description=Restrict Cloud SQL connectivity to ${DATABASE_INSTANCE_NAME}" >/dev/null
      gcloud_mut projects add-iam-policy-binding "$GCP_PROJECT_ID" \
        --member="serviceAccount:${sql_sa}" \
        --role="roles/cloudsql.instanceUser" \
        --condition="expression=resource.name=='projects/${GCP_PROJECT_ID}/instances/${DATABASE_INSTANCE_NAME}',title=lyra_sql_iam_login_scope,description=Allow IAM DB login only on ${DATABASE_INSTANCE_NAME}" >/dev/null
    done
    RECORDED_IDENTIFIERS+=("cloudsql:${GCP_PROJECT_ID}:${GCP_REGION}:${DATABASE_INSTANCE_NAME}")
    MANUAL_CONFIG_ITEMS+=("Run logical schema bootstrap SQL (identity, tenancy, manufacturers, devices, integrations, telemetry, diagnostics, dispatch, analytics, billing, audit) and least-privilege DB role grants on '${DATABASE_NAME}'.")
  fi

  # 1.6 Private Cloud Storage Bucket + Lifecycle Policy
  log_info "Step 1.6: Ensuring private Cloud Storage bucket 'gs://${GCS_BUCKET_NAME}'..."
  if gcs_bucket_exists; then
    log_ok "Reusing existing Cloud Storage bucket: gs://${GCS_BUCKET_NAME}"
  else
    gcloud_mut storage buckets create "gs://${GCS_BUCKET_NAME}" \
      --location="$GCP_REGION" \
      --default-storage-class="STANDARD" \
      --uniform-bucket-level-access \
      --public-access-prevention
    CREATED_RESOURCES+=("gcs-bucket:${GCS_BUCKET_NAME}")
    log_ok "Created private Cloud Storage bucket: gs://${GCS_BUCKET_NAME} (UBLA + PAP enforced)."
  fi

  # Apply retention/archival lifecycle policy for raw-telemetry/ and archives
  local lifecycle_tmp
  lifecycle_tmp="$(mktemp)"
  cat > "$lifecycle_tmp" <<'JSON'
{
  "rule": [
    {
      "action": { "type": "SetStorageClass", "storageClass": "NEARLINE" },
      "condition": { "age": 90, "matchesPrefix": ["raw-telemetry/", "integration-archives/"] }
    },
    {
      "action": { "type": "SetStorageClass", "storageClass": "COLDLINE" },
      "condition": { "age": 365, "matchesPrefix": ["raw-telemetry/", "integration-archives/"] }
    },
    {
      "action": { "type": "Delete" },
      "condition": { "age": 30, "isLive": false }
    }
  ]
}
JSON
  gcloud_mut storage buckets update "gs://${GCS_BUCKET_NAME}" \
    --uniform-bucket-level-access \
    --public-access-prevention \
    --lifecycle-file="$lifecycle_tmp"
  rm -f "$lifecycle_tmp"

  # Bucket-scoped least-privilege IAM
  gcloud_mut storage buckets add-iam-policy-binding "gs://${GCS_BUCKET_NAME}" \
    --member="serviceAccount:${RUNTIME_SERVICE_ACCOUNT}" \
    --role="roles/storage.objectAdmin" >/dev/null
  gcloud_mut storage buckets add-iam-policy-binding "gs://${GCS_BUCKET_NAME}" \
    --member="serviceAccount:${TELEMETRY_SERVICE_ACCOUNT}" \
    --role="roles/storage.objectCreator" >/dev/null
  log_ok "Enforced UBLA, PAP, lifecycle policy, and bucket-scoped IAM on gs://${GCS_BUCKET_NAME}."
  RECORDED_IDENTIFIERS+=("gcs:gs://${GCS_BUCKET_NAME}")

  # 1.7 Secret Manager Empty Containers (ZERO placeholder values!)
  log_info "Step 1.7: Ensuring Secret Manager containers (empty metadata containers only — zero placeholder values)..."
  ensure_secret_container() {
    local secret_name="$1"
    local scope_label="$2"
    local reader_sa="$3"
    if ! secret_exists "$secret_name"; then
      gcloud_mut secrets create "$secret_name" \
        --replication-policy="user-managed" \
        --locations="$GCP_REGION" \
        --labels="app=lyra,scope=${scope_label}"
      CREATED_RESOURCES+=("secret-container:${secret_name}")
    fi
    gcloud_mut secrets add-iam-policy-binding "$secret_name" \
      --member="serviceAccount:${reader_sa}" \
      --role="roles/secretmanager.secretAccessor" >/dev/null
  }

  local sec
  for sec in "${CORE_SECRET_CONTAINERS[@]}"; do
    ensure_secret_container "$sec" "platform" "$RUNTIME_SERVICE_ACCOUNT"
  done
  for sec in "${POLLER_DB_SECRET_CONTAINERS[@]}"; do
    ensure_secret_container "$sec" "telemetry-db" "$TELEMETRY_SERVICE_ACCOUNT"
  done
  for sec in "${EMQX_SECRET_CONTAINERS[@]}"; do
    ensure_secret_container "$sec" "emqx" "$MQTT_SERVICE_ACCOUNT"
  done
  for sec in "${MANUFACTURER_SECRET_CONTAINERS[@]}"; do
    ensure_secret_container "$sec" "manufacturer" "$TELEMETRY_SERVICE_ACCOUNT"
  done
  log_ok "Verified all $((${#CORE_SECRET_CONTAINERS[@]} + ${#POLLER_DB_SECRET_CONTAINERS[@]} + ${#EMQX_SECRET_CONTAINERS[@]} + ${#MANUFACTURER_SECRET_CONTAINERS[@]})) Secret Manager containers and per-secret IAM bindings."
  MANUAL_CONFIG_ITEMS+=("Populate production secret versions out-of-band via approved secret-entry workflow (script intentionally creates zero placeholder values).")

  # 1.8 Cloud Run Service Infrastructure Readiness (NEVER builds/deploys application code!)
  log_info "Step 1.8: Verifying Cloud Run infrastructure configuration ('${CLOUD_RUN_SERVICE_NAME}')..."
  if cloudrun_service_exists; then
    gcloud_mut run services update "$CLOUD_RUN_SERVICE_NAME" \
      --region="$GCP_REGION" \
      --service-account="$RUNTIME_SERVICE_ACCOUNT" \
      --network="$VPC_NETWORK_NAME" \
      --subnet="$VPC_SUBNET_NAME" \
      --vpc-egress="private-ranges-only" \
      --min-instances="$CLOUD_RUN_MIN_INSTANCES" \
      --max-instances="$CLOUD_RUN_MAX_INSTANCES" \
      --cpu="$CLOUD_RUN_CPU" \
      --memory="$CLOUD_RUN_MEMORY" \
      --concurrency="$CLOUD_RUN_CONCURRENCY" \
      --timeout="$CLOUD_RUN_TIMEOUT"
    MODIFIED_RESOURCES+=("cloud-run-config:${CLOUD_RUN_SERVICE_NAME}")
    log_ok "Updated Cloud Run infrastructure configuration on existing service '${CLOUD_RUN_SERVICE_NAME}'."
  else
    log_info "Cloud Run service '${CLOUD_RUN_SERVICE_NAME}' does not exist yet. Infrastructure prerequisites (SA, VPC/Subnet, Artifact Registry, Secret Manager, GCS) are ready."
    log_info "Application deployment is intentionally excluded from this infrastructure script."
    MANUAL_CONFIG_ITEMS+=("Deploy signed immutable image digest from ${GCP_REGION}-docker.pkg.dev/${GCP_PROJECT_ID}/${ARTIFACT_REGISTRY_REPOSITORY} to Cloud Run '${CLOUD_RUN_SERVICE_NAME}' via CI/CD release workflow.")
  fi

  # 1.9 Cloud Logging & Cloud Monitoring Baseline
  log_info "Step 1.9: Configuring Cloud Logging & Monitoring permissions and log-based metrics..."
  local obs_sa
  for obs_sa in "$RUNTIME_SERVICE_ACCOUNT" "$TELEMETRY_SERVICE_ACCOUNT" "$MQTT_SERVICE_ACCOUNT"; do
    gcloud_mut projects add-iam-policy-binding "$GCP_PROJECT_ID" \
      --member="serviceAccount:${obs_sa}" \
      --role="roles/logging.logWriter" >/dev/null
    gcloud_mut projects add-iam-policy-binding "$GCP_PROJECT_ID" \
      --member="serviceAccount:${obs_sa}" \
      --role="roles/monitoring.metricWriter" >/dev/null
  done

  ensure_log_metric() {
    local metric_name="$1"
    local description="$2"
    local filter="$3"
    if ! gcloud_ro logging metrics describe "$metric_name" --format="value(name)" >/dev/null 2>&1; then
      gcloud_mut logging metrics create "$metric_name" \
        --description="$description" \
        --log-filter="$filter"
      CREATED_RESOURCES+=("logging-metric:${metric_name}")
    fi
  }

  ensure_log_metric "lyra_polling_failures" \
    "Count of LYRA manufacturer cloud polling failures" \
    'resource.type=("cloud_run_job" OR "cloud_run_revision") AND jsonPayload.event="INVERTER_POLL_FAILURE"'
  ensure_log_metric "lyra_mqtt_ingest_failures" \
    "Count of LYRA EMQX MQTT ingestion failures" \
    'resource.type="cloud_run_revision" AND jsonPayload.event="MQTT_INGEST_FAILURE"'
  ensure_log_metric "lyra_dispatch_audit_events" \
    "Count of LYRA L2 remote inverter dispatch lifecycle transitions" \
    'resource.type="cloud_run_revision" AND jsonPayload.event="REMOTE_DISPATCH_TRANSITION"'
  log_ok "Configured Cloud Logging & Monitoring baseline."
}

# ------------------------------------------------------------------------------
# Phase 2 — Event Processing & Background Execution (Pub/Sub, Jobs, Scheduler)
# ------------------------------------------------------------------------------
run_phase2_apply() {
  log_stage "Phase 2: Event Processing & Background Execution (Pub/Sub, Cloud Run Jobs, Cloud Scheduler)"

  # 2.1 Dead-Letter Topic + 6 Operational Topics
  log_info "Step 2.1: Ensuring Pub/Sub topics and dead-letter topic..."
  local t
  for t in "$PUBSUB_DLQ_TOPIC" "${PUBSUB_TOPICS[@]}"; do
    if pubsub_topic_exists "$t"; then
      log_ok "Reusing existing Pub/Sub topic: ${t}"
    else
      gcloud_mut pubsub topics create "$t" --message-retention-duration="7d"
      CREATED_RESOURCES+=("pubsub-topic:${t}")
      log_ok "Created Pub/Sub topic: ${t} (7d retention)."
    fi
  done

  # 2.2 Least-privilege Pub/Sub Subscriptions with Retry + DLQ
  log_info "Step 2.2: Ensuring Pub/Sub subscriptions with retry, ack deadlines, and DLQ..."
  ensure_subscription() {
    local sub_name="$1"
    local topic_name="$2"
    local subscriber_sa="$3"
    if pubsub_sub_exists "$sub_name"; then
      log_ok "Reusing existing Pub/Sub subscription: ${sub_name}"
    else
      gcloud_mut pubsub subscriptions create "$sub_name" \
        --topic="$topic_name" \
        --ack-deadline="60" \
        --message-retention-duration="7d" \
        --min-retry-delay="10s" \
        --max-retry-delay="600s" \
        --dead-letter-topic="$PUBSUB_DLQ_TOPIC" \
        --max-delivery-attempts="5"
      CREATED_RESOURCES+=("pubsub-subscription:${sub_name}")
      log_ok "Created Pub/Sub subscription: ${sub_name} -> ${topic_name} (DLQ=${PUBSUB_DLQ_TOPIC})."
    fi
    gcloud_mut pubsub subscriptions add-iam-policy-binding "$sub_name" \
      --member="serviceAccount:${subscriber_sa}" \
      --role="roles/pubsub.subscriber" >/dev/null
  }

  ensure_subscription "lyra-sub-telemetry-raw"        "lyra-telemetry-raw"        "$TELEMETRY_SERVICE_ACCOUNT"
  ensure_subscription "lyra-sub-telemetry-normalized" "lyra-telemetry-normalized" "$RUNTIME_SERVICE_ACCOUNT"
  ensure_subscription "lyra-sub-device-status"        "lyra-device-status"        "$RUNTIME_SERVICE_ACCOUNT"
  ensure_subscription "lyra-sub-device-faults"        "lyra-device-faults"        "$RUNTIME_SERVICE_ACCOUNT"
  ensure_subscription "lyra-sub-diagnostics"          "lyra-diagnostic-events"    "$RUNTIME_SERVICE_ACCOUNT"
  ensure_subscription "lyra-sub-dispatch-ack"         "lyra-dispatch-events"      "$RUNTIME_SERVICE_ACCOUNT"

  # Topic-scoped Publisher IAM (strict separation: TELEMETRY_SERVICE_ACCOUNT has ZERO access to lyra-dispatch-events!)
  local pub_topic
  for pub_topic in "lyra-telemetry-raw" "lyra-telemetry-normalized" "lyra-device-status" "lyra-device-faults"; do
    gcloud_mut pubsub topics add-iam-policy-binding "$pub_topic" \
      --member="serviceAccount:${TELEMETRY_SERVICE_ACCOUNT}" \
      --role="roles/pubsub.publisher" >/dev/null
  done
  for pub_topic in "lyra-telemetry-normalized" "lyra-device-status" "lyra-device-faults" "lyra-diagnostic-events" "lyra-dispatch-events"; do
    gcloud_mut pubsub topics add-iam-policy-binding "$pub_topic" \
      --member="serviceAccount:${RUNTIME_SERVICE_ACCOUNT}" \
      --role="roles/pubsub.publisher" >/dev/null
  done
  log_ok "Applied least-privilege topic/subscription IAM (telemetry SA isolated from lyra-dispatch-events)."

  # 2.3 Cloud Run Jobs (only created/updated when an immutable image digest is explicitly provided)
  log_info "Step 2.3: Checking Cloud Run Jobs (${CLOUD_RUN_POLLER_JOB_NAME}, ${CLOUD_RUN_LIFECYCLE_JOB_NAME})..."
  if [[ -n "$CLOUD_RUN_IMAGE_DIGEST" ]]; then
    if [[ ! "$CLOUD_RUN_IMAGE_DIGEST" =~ @sha256:[a-f0-9]{64}$ ]]; then
      log_error "CLOUD_RUN_IMAGE_DIGEST must reference an immutable SHA-256 digest ('...@sha256:<64-hex>')."
      exit 5
    fi

    ensure_cloudrun_job() {
      local job_name="$1"
      local job_sa="$2"
      local worker_mode="$3"
      if cloudrun_job_exists "$job_name"; then
        log_ok "Reusing existing Cloud Run Job: ${job_name}"
      else
        gcloud_mut run jobs create "$job_name" \
          --region="$GCP_REGION" \
          --image="$CLOUD_RUN_IMAGE_DIGEST" \
          --service-account="$job_sa" \
          --network="$VPC_NETWORK_NAME" \
          --subnet="$VPC_SUBNET_NAME" \
          --vpc-egress="private-ranges-only" \
          --max-retries="2" \
          --task-timeout="300s" \
          --set-env-vars="NODE_ENV=production,LYRA_WORKER_MODE=${worker_mode}"
        CREATED_RESOURCES+=("cloud-run-job:${job_name}")
        log_ok "Created Cloud Run Job: ${job_name} (worker=${worker_mode})."
      fi
      gcloud_mut run jobs add-iam-policy-binding "$job_name" \
        --region="$GCP_REGION" \
        --member="serviceAccount:${job_sa}" \
        --role="roles/run.invoker" >/dev/null
    }

    ensure_cloudrun_job "$CLOUD_RUN_POLLER_JOB_NAME"    "$TELEMETRY_SERVICE_ACCOUNT" "inverter_poller"
    ensure_cloudrun_job "$CLOUD_RUN_LIFECYCLE_JOB_NAME" "$RUNTIME_SERVICE_ACCOUNT"   "lifecycle_and_outbox"
  else
    log_info "CLOUD_RUN_IMAGE_DIGEST not provided; skipping Cloud Run Job image binding (zero app deployment side effects)."
    MANUAL_CONFIG_ITEMS+=("Supply immutable CLOUD_RUN_IMAGE_DIGEST to bind Cloud Run Jobs '${CLOUD_RUN_POLLER_JOB_NAME}' and '${CLOUD_RUN_LIFECYCLE_JOB_NAME}'.")
  fi

  # 2.4 Cloud Scheduler (One controlled scheduler invoking poller worker honoring per-device polling_interval_sec)
  log_info "Step 2.4: Ensuring Cloud Scheduler authenticated OIDC jobs..."
  ensure_scheduler_job() {
    local sched_name="$1"
    local cron_expr="$2"
    local target_run_job="$3"
    local oidc_sa="$4"
    local target_uri="https://${GCP_REGION}-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/${GCP_PROJECT_ID}/jobs/${target_run_job}:run"

    if scheduler_job_exists "$sched_name"; then
      log_ok "Reusing existing Cloud Scheduler job: ${sched_name}"
    else
      gcloud_mut scheduler jobs create http "$sched_name" \
        --location="$GCP_REGION" \
        --schedule="$cron_expr" \
        --time-zone="UTC" \
        --uri="$target_uri" \
        --http-method="POST" \
        --oauth-service-account-email="$oidc_sa" \
        --attempt-deadline="180s" \
        --max-retry-attempts="2"
      CREATED_RESOURCES+=("cloud-scheduler:${sched_name}")
      log_ok "Created Cloud Scheduler job: ${sched_name} (${cron_expr} UTC -> ${target_run_job})."
    fi
  }

  ensure_scheduler_job "$SCHEDULER_POLLER_JOB_NAME"    "$SCHEDULER_POLLER_CRON"    "$CLOUD_RUN_POLLER_JOB_NAME"    "$TELEMETRY_SERVICE_ACCOUNT"
  ensure_scheduler_job "$SCHEDULER_LIFECYCLE_JOB_NAME" "$SCHEDULER_LIFECYCLE_CRON" "$CLOUD_RUN_LIFECYCLE_JOB_NAME" "$RUNTIME_SERVICE_ACCOUNT"
}

# ------------------------------------------------------------------------------
# Phase 3 — External EMQX MQTT Broker Integration (Gated, Never GKE/GCE Auto)
# ------------------------------------------------------------------------------
run_phase3_apply() {
  log_stage "Phase 3: External EMQX MQTT Broker Integration (Separately Gated)"

  if [[ "$APPROVE_EMQX" != "yes" && "$APPROVE_EMQX" != "true" ]]; then
    log_error "EMQX GATE BLOCKED: Phase 3 requires explicit --approve-emqx (or CONFIRM_EMQX_INTEGRATION=yes) after broker selection and cost review."
    exit 9
  fi

  if [[ -z "$EMQX_BROKER_ENDPOINT" ]]; then
    log_error "EMQX_BROKER_ENDPOINT is required for Phase 3 (e.g. mqtts://broker.lyra-mqtt.example.com:8883). Script never auto-provisions GKE or Compute Engine."
    exit 9
  fi

  if [[ "$EMQX_TLS_ENABLED" != "true" || ! "$EMQX_BROKER_ENDPOINT" =~ ^(mqtts|wss):// ]]; then
    log_error "TLS REQUIREMENT VIOLATION: EMQX broker integration requires MQTT over TLS (mqtts:// or wss://) and EMQX_TLS_ENABLED=true."
    exit 9
  fi

  # Ensure EMQX secret containers and Pub/Sub telemetry raw publish binding for MQTT SA
  local sec
  for sec in "${EMQX_SECRET_CONTAINERS[@]}"; do
    if ! secret_exists "$sec"; then
      gcloud_mut secrets create "$sec" \
        --replication-policy="user-managed" \
        --locations="$GCP_REGION" \
        --labels="app=lyra,scope=emqx"
      CREATED_RESOURCES+=("secret-container:${sec}")
    fi
    gcloud_mut secrets add-iam-policy-binding "$sec" \
      --member="serviceAccount:${MQTT_SERVICE_ACCOUNT}" \
      --role="roles/secretmanager.secretAccessor" >/dev/null
  done

  if pubsub_topic_exists "lyra-telemetry-raw"; then
    gcloud_mut pubsub topics add-iam-policy-binding "lyra-telemetry-raw" \
      --member="serviceAccount:${MQTT_SERVICE_ACCOUNT}" \
      --role="roles/pubsub.publisher" >/dev/null
  fi
  if pubsub_topic_exists "lyra-device-status"; then
    gcloud_mut pubsub topics add-iam-policy-binding "lyra-device-status" \
      --member="serviceAccount:${MQTT_SERVICE_ACCOUNT}" \
      --role="roles/pubsub.publisher" >/dev/null
  fi

  log_ok "Configured GCP-side least-privilege IAM for EMQX MQTT integration (${MQTT_SERVICE_ACCOUNT})."
  log_info "NOTE: EMQX broker ACLs (topic-level tenant isolation, device client certs/credentials) are configured in your external EMQX cluster/cloud console."
  MANUAL_CONFIG_ITEMS+=("Configure EMQX broker topic ACLs and webhook/PubSub bridge to LYRA ingestion pipeline using TLS endpoint '${EMQX_BROKER_ENDPOINT}'.")
}

# ------------------------------------------------------------------------------
# Phase 4 — Deferred Analytics & Scale Advisory (Zero Provisioning)
# ------------------------------------------------------------------------------
run_phase4_advisory() {
  log_stage "Phase 4: Deferred Services Assessment (Intentionally Not Provisioned)"
  cat <<'EOF'
The following components are deliberately deferred to control recurring cost and
operational complexity until measured workload thresholds justify them:

  1. BigQuery            — Defer until multi-tenant fleet analytics or predictive ML exceeds PG16 reporting.
  2. Memorystore / Redis — Defer until multi-instance Cloud Run rate-limiting/caching telemetry proves need.
  3. GKE                 — Defer unless self-managed clustered EMQX or stateful workloads mandate Kubernetes.
  4. Cloud Spanner       — Not required for initial regional PostgreSQL 16 architecture.
  5. Cloud Armor / GLB   — Assess once public API volume, DDoS exposure, or custom edge WAF rules require it.

No GCP resources were created or modified in Phase 4.
EOF
}

# ------------------------------------------------------------------------------
# Post-Deployment Verification Report (--verify, Strictly Read-Only)
# ------------------------------------------------------------------------------
run_verify() {
  run_phase0_inspect
  log_stage "Post-Deployment Verification Report (Strictly Read-Only)"

  cat <<EOF
==============================================================================
LYRA GCP INFRASTRUCTURE VERIFICATION REPORT
Project: ${GCP_PROJECT_ID} (${GCP_PROJECT_NUMBER}) | Region: ${GCP_REGION}
Impersonated Deployment SA: ${DEPLOYMENT_SERVICE_ACCOUNT}
==============================================================================

1. ACTIVE / REUSED RESOURCES (${#REUSED_RESOURCES[@]}):
EOF
  if [[ ${#REUSED_RESOURCES[@]} -eq 0 ]]; then
    echo "   - (none found)"
  else
    local item
    for item in "${REUSED_RESOURCES[@]}"; do echo "   - ${item}"; done
  fi

  echo ""
  echo "2. RESOURCES NOT CREATED / MISSING (${#MISSING_RESOURCES[@]}):"
  if [[ ${#MISSING_RESOURCES[@]} -eq 0 ]]; then
    echo "   - (none — all inspected baseline components exist)"
  else
    local item
    for item in "${MISSING_RESOURCES[@]}"; do echo "   - ${item}"; done
  fi

  echo ""
  echo "3. RESOURCES REQUIRING REMEDIATION (${#REMEDIATION_ITEMS[@]}):"
  if [[ ${#REMEDIATION_ITEMS[@]} -eq 0 ]]; then
    echo "   - (none detected)"
  else
    local item
    for item in "${REMEDIATION_ITEMS[@]}"; do echo "   - ${item}"; done
  fi

  echo ""
  echo "4. OUTSTANDING MANUAL CONFIGURATION:"
  echo "   - Populate Secret Manager values out-of-band (zero placeholder values created by automation)."
  echo "   - Build & push signed immutable container image digest to Artifact Registry via GitHub Actions WIF."
  echo "   - Execute staged SQLite-to-PostgreSQL schema & data migration after staging verification."
  echo "   - Configure external EMQX broker TLS, device auth, and tenant topic ACLs (Phase 3)."

  echo ""
  echo "5. SECURITY CONCERNS (${#SECURITY_CONCERNS[@]}):"
  if [[ ${#SECURITY_CONCERNS[@]} -eq 0 ]]; then
    echo "   - (none detected — WIF trust, SA separation, private IP, UBLA/PAP checks passed)"
  else
    local item
    for item in "${SECURITY_CONCERNS[@]}"; do echo "   - ${item}"; done
  fi

  echo ""
  echo "6. ESTIMATED RECURRING COSTS (${GCP_REGION}):"
  echo "   - Baseline Phase 1 + Phase 2 (scale-to-zero Cloud Run + ${DATABASE_TIER} ${DATABASE_AVAILABILITY_TYPE} PG16): ~\$67 - \$140 / month"
  echo "   - Deferred services (BigQuery, Redis, GKE, Spanner): \$0 / month"
}

print_apply_summary() {
  log_stage "Phase ${SELECTED_PHASE} Execution Summary"
  echo "  Created resources:      ${#CREATED_RESOURCES[@]}"
  local item
  for item in "${CREATED_RESOURCES[@]}"; do echo "    [CREATED]  ${item}"; done
  echo "  Reused resources:       ${#REUSED_RESOURCES[@]}"
  for item in "${REUSED_RESOURCES[@]}"; do echo "    [REUSED]   ${item}"; done
  echo "  Modified resources:     ${#MODIFIED_RESOURCES[@]}"
  for item in "${MODIFIED_RESOURCES[@]}"; do echo "    [MODIFIED] ${item}"; done
  echo "  Manual follow-ups:      ${#MANUAL_CONFIG_ITEMS[@]}"
  for item in "${MANUAL_CONFIG_ITEMS[@]}"; do echo "    [MANUAL]   ${item}"; done
  echo "  Recorded identifiers:   ${#RECORDED_IDENTIFIERS[@]}"
  for item in "${RECORDED_IDENTIFIERS[@]}"; do echo "    [ID]       ${item}"; done
}

# ------------------------------------------------------------------------------
# Main Entrypoint
# ------------------------------------------------------------------------------
main() {
  parse_args "$@"
  load_protected_config
  validate_prerequisites_and_config
  verify_wif_and_impersonation

  case "$MODE" in
    inspect)
      run_phase0_inspect
      log_ok "Read-only inspection completed successfully (zero infrastructure changes)."
      ;;
    plan)
      run_phase0_inspect
      print_cost_and_plan_summary
      if [[ "$SELECTED_PHASE" == "4" ]]; then
        run_phase4_advisory
      fi
      log_ok "Plan generation completed successfully (zero infrastructure changes). Run with --apply --phase <N> to execute."
      ;;
    verify)
      run_verify
      log_ok "Read-only verification completed successfully (zero infrastructure changes)."
      ;;
    apply)
      run_phase0_inspect
      print_cost_and_plan_summary
      case "$SELECTED_PHASE" in
        1) run_phase1_apply ;;
        2) run_phase2_apply ;;
        3) run_phase3_apply ;;
        4) run_phase4_advisory ;;
      esac
      print_apply_summary
      log_ok "Phase ${SELECTED_PHASE} completed. Run './${SCRIPT_NAME} --verify' to confirm final state."
      ;;
  esac
}

main "$@"
