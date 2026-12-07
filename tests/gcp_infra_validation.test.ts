import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const ROOT_DIR = process.cwd();
const SCRIPT_PATH = path.join(ROOT_DIR, 'deploy_lyra_gcp_infrastructure.sh');

function createMockGcloudEnv(options: {
  activeAccount?: string;
  impersonationFails?: boolean;
  projectNumber?: string;
  billingEnabled?: string;
  attributeCondition?: string;
  existingResources?: Set<string>;
} = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyra-gcp-mock-'));
  const logFile = path.join(tmpDir, 'gcloud_calls.log');
  const stateFile = path.join(tmpDir, 'resources.state');
  const mockBinDir = path.join(tmpDir, 'bin');
  fs.mkdirSync(mockBinDir, { recursive: true });
  fs.writeFileSync(logFile, '', 'utf8');
  fs.writeFileSync(stateFile, Array.from(options.existingResources ?? []).join('\n') + '\n', 'utf8');

  const mockGcloudPath = path.join(mockBinDir, 'gcloud');
  const activeAccount = options.activeAccount ?? 'github-oidc-federated@accounts.google.com';
  const projectNumber = options.projectNumber ?? '123456789012';
  const billingEnabled = options.billingEnabled ?? 'True';
  const attributeCondition =
    options.attributeCondition !== undefined
      ? options.attributeCondition
      : "assertion.repository == 'beresdowds-afk/solar-performance' && assertion.ref == 'refs/heads/main'";
  const impersonationFails = options.impersonationFails ? '1' : '0';

  const mockScript = `#!/usr/bin/env bash
set -euo pipefail
LOG_FILE="${logFile}"
STATE_FILE="${stateFile}"
echo "$*" >> "$LOG_FILE"

# Strip global flags (--quiet, --project=..., --impersonate-service-account=...)
ARGS=()
for arg in "$@"; do
  case "$arg" in
    --quiet|--project=*|--impersonate-service-account=*) ;;
    *) ARGS+=("$arg") ;;
  esac
done

has_state() {
  grep -qxF "$1" "$STATE_FILE" 2>/dev/null
}
add_state() {
  if ! has_state "$1"; then
    echo "$1" >> "$STATE_FILE"
  fi
}

cmd="\${ARGS[0]:-}"
sub="\${ARGS[1]:-}"
sub2="\${ARGS[2]:-}"
sub3="\${ARGS[3]:-}"

case "$cmd $sub $sub2" in
  "auth list "*)
    echo "${activeAccount}"
    exit 0
    ;;
  "auth print-access-token"*)
    if [[ "${impersonationFails}" == "1" ]]; then
      echo "ERROR: (gcloud.auth.print-access-token) Failed to impersonate service account" >&2
      exit 1
    fi
    echo "ya29.mock_short_lived_token_SHOULD_NEVER_PRINT_12345"
    exit 0
    ;;
  "projects describe "*)
    echo "${projectNumber}"
    exit 0
    ;;
  "billing projects describe"*)
    echo "${billingEnabled}"
    exit 0
    ;;
  "projects add-iam-policy-binding"*)
    exit 0
    ;;
esac

case "$cmd $sub $sub2 $sub3" in
  "iam workload-identity-pools describe"*)
    echo "projects/${projectNumber}/locations/global/workloadIdentityPools/lyra-github-pool"
    exit 0
    ;;
  "iam workload-identity-pools providers"*)
    echo "${attributeCondition}"
    exit 0
    ;;
esac

if [[ "$cmd" == "services" && "$sub" == "list" ]]; then
  # Filter API name from --filter=config.name=...
  for a in "\${ARGS[@]}"; do
    if [[ "$a" == --filter=config.name=* ]]; then
      api="\${a#--filter=config.name=}"
      if has_state "api:$api"; then echo "$api"; fi
    fi
  done
  exit 0
fi

if [[ "$cmd" == "services" && "$sub" == "enable" ]]; then
  for a in "\${ARGS[@]:2}"; do
    add_state "api:$a"
  done
  exit 0
fi

if [[ "$cmd" == "services" && "$sub" == "vpc-peerings" ]]; then
  if [[ "$sub2" == "list" ]]; then
    if has_state "psa-peering"; then echo "servicenetworking.googleapis.com"; fi
    exit 0
  elif [[ "$sub2" == "connect" ]]; then
    add_state "psa-peering"
    exit 0
  fi
fi

if [[ "$cmd" == "iam" && "$sub" == "service-accounts" ]]; then
  if [[ "$sub2" == "describe" ]]; then
    if has_state "sa:$sub3"; then echo "$sub3"; exit 0; else exit 1; fi
  elif [[ "$sub2" == "create" ]]; then
    add_state "sa:\${sub3}@lyra-prod-project.iam.gserviceaccount.com"
    exit 0
  fi
fi

if [[ "$cmd" == "artifacts" && "$sub" == "repositories" ]]; then
  if [[ "$sub2" == "describe" ]]; then
    if has_state "ar:$sub3"; then echo "$sub3"; exit 0; else exit 1; fi
  elif [[ "$sub2" == "create" ]]; then
    add_state "ar:$sub3"
    exit 0
  elif [[ "$sub2" == "add-iam-policy-binding" ]]; then
    exit 0
  fi
fi

if [[ "$cmd" == "compute" && "$sub" == "networks" ]]; then
  if [[ "$sub2" == "describe" ]]; then
    if has_state "vpc:$sub3"; then echo "$sub3"; exit 0; else exit 1; fi
  elif [[ "$sub2" == "create" ]]; then
    add_state "vpc:$sub3"
    exit 0
  elif [[ "$sub2" == "subnets" ]]; then
    if [[ "$sub3" == "describe" ]]; then
      if has_state "subnet:\${ARGS[4]}"; then echo "\${ARGS[4]}"; exit 0; else exit 1; fi
    elif [[ "$sub3" == "create" ]]; then
      add_state "subnet:\${ARGS[4]}"
      exit 0
    fi
  fi
fi

if [[ "$cmd" == "compute" && "$sub" == "addresses" ]]; then
  if [[ "$sub2" == "describe" ]]; then
    if has_state "psa-range:$sub3"; then echo "$sub3"; exit 0; else exit 1; fi
  elif [[ "$sub2" == "create" ]]; then
    add_state "psa-range:$sub3"
    exit 0
  fi
fi

if [[ "$cmd" == "sql" && "$sub" == "instances" ]]; then
  if [[ "$sub2" == "describe" ]]; then
    if has_state "sql:$sub3"; then
      for a in "\${ARGS[@]}"; do
        case "$a" in
          *settings.tier*) echo "db-custom-1-3840"; exit 0 ;;
          *databaseVersion*) echo "POSTGRES_16"; exit 0 ;;
          *ipv4Enabled*) echo "False"; exit 0 ;;
        esac
      done
      echo "$sub3"
      exit 0
    else
      exit 1
    fi
  elif [[ "$sub2" == "create" ]]; then
    add_state "sql:$sub3"
    exit 0
  elif [[ "$sub2" == "patch" ]]; then
    exit 0
  fi
fi

if [[ "$cmd" == "sql" && "$sub" == "databases" ]]; then
  if [[ "$sub2" == "describe" ]]; then
    if has_state "sqldb:$sub3"; then echo "$sub3"; exit 0; else exit 1; fi
  elif [[ "$sub2" == "create" ]]; then
    add_state "sqldb:$sub3"
    exit 0
  fi
fi

if [[ "$cmd" == "sql" && "$sub" == "users" ]]; then
  if [[ "$sub2" == "list" ]]; then
    grep '^sqluser:' "$STATE_FILE" 2>/dev/null | sed 's/^sqluser://' || true
    exit 0
  elif [[ "$sub2" == "create" ]]; then
    add_state "sqluser:$sub3"
    exit 0
  fi
fi

if [[ "$cmd" == "storage" && "$sub" == "buckets" ]]; then
  if [[ "$sub2" == "describe" ]]; then
    if has_state "gcs:$sub3"; then
      for a in "\${ARGS[@]}"; do
        case "$a" in
          *uniform_bucket_level_access*) echo "True"; exit 0 ;;
          *public_access_prevention*) echo "enforced"; exit 0 ;;
        esac
      done
      echo "$sub3"
      exit 0
    else
      exit 1
    fi
  elif [[ "$sub2" == "create" ]]; then
    add_state "gcs:$sub3"
    exit 0
  elif [[ "$sub2" == "update" || "$sub2" == "add-iam-policy-binding" ]]; then
    exit 0
  fi
fi

if [[ "$cmd" == "secrets" ]]; then
  if [[ "$sub" == "describe" ]]; then
    if has_state "secret:$sub2"; then echo "$sub2"; exit 0; else exit 1; fi
  elif [[ "$sub" == "create" ]]; then
    add_state "secret:$sub2"
    exit 0
  elif [[ "$sub" == "add-iam-policy-binding" ]]; then
    exit 0
  fi
fi

if [[ "$cmd" == "run" && "$sub" == "services" ]]; then
  if [[ "$sub2" == "describe" ]]; then
    if has_state "runsvc:$sub3"; then echo "$sub3"; exit 0; else exit 1; fi
  elif [[ "$sub2" == "update" ]]; then
    exit 0
  fi
fi

if [[ "$cmd" == "run" && "$sub" == "jobs" ]]; then
  if [[ "$sub2" == "describe" ]]; then
    if has_state "runjob:$sub3"; then echo "$sub3"; exit 0; else exit 1; fi
  elif [[ "$sub2" == "create" ]]; then
    add_state "runjob:$sub3"
    exit 0
  elif [[ "$sub2" == "add-iam-policy-binding" ]]; then
    exit 0
  fi
fi

if [[ "$cmd" == "logging" && "$sub" == "metrics" ]]; then
  if [[ "$sub2" == "describe" ]]; then
    if has_state "logmetric:$sub3"; then echo "$sub3"; exit 0; else exit 1; fi
  elif [[ "$sub2" == "create" ]]; then
    add_state "logmetric:$sub3"
    exit 0
  fi
fi

if [[ "$cmd" == "pubsub" && "$sub" == "topics" ]]; then
  if [[ "$sub2" == "describe" ]]; then
    if has_state "topic:$sub3"; then echo "$sub3"; exit 0; else exit 1; fi
  elif [[ "$sub2" == "create" ]]; then
    add_state "topic:$sub3"
    exit 0
  elif [[ "$sub2" == "add-iam-policy-binding" ]]; then
    exit 0
  fi
fi

if [[ "$cmd" == "pubsub" && "$sub" == "subscriptions" ]]; then
  if [[ "$sub2" == "describe" ]]; then
    if has_state "sub:$sub3"; then echo "$sub3"; exit 0; else exit 1; fi
  elif [[ "$sub2" == "create" ]]; then
    add_state "sub:$sub3"
    exit 0
  elif [[ "$sub2" == "add-iam-policy-binding" ]]; then
    exit 0
  fi
fi

if [[ "$cmd" == "scheduler" && "$sub" == "jobs" ]]; then
  if [[ "$sub2" == "describe" ]]; then
    if has_state "sched:$sub3"; then echo "$sub3"; exit 0; else exit 1; fi
  elif [[ "$sub2" == "create" ]]; then
    add_state "sched:\${ARGS[4]}"
    exit 0
  fi
fi

echo "Unhandled mock gcloud call: $*" >&2
exit 1
`;

  fs.writeFileSync(mockGcloudPath, mockScript, { mode: 0o755 });

  const baseEnv: Record<string, string> = {
    PATH: `${mockBinDir}:${process.env.PATH || '/usr/bin:/bin'}`,
    GCP_PROJECT_ID: 'lyra-prod-project',
    GCP_PROJECT_NUMBER: projectNumber,
    GCP_REGION: 'europe-west1',
    WIF_POOL_ID: 'lyra-github-pool',
    WIF_PROVIDER_ID: 'lyra-github-oidc',
    WIF_PROVIDER_RESOURCE: `projects/${projectNumber}/locations/global/workloadIdentityPools/lyra-github-pool/providers/lyra-github-oidc`,
    WIF_AUDIENCE: `//iam.googleapis.com/projects/${projectNumber}/locations/global/workloadIdentityPools/lyra-github-pool/providers/lyra-github-oidc`,
    WIF_SUBJECT: 'repo:beresdowds-afk/solar-performance:ref:refs/heads/main',
    DEPLOYMENT_SERVICE_ACCOUNT: 'lyra-infra-deploy@lyra-prod-project.iam.gserviceaccount.com',
    RUNTIME_SERVICE_ACCOUNT: 'lyra-app-runtime@lyra-prod-project.iam.gserviceaccount.com',
    TELEMETRY_SERVICE_ACCOUNT: 'lyra-telemetry-worker@lyra-prod-project.iam.gserviceaccount.com',
    MQTT_SERVICE_ACCOUNT: 'lyra-mqtt-ingest@lyra-prod-project.iam.gserviceaccount.com',
    DATABASE_INSTANCE_NAME: 'lyra-postgres-prod',
    GCS_BUCKET_NAME: 'lyra-production-data',
    ARTIFACT_REGISTRY_REPOSITORY: 'lyra-registry',
  };

  return {
    tmpDir,
    logFile,
    stateFile,
    baseEnv,
    readCalls: () =>
      fs
        .readFileSync(logFile, 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean),
    resetLog: () => fs.writeFileSync(logFile, '', 'utf8'),
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

const MUTATING_VERBS = new Set([
  'create',
  'enable',
  'update',
  'patch',
  'connect',
  'delete',
  'add-iam-policy-binding',
  'set-iam-policy',
  'deploy',
]);

function getMutatingCalls(calls: string[]): string[] {
  return calls.filter((line) => {
    const tokens = line.split(/\s+/).filter((t) => !t.startsWith('--'));
    return tokens.some((tok) => MUTATING_VERBS.has(tok));
  });
}

test('1. Script syntax (bash -n), executable bit, and static security safety audit', () => {
  const stat = fs.statSync(SCRIPT_PATH);
  assert.ok((stat.mode & 0o111) !== 0, 'deploy_lyra_gcp_infrastructure.sh must be executable');

  execFileSync('bash', ['-n', SCRIPT_PATH], { stdio: 'pipe' });

  const content = fs.readFileSync(SCRIPT_PATH, 'utf8');
  assert.ok(content.startsWith('#!/usr/bin/env bash\n'), 'Must start with #!/usr/bin/env bash');
  assert.ok(content.includes('set -Eeuo pipefail'), 'Must enable set -Eeuo pipefail');

  // Strip comments and the explicit blocklist function before scanning for forbidden commands
  const activeCode = content
    .replace(/is_forbidden_destructive_command\(\)[\s\S]*?\n\}/, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');

  assert.doesNotMatch(activeCode, /gcloud[^\n]*\bprojects\s+delete\b/);
  assert.doesNotMatch(activeCode, /gcloud[^\n]*\bsql\s+instances\s+delete\b/);
  assert.doesNotMatch(activeCode, /gcloud[^\n]*\bstorage\s+rm\b/);
  assert.doesNotMatch(activeCode, /gcloud[^\n]*\bset-iam-policy\b/);
  assert.doesNotMatch(activeCode, /gcloud[^\n]*\bkeys\s+create\b/);
  assert.doesNotMatch(activeCode, /roles\/owner|roles\/editor/);
  assert.doesNotMatch(activeCode, /container\s+clusters\s+create|compute\s+instances\s+create/);
  assert.doesNotMatch(activeCode, /secrets\s+versions\s+add|secrets\s+versions\s+access/);
});

test('2. --help exits 0 and documents all required modes, phases, and gates', () => {
  const res = spawnSync('bash', [SCRIPT_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /--inspect/);
  assert.match(res.stdout, /--plan/);
  assert.match(res.stdout, /--apply/);
  assert.match(res.stdout, /--verify/);
  assert.match(res.stdout, /--phase/);
  assert.match(res.stdout, /--approve-cloudsql/);
  assert.match(res.stdout, /--approve-emqx/);
});

test('3. Missing required configuration variables fail fast with explicit missing list', () => {
  const mock = createMockGcloudEnv();
  try {
    const res = spawnSync('bash', [SCRIPT_PATH, '--inspect'], {
      env: { PATH: mock.baseEnv.PATH },
      encoding: 'utf8',
    });
    assert.equal(res.status, 4);
    assert.match(res.stderr, /GCP_PROJECT_ID/);
    assert.match(res.stderr, /WIF_PROVIDER_RESOURCE/);
    assert.match(res.stderr, /DEPLOYMENT_SERVICE_ACCOUNT/);
    assert.equal(mock.readCalls().length, 0);
  } finally {
    mock.cleanup();
  }
});

test('4. Rejects human Gmail (adebayoolusola39@gmail.com) as SA and rejects static JSON keys', () => {
  const mock = createMockGcloudEnv();
  try {
    const gmailRes = spawnSync('bash', [SCRIPT_PATH, '--inspect'], {
      env: { ...mock.baseEnv, RUNTIME_SERVICE_ACCOUNT: 'adebayoolusola39@gmail.com' },
      encoding: 'utf8',
    });
    assert.equal(gmailRes.status, 5);
    assert.match(gmailRes.stderr, /IDENTITY VIOLATION/);

    // Static service_account JSON key must be rejected
    const badKeyPath = path.join(mock.tmpDir, 'bad-key.json');
    fs.writeFileSync(badKeyPath, JSON.stringify({ type: 'service_account', private_key: '-----BEGIN PRIVATE KEY-----' }));
    const keyRes = spawnSync('bash', [SCRIPT_PATH, '--inspect'], {
      env: { ...mock.baseEnv, GOOGLE_APPLICATION_CREDENTIALS: badKeyPath },
      encoding: 'utf8',
    });
    assert.equal(keyRes.status, 6);
    assert.match(keyRes.stderr, /long-lived service-account JSON private key/i);

    // Protected config file world-readable (0644) must be rejected
    const worldReadableCfg = path.join(mock.tmpDir, 'open.env');
    fs.writeFileSync(worldReadableCfg, 'GCP_REGION=europe-west1\n', { mode: 0o644 });
    const cfgRes = spawnSync('bash', [SCRIPT_PATH, '--inspect', '--config', worldReadableCfg], {
      env: mock.baseEnv,
      encoding: 'utf8',
    });
    assert.equal(cfgRes.status, 2);
    assert.match(cfgRes.stderr, /overly permissive mode/i);
  } finally {
    mock.cleanup();
  }
});

test('5. WIF authentication failures, unrestricted WIF trust, and impersonation failures stop cleanly', () => {
  // 5a. Empty active auth account
  const mockNoAuth = createMockGcloudEnv({ activeAccount: '' });
  try {
    const res = spawnSync('bash', [SCRIPT_PATH, '--inspect'], { env: mockNoAuth.baseEnv, encoding: 'utf8' });
    assert.equal(res.status, 7);
    assert.match(res.stderr, /No active authenticated gcloud identity/i);
    assert.equal(getMutatingCalls(mockNoAuth.readCalls()).length, 0);
  } finally {
    mockNoAuth.cleanup();
  }

  // 5b. Impersonation failure
  const mockImpFail = createMockGcloudEnv({ impersonationFails: true });
  try {
    const res = spawnSync('bash', [SCRIPT_PATH, '--inspect'], { env: mockImpFail.baseEnv, encoding: 'utf8' });
    assert.equal(res.status, 8);
    assert.match(res.stderr, /IMPERSONATION FAILED/);
    assert.equal(getMutatingCalls(mockImpFail.readCalls()).length, 0);
  } finally {
    mockImpFail.cleanup();
  }

  // 5c. Unrestricted WIF attributeCondition (empty)
  const mockOpenWif = createMockGcloudEnv({ attributeCondition: '' });
  try {
    const res = spawnSync('bash', [SCRIPT_PATH, '--inspect'], { env: mockOpenWif.baseEnv, encoding: 'utf8' });
    assert.equal(res.status, 8);
    assert.match(res.stderr, /WIF TRUST VIOLATION/);
    assert.equal(getMutatingCalls(mockOpenWif.readCalls()).length, 0);
  } finally {
    mockOpenWif.cleanup();
  }
});

test('6. --inspect, --plan, and --verify execute ZERO mutating gcloud commands and never leak tokens', () => {
  const mock = createMockGcloudEnv();
  try {
    for (const args of [['--inspect'], ['--phase', '1', '--plan'], ['--verify']]) {
      mock.resetLog();
      const res = spawnSync('bash', [SCRIPT_PATH, ...args], { env: mock.baseEnv, encoding: 'utf8' });
      assert.equal(res.status, 0, `${args.join(' ')} failed: ${res.stderr}`);
      const mutCalls = getMutatingCalls(mock.readCalls());
      assert.equal(mutCalls.length, 0, `${args.join(' ')} executed mutating calls: ${mutCalls.join('; ')}`);
      // Verify short-lived token NEVER appeared in stdout or stderr
      assert.doesNotMatch(res.stdout + res.stderr, /ya29\.mock_short_lived_token/);
      assert.doesNotMatch(res.stdout + res.stderr, /SHOULD_NEVER_PRINT/);
    }

    // Check --plan prints required cost and DB tier summary
    const planRes = spawnSync('bash', [SCRIPT_PATH, '--phase', '1', '--plan'], { env: mock.baseEnv, encoding: 'utf8' });
    assert.match(planRes.stdout, /lyra-postgres-prod/);
    assert.match(planRes.stdout, /db-custom-1-3840/);
    assert.match(planRes.stdout, /ESTIMATED MONTHLY RECURRING COSTS/);

    // Check --verify prints all required verification report buckets
    const verifyRes = spawnSync('bash', [SCRIPT_PATH, '--verify'], { env: mock.baseEnv, encoding: 'utf8' });
    assert.match(verifyRes.stdout, /1\. ACTIVE \/ REUSED RESOURCES/);
    assert.match(verifyRes.stdout, /2\. RESOURCES NOT CREATED \/ MISSING/);
    assert.match(verifyRes.stdout, /3\. RESOURCES REQUIRING REMEDIATION/);
    assert.match(verifyRes.stdout, /4\. OUTSTANDING MANUAL CONFIGURATION/);
    assert.match(verifyRes.stdout, /5\. SECURITY CONCERNS/);
    assert.match(verifyRes.stdout, /6\. ESTIMATED RECURRING COSTS/);
  } finally {
    mock.cleanup();
  }
});

test('7. Phase 1 Cloud SQL separate approval gate & idempotency across repeated runs', () => {
  const mock = createMockGcloudEnv({
    existingResources: new Set(['sa:lyra-infra-deploy@lyra-prod-project.iam.gserviceaccount.com']),
  });
  try {
    // Run 1: Phase 1 WITHOUT --approve-cloudsql -> must NOT create Cloud SQL
    const noSqlRes = spawnSync('bash', [SCRIPT_PATH, '--phase', '1', '--apply', '--non-interactive'], {
      env: mock.baseEnv,
      encoding: 'utf8',
    });
    assert.equal(noSqlRes.status, 0, noSqlRes.stderr);
    assert.match(noSqlRes.stderr, /CLOUDSQL GATE BLOCKED/);
    const callsNoSql = mock.readCalls();
    assert.equal(
      callsNoSql.filter((c) => c.includes('sql instances create')).length,
      0,
      'Cloud SQL must NOT be created without --approve-cloudsql'
    );
    // All 32 empty Secret Manager containers created (zero secret versions added!)
    assert.equal(callsNoSql.filter((c) => c.includes('secrets create')).length, 32);
    assert.equal(callsNoSql.filter((c) => c.includes('secrets versions add')).length, 0);

    // Run 2: Phase 1 WITH --approve-cloudsql -> creates Cloud SQL PG16 with private IP & PITR
    mock.resetLog();
    const withSqlRes = spawnSync(
      'bash',
      [SCRIPT_PATH, '--phase', '1', '--apply', '--approve-cloudsql', '--non-interactive'],
      { env: mock.baseEnv, encoding: 'utf8' }
    );
    assert.equal(withSqlRes.status, 0, withSqlRes.stderr);
    const callsWithSql = mock.readCalls();
    const sqlCreateCalls = callsWithSql.filter((c) => c.includes('sql instances create'));
    assert.equal(sqlCreateCalls.length, 1);
    assert.match(sqlCreateCalls[0], /--database-version=POSTGRES_16/);
    assert.match(sqlCreateCalls[0], /--no-assign-ip/);
    assert.match(sqlCreateCalls[0], /--enable-point-in-time-recovery/);
    assert.match(sqlCreateCalls[0], /--deletion-protection/);
    // Previously created non-SQL resources must NOT be re-created!
    assert.equal(callsWithSql.filter((c) => c.includes('secrets create')).length, 0);
    assert.equal(callsWithSql.filter((c) => c.includes('compute networks create')).length, 0);
    assert.equal(callsWithSql.filter((c) => c.includes('storage buckets create')).length, 0);

    // Run 3: Full Phase 1 re-run (idempotency verification) -> ZERO create calls
    mock.resetLog();
    const rerunRes = spawnSync(
      'bash',
      [SCRIPT_PATH, '--phase', '1', '--apply', '--approve-cloudsql', '--non-interactive'],
      { env: mock.baseEnv, encoding: 'utf8' }
    );
    assert.equal(rerunRes.status, 0, rerunRes.stderr);
    const createCallsOnRerun = mock.readCalls().filter((c) => /\bcreate\b/.test(c));
    assert.equal(createCallsOnRerun.length, 0, `Unexpected duplicate create calls: ${createCallsOnRerun.join('; ')}`);
  } finally {
    mock.cleanup();
  }
});

test('8. Phase 2 Pub/Sub + Cloud Scheduler idempotency, telemetry isolation from dispatch, and Phase 3 EMQX TLS gate', () => {
  const mock = createMockGcloudEnv({
    existingResources: new Set([
      'sa:lyra-infra-deploy@lyra-prod-project.iam.gserviceaccount.com',
      'sa:lyra-app-runtime@lyra-prod-project.iam.gserviceaccount.com',
      'sa:lyra-telemetry-worker@lyra-prod-project.iam.gserviceaccount.com',
      'sa:lyra-mqtt-ingest@lyra-prod-project.iam.gserviceaccount.com',
    ]),
  });
  try {
    // Phase 2 first run creates 7 topics (6 + DLQ), 6 subscriptions, 2 scheduler jobs
    const p2Run1 = spawnSync('bash', [SCRIPT_PATH, '--phase', '2', '--apply', '--non-interactive'], {
      env: mock.baseEnv,
      encoding: 'utf8',
    });
    assert.equal(p2Run1.status, 0, p2Run1.stderr);
    const p2Calls = mock.readCalls();
    assert.equal(p2Calls.filter((c) => c.includes('pubsub topics create')).length, 7);
    assert.equal(p2Calls.filter((c) => c.includes('pubsub subscriptions create')).length, 6);
    assert.equal(p2Calls.filter((c) => c.includes('scheduler jobs create http')).length, 2);

    // Verify TELEMETRY_SERVICE_ACCOUNT is NEVER granted publisher/subscriber on lyra-dispatch-events
    const badDispatchGrants = p2Calls.filter(
      (c) =>
        (c.includes('lyra-dispatch-events') || c.includes('lyra-sub-dispatch-ack')) &&
        c.includes('lyra-telemetry-worker@')
    );
    assert.equal(badDispatchGrants.length, 0, 'Telemetry SA must have ZERO permissions on dispatch topic/subscription');

    // Phase 2 second run -> idempotent (ZERO create calls)
    mock.resetLog();
    const p2Run2 = spawnSync('bash', [SCRIPT_PATH, '--phase', '2', '--apply', '--non-interactive'], {
      env: mock.baseEnv,
      encoding: 'utf8',
    });
    assert.equal(p2Run2.status, 0, p2Run2.stderr);
    assert.equal(mock.readCalls().filter((c) => /\bcreate\b/.test(c)).length, 0);

    // Phase 3 without --approve-emqx is blocked
    const p3Blocked = spawnSync('bash', [SCRIPT_PATH, '--phase', '3', '--apply', '--non-interactive'], {
      env: mock.baseEnv,
      encoding: 'utf8',
    });
    assert.equal(p3Blocked.status, 9);
    assert.match(p3Blocked.stderr, /EMQX GATE BLOCKED/);

    // Phase 3 with insecure mqtt:// (non-TLS) is rejected
    const p3NoTls = spawnSync(
      'bash',
      [SCRIPT_PATH, '--phase', '3', '--apply', '--approve-emqx', '--non-interactive'],
      { env: { ...mock.baseEnv, EMQX_BROKER_ENDPOINT: 'mqtt://insecure.example.com:1883' }, encoding: 'utf8' }
    );
    assert.equal(p3NoTls.status, 9);
    assert.match(p3NoTls.stderr, /TLS REQUIREMENT VIOLATION/);
  } finally {
    mock.cleanup();
  }
});

test('9. Secret redaction scrubs OAuth tokens, JWTs, and live payment keys from logs', () => {
  const res = spawnSync(
    'bash',
    [
      '-c',
      `source <(sed -n '/^redact_sensitive()/,/^}/p' "${SCRIPT_PATH}"); printf '%s\\n' "Bearer abcdef123456 ya29.a0ARrdaM12345 sk_live_secret999 password=SuperSecret123" | redact_sensitive`,
    ],
    { encoding: 'utf8' }
  );
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stdout, /abcdef123456/);
  assert.doesNotMatch(res.stdout, /ya29\.a0ARrdaM12345/);
  assert.doesNotMatch(res.stdout, /sk_live_secret999/);
  assert.doesNotMatch(res.stdout, /SuperSecret123/);
  assert.match(res.stdout, /\[REDACTED_TOKEN\]/);
  assert.match(res.stdout, /\[REDACTED_OAUTH_TOKEN\]/);
  assert.match(res.stdout, /\[REDACTED_PAYMENT_KEY\]/);
  assert.match(res.stdout, /\[REDACTED\]/);
});
