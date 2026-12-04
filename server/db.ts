import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { UserRole } from './types.ts';

const DB_PATH = path.resolve(process.cwd(), 'solar_intelligence.db');

function openDatabaseSafely(): DatabaseSync {
  let conn = new DatabaseSync(DB_PATH);
  try {
    conn.exec('PRAGMA journal_mode = WAL;');
    conn.exec('PRAGMA foreign_keys = ON;');
    return conn;
  } catch (err) {
    const code = (err as { code?: string; errcode?: number })?.errcode;
    if (code === 11 || String(err).includes('malformed')) {
      try {
        conn.close();
      } catch {
        // ignore close errors
      }
      for (const suffix of ['', '-wal', '-shm']) {
        const target = `${DB_PATH}${suffix}`;
        if (fs.existsSync(target)) {
          fs.rmSync(target, { force: true });
        }
      }
      conn = new DatabaseSync(DB_PATH);
      conn.exec('PRAGMA journal_mode = WAL;');
      conn.exec('PRAGMA foreign_keys = ON;');
      return conn;
    }
    throw err;
  }
}

export const db = openDatabaseSafely();

export function initSchema(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tenants (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      primary_region TEXT NOT NULL,
      supported_languages TEXT NOT NULL,
      shadow_mode INTEGER NOT NULL DEFAULT 1,
      autonomy_max_level TEXT NOT NULL DEFAULT 'L1',
      support_email TEXT NOT NULL,
      support_phone TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tenant_users (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      role TEXT NOT NULL,
      region TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY (tenant_id) REFERENCES tenants(id)
    );

    CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      contact_channel TEXT NOT NULL,
      phone_or_handle TEXT NOT NULL,
      telemetry_consent INTEGER NOT NULL DEFAULT 1,
      consent_recorded_at TEXT NOT NULL,
      FOREIGN KEY (tenant_id) REFERENCES tenants(id)
    );

    CREATE TABLE IF NOT EXISTS equipment_models (
      id TEXT PRIMARY KEY,
      manufacturer TEXT NOT NULL,
      family TEXT NOT NULL,
      model_number TEXT NOT NULL,
      variant TEXT NOT NULL,
      category TEXT NOT NULL,
      specs TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS equipment_documents (
      id TEXT PRIMARY KEY,
      equipment_model_id TEXT NOT NULL,
      title TEXT NOT NULL,
      document_type TEXT NOT NULL,
      version TEXT NOT NULL,
      effective_date TEXT NOT NULL,
      visibility TEXT NOT NULL,
      owner_tenant_id TEXT NOT NULL,
      uploaded_by_user_id TEXT NOT NULL,
      source_attribution TEXT NOT NULL,
      rights_confirmed INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      reviewer_id TEXT,
      review_reason TEXT,
      reviewed_at TEXT,
      extracted_specs TEXT NOT NULL,
      passages TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (equipment_model_id) REFERENCES equipment_models(id)
    );

    CREATE TABLE IF NOT EXISTS installations (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      site_name TEXT NOT NULL,
      city TEXT NOT NULL,
      country TEXT NOT NULL,
      latitude REAL NOT NULL,
      longitude REAL NOT NULL,
      timezone TEXT NOT NULL,
      installed_capacity_kwp REAL NOT NULL,
      inverter_model_id TEXT NOT NULL,
      inverter_capacity_kw REAL NOT NULL,
      inverter_surge_kw REAL NOT NULL,
      inverter_efficiency REAL NOT NULL,
      battery_model_id TEXT NOT NULL,
      battery_nominal_kwh REAL NOT NULL,
      battery_chemistry TEXT NOT NULL,
      battery_permitted_dod REAL NOT NULL,
      battery_soh REAL NOT NULL,
      module_model_id TEXT NOT NULL,
      system_derate_factor REAL NOT NULL,
      commissioning_date TEXT NOT NULL,
      commissioning_baseline_kw REAL NOT NULL,
      baseline_source TEXT NOT NULL,
      string_topology TEXT NOT NULL,
      status TEXT NOT NULL,
      current_revision INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY (tenant_id) REFERENCES tenants(id),
      FOREIGN KEY (customer_id) REFERENCES customers(id)
    );

    CREATE TABLE IF NOT EXISTS installation_revisions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      revision_number INTEGER NOT NULL,
      change_summary TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      recorded_by_user_id TEXT NOT NULL,
      source_type TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (installation_id) REFERENCES installations(id)
    );

    CREATE TABLE IF NOT EXISTS load_items (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      appliance_name TEXT NOT NULL,
      rated_watts REAL NOT NULL,
      surge_watts REAL NOT NULL,
      duty_cycle_hours_per_day REAL NOT NULL,
      priority_tier TEXT NOT NULL,
      schedule_window TEXT NOT NULL,
      source_type TEXT NOT NULL,
      added_at TEXT NOT NULL,
      FOREIGN KEY (installation_id) REFERENCES installations(id)
    );

    CREATE TABLE IF NOT EXISTS telemetry_points (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      pv_kw REAL,
      expected_kw REAL,
      load_kw REAL,
      battery_soc_pct REAL,
      battery_kw REAL,
      grid_kw REAL,
      irradiance_wm2 REAL,
      ambient_temp_c REAL,
      inverter_temp_c REAL,
      mppt1_v REAL,
      mppt1_a REAL,
      mppt2_v REAL,
      mppt2_a REAL,
      fault_code TEXT,
      source_type TEXT NOT NULL,
      quality_flag TEXT NOT NULL,
      FOREIGN KEY (installation_id) REFERENCES installations(id)
    );

    CREATE INDEX IF NOT EXISTS idx_telemetry_inst_ts ON telemetry_points(tenant_id, installation_id, timestamp);

    CREATE TABLE IF NOT EXISTS weather_cache (
      installation_id TEXT PRIMARY KEY,
      fetched_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS support_cases (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      title TEXT NOT NULL,
      symptom_description TEXT NOT NULL,
      category TEXT NOT NULL,
      state TEXT NOT NULL,
      safety_flagged INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (tenant_id) REFERENCES tenants(id),
      FOREIGN KEY (installation_id) REFERENCES installations(id)
    );

    CREATE TABLE IF NOT EXISTS case_messages (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      case_id TEXT NOT NULL,
      sender_role TEXT NOT NULL,
      sender_name TEXT NOT NULL,
      body TEXT NOT NULL,
      evidence_tag TEXT,
      visibility TEXT NOT NULL DEFAULT 'customer_visible',
      created_at TEXT NOT NULL,
      FOREIGN KEY (case_id) REFERENCES support_cases(id)
    );

    CREATE TABLE IF NOT EXISTS calculation_runs (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      function_name TEXT NOT NULL,
      engine_version TEXT NOT NULL,
      executed_at TEXT NOT NULL,
      inputs_json TEXT NOT NULL,
      units_json TEXT NOT NULL,
      assumptions_json TEXT NOT NULL,
      outputs_json TEXT NOT NULL,
      constraint_violations_json TEXT NOT NULL,
      source_references_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS diagnostic_runs (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      state TEXT NOT NULL,
      triage_category TEXT NOT NULL,
      triage_rationale TEXT NOT NULL,
      safety_triggered INTEGER NOT NULL,
      safety_reason TEXT,
      intervention_level TEXT NOT NULL,
      model_id TEXT NOT NULL,
      prompt_version TEXT NOT NULL,
      engine_version TEXT NOT NULL,
      sources_consulted_json TEXT NOT NULL,
      hypotheses_json TEXT NOT NULL,
      missing_evidence_json TEXT NOT NULL,
      safe_actions_json TEXT NOT NULL,
      blocked_actions_json TEXT NOT NULL,
      calculation_ids_json TEXT NOT NULL,
      customer_draft TEXT NOT NULL,
      approval_status TEXT NOT NULL,
      approved_by TEXT,
      approved_at TEXT,
      escalation_recommended INTEGER NOT NULL,
      escalation_reason TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (case_id) REFERENCES support_cases(id)
    );

    CREATE TABLE IF NOT EXISTS work_orders (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      case_id TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      assigned_technician_id TEXT,
      priority TEXT NOT NULL,
      status TEXT NOT NULL,
      diagnostic_brief TEXT NOT NULL,
      inspection_plan_json TEXT NOT NULL,
      technician_findings TEXT,
      confirmed_root_cause TEXT,
      corrective_action TEXT,
      parts_used TEXT,
      customer_confirmed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      FOREIGN KEY (tenant_id) REFERENCES tenants(id),
      FOREIGN KEY (case_id) REFERENCES support_cases(id)
    );

    CREATE TABLE IF NOT EXISTS audit_events (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      actor_user_id TEXT NOT NULL,
      actor_role TEXT NOT NULL,
      action TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      details_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS telemetry_integrations (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      adapter_type TEXT NOT NULL,
      device_serial TEXT NOT NULL,
      mqtt_topic_acl TEXT NOT NULL,
      credential_fingerprint TEXT NOT NULL,
      polling_interval_sec INTEGER NOT NULL,
      freshness_sla_sec INTEGER NOT NULL,
      last_seen_at TEXT,
      status TEXT NOT NULL,
      quality_summary TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (tenant_id) REFERENCES tenants(id),
      FOREIGN KEY (installation_id) REFERENCES installations(id)
    );

    CREATE TABLE IF NOT EXISTS telemetry_alerts (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      alert_type TEXT NOT NULL,
      severity TEXT NOT NULL,
      metric_name TEXT NOT NULL,
      observed_value TEXT NOT NULL,
      threshold_value TEXT NOT NULL,
      message TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      acknowledged_by TEXT,
      FOREIGN KEY (tenant_id) REFERENCES tenants(id),
      FOREIGN KEY (installation_id) REFERENCES installations(id)
    );

    CREATE TABLE IF NOT EXISTS warranty_records (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      equipment_model_id TEXT NOT NULL,
      serial_number TEXT NOT NULL,
      component_role TEXT NOT NULL,
      warranty_provider TEXT NOT NULL,
      start_date TEXT,
      term_months INTEGER NOT NULL,
      proof_of_purchase_ref TEXT,
      terms_summary TEXT NOT NULL,
      derived_status TEXT NOT NULL,
      claim_status TEXT NOT NULL DEFAULT 'none',
      claim_notes TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (tenant_id) REFERENCES tenants(id),
      FOREIGN KEY (installation_id) REFERENCES installations(id)
    );

    CREATE TABLE IF NOT EXISTS maintenance_schedules (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      task_title TEXT NOT NULL,
      interval_days INTEGER NOT NULL,
      last_completed_at TEXT,
      next_due_at TEXT NOT NULL,
      assigned_role TEXT NOT NULL,
      checklist_json TEXT NOT NULL,
      status TEXT NOT NULL,
      FOREIGN KEY (tenant_id) REFERENCES tenants(id),
      FOREIGN KEY (installation_id) REFERENCES installations(id)
    );

    CREATE TABLE IF NOT EXISTS remote_commands (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      case_id TEXT,
      parameter_name TEXT NOT NULL,
      current_value TEXT NOT NULL,
      proposed_value TEXT NOT NULL,
      unit TEXT NOT NULL,
      manufacturer_source TEXT NOT NULL,
      expected_effect TEXT NOT NULL,
      policy_validation_status TEXT NOT NULL,
      policy_notes TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      proposed_by TEXT NOT NULL,
      approved_by TEXT,
      executed_at TEXT,
      rollback_value TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (tenant_id) REFERENCES tenants(id),
      FOREIGN KEY (installation_id) REFERENCES installations(id)
    );

    -- v1.1 Identity & Credentials (Section 8.1)
    CREATE TABLE IF NOT EXISTS platform_users (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'CONTACT_VERIFICATION_PENDING',
      account_purpose TEXT NOT NULL DEFAULT 'customer',
      country_code TEXT NOT NULL DEFAULT 'NG',
      locale TEXT NOT NULL DEFAULT 'en-NG',
      timezone TEXT NOT NULL DEFAULT 'Africa/Lagos',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deactivated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS user_identities (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_subject TEXT NOT NULL,
      email_normalized TEXT,
      phone_e164 TEXT,
      password_hash TEXT,
      credential_status TEXT NOT NULL DEFAULT 'ACTIVE',
      verified_at TEXT,
      created_at TEXT NOT NULL,
      UNIQUE (provider, provider_subject),
      FOREIGN KEY (user_id) REFERENCES platform_users(id)
    );

    CREATE TABLE IF NOT EXISTS user_contacts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      contact_type TEXT NOT NULL,
      contact_value_normalized TEXT NOT NULL,
      is_primary INTEGER NOT NULL DEFAULT 1,
      verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED',
      verified_at TEXT,
      UNIQUE (contact_type, contact_value_normalized),
      FOREIGN KEY (user_id) REFERENCES platform_users(id)
    );

    CREATE TABLE IF NOT EXISTS verification_challenges (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      destination TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      expires_at TEXT NOT NULL,
      consumed_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES platform_users(id)
    );

    CREATE TABLE IF NOT EXISTS oidc_transactions (
      state TEXT PRIMARY KEY,
      nonce TEXT NOT NULL,
      code_verifier TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      purpose TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS user_devices (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      device_label TEXT NOT NULL,
      platform TEXT NOT NULL,
      browser TEXT NOT NULL,
      origin TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      trusted_at TEXT NOT NULL,
      revoked_at TEXT,
      FOREIGN KEY (user_id) REFERENCES platform_users(id)
    );

    CREATE TABLE IF NOT EXISTS user_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      session_hash TEXT NOT NULL UNIQUE,
      csrf_token_hash TEXT NOT NULL,
      device_id TEXT NOT NULL,
      active_org_id TEXT,
      mfa_verified INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      FOREIGN KEY (user_id) REFERENCES platform_users(id)
    );

    CREATE TABLE IF NOT EXISTS user_consents (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      consent_type TEXT NOT NULL,
      policy_version TEXT NOT NULL,
      accepted_at TEXT NOT NULL,
      source TEXT NOT NULL,
      locale TEXT NOT NULL,
      withdrawn_at TEXT,
      FOREIGN KEY (user_id) REFERENCES platform_users(id)
    );

    -- v1.1 Organisations, Provisioning, Invitations & Access Grants (Section 8.2 & 8.4)
    CREATE TABLE IF NOT EXISTS organisation_profiles (
      organisation_id TEXT PRIMARY KEY,
      legal_name TEXT NOT NULL,
      display_name TEXT NOT NULL,
      business_type TEXT NOT NULL DEFAULT 'solar_installer',
      country_code TEXT NOT NULL DEFAULT 'NG',
      timezone TEXT NOT NULL DEFAULT 'Africa/Lagos',
      currency TEXT NOT NULL DEFAULT 'NGN',
      support_email TEXT NOT NULL,
      support_phone TEXT NOT NULL,
      service_regions TEXT NOT NULL,
      onboarding_stage TEXT NOT NULL DEFAULT 'business_identity',
      completed_stages_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      created_by_user_id TEXT NOT NULL,
      provisioned_at TEXT,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (organisation_id) REFERENCES tenants(id)
    );

    CREATE TABLE IF NOT EXISTS organisation_memberships (
      id TEXT PRIMARY KEY,
      organisation_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      legacy_tenant_user_id TEXT,
      role_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      invited_by TEXT,
      joined_at TEXT NOT NULL,
      suspended_at TEXT,
      revoked_at TEXT,
      UNIQUE (organisation_id, user_id),
      FOREIGN KEY (organisation_id) REFERENCES tenants(id),
      FOREIGN KEY (user_id) REFERENCES platform_users(id)
    );

    CREATE TABLE IF NOT EXISTS organisation_invitations (
      id TEXT PRIMARY KEY,
      organisation_id TEXT NOT NULL,
      destination_normalized TEXT NOT NULL,
      role_key TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'PENDING',
      expires_at TEXT NOT NULL,
      invited_by TEXT NOT NULL,
      accepted_by TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (organisation_id) REFERENCES tenants(id)
    );

    CREATE TABLE IF NOT EXISTS installation_access_grants (
      id TEXT PRIMARY KEY,
      installation_id TEXT NOT NULL,
      organisation_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      relationship_type TEXT NOT NULL,
      permission_set_json TEXT NOT NULL,
      claim_token_hash TEXT,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      granted_by TEXT,
      starts_at TEXT NOT NULL,
      ends_at TEXT,
      revoked_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (installation_id) REFERENCES installations(id),
      FOREIGN KEY (organisation_id) REFERENCES tenants(id),
      FOREIGN KEY (user_id) REFERENCES platform_users(id)
    );

    CREATE TABLE IF NOT EXISTS provisioning_jobs (
      id TEXT PRIMARY KEY,
      organisation_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      current_step TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 1,
      last_error_code TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      FOREIGN KEY (organisation_id) REFERENCES tenants(id)
    );

    CREATE TABLE IF NOT EXISTS provisioning_steps (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      step_key TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 1,
      started_at TEXT NOT NULL,
      completed_at TEXT,
      error_code TEXT,
      output_reference TEXT,
      UNIQUE (job_id, step_key),
      FOREIGN KEY (job_id) REFERENCES provisioning_jobs(id)
    );

    -- v1.1 Subscriptions, Plans, Billing & Entitlements (Section 8.3)
    CREATE TABLE IF NOT EXISTS plans (
      id TEXT PRIMARY KEY,
      scope_type TEXT NOT NULL,
      plan_key TEXT NOT NULL,
      name TEXT NOT NULL,
      target_audience TEXT NOT NULL,
      billing_period TEXT NOT NULL,
      currency TEXT NOT NULL,
      price_minor INTEGER NOT NULL,
      features_json TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      version INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS subscriptions (
      id TEXT PRIMARY KEY,
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      status TEXT NOT NULL,
      trial_started_at TEXT,
      trial_ends_at TEXT,
      current_period_start TEXT NOT NULL,
      current_period_end TEXT NOT NULL,
      cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
      provider TEXT NOT NULL DEFAULT 'paystack_adapter',
      created_at TEXT NOT NULL,
      FOREIGN KEY (plan_id) REFERENCES plans(id)
    );

    CREATE TABLE IF NOT EXISTS payment_transactions (
      id TEXT PRIMARY KEY,
      subscription_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_reference TEXT NOT NULL UNIQUE,
      amount_minor INTEGER NOT NULL,
      currency TEXT NOT NULL,
      status TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      occurred_at TEXT NOT NULL,
      FOREIGN KEY (subscription_id) REFERENCES subscriptions(id)
    );

    CREATE TABLE IF NOT EXISTS billing_events (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      provider_event_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      signature_verified INTEGER NOT NULL,
      received_at TEXT NOT NULL,
      processed_at TEXT,
      processing_status TEXT NOT NULL,
      payload_redacted TEXT NOT NULL,
      UNIQUE (provider, provider_event_id)
    );

    CREATE TABLE IF NOT EXISTS invoices (
      id TEXT PRIMARY KEY,
      subscription_id TEXT NOT NULL,
      invoice_number TEXT NOT NULL UNIQUE,
      amount_due_minor INTEGER NOT NULL,
      amount_paid_minor INTEGER NOT NULL,
      currency TEXT NOT NULL,
      status TEXT NOT NULL,
      due_at TEXT NOT NULL,
      paid_at TEXT,
      provider_invoice_ref TEXT NOT NULL,
      FOREIGN KEY (subscription_id) REFERENCES subscriptions(id)
    );

    CREATE TABLE IF NOT EXISTS usage_records (
      id TEXT PRIMARY KEY,
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      feature_key TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      unit TEXT NOT NULL,
      period_start TEXT NOT NULL,
      period_end TEXT NOT NULL,
      source_event_id TEXT NOT NULL UNIQUE
    );

    -- v1.1 PWA Branding, Domains, Install Events & Push Subscriptions (Section 8.4)
    CREATE TABLE IF NOT EXISTS tenant_brand_profiles (
      id TEXT PRIMARY KEY,
      organisation_id TEXT NOT NULL UNIQUE,
      brand_name TEXT NOT NULL,
      short_name TEXT NOT NULL,
      theme_color TEXT NOT NULL,
      background_color TEXT NOT NULL,
      logo_url TEXT NOT NULL,
      manifest_config_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      FOREIGN KEY (organisation_id) REFERENCES tenants(id)
    );

    CREATE TABLE IF NOT EXISTS tenant_domains (
      id TEXT PRIMARY KEY,
      organisation_id TEXT NOT NULL,
      hostname TEXT NOT NULL UNIQUE,
      verification_status TEXT NOT NULL DEFAULT 'PENDING',
      verification_token TEXT NOT NULL,
      primary_domain INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      verified_at TEXT,
      FOREIGN KEY (organisation_id) REFERENCES tenants(id)
    );

    CREATE TABLE IF NOT EXISTS pwa_install_events (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      origin TEXT NOT NULL,
      device_id TEXT NOT NULL,
      browser TEXT NOT NULL,
      platform TEXT NOT NULL,
      event_type TEXT NOT NULL,
      occurred_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      origin TEXT NOT NULL,
      device_id TEXT NOT NULL,
      endpoint_encrypted TEXT NOT NULL,
      key_material_encrypted TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      revoked_at TEXT,
      FOREIGN KEY (user_id) REFERENCES platform_users(id)
    );

    -- v1.1 MFA, Entitlement Overrides, Transactional Outbox & Support Elevation (Sections 8.1, 8.3, 8.4, TEN-010)
    CREATE TABLE IF NOT EXISTS user_mfa_methods (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      method TEXT NOT NULL,
      secret_encrypted TEXT NOT NULL,
      recovery_codes_hash_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'ENROLMENT_PENDING',
      enrolled_at TEXT,
      last_used_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES platform_users(id)
    );

    CREATE TABLE IF NOT EXISTS entitlement_overrides (
      id TEXT PRIMARY KEY,
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      feature_key TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      limit_value INTEGER,
      starts_at TEXT NOT NULL,
      ends_at TEXT,
      reason TEXT NOT NULL,
      approved_by TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS outbox_events (
      id TEXT PRIMARY KEY,
      aggregate_type TEXT NOT NULL,
      aggregate_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      correlation_id TEXT,
      created_at TEXT NOT NULL,
      published_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS support_elevations (
      id TEXT PRIMARY KEY,
      actor_user_id TEXT NOT NULL,
      target_organisation_id TEXT NOT NULL,
      purpose TEXT NOT NULL,
      approved_by TEXT NOT NULL,
      starts_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (target_organisation_id) REFERENCES tenants(id)
    );

    CREATE TABLE IF NOT EXISTS case_idempotency_keys (
      idempotency_key TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      case_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
}

export function recordAuditEvent(params: {
  tenant_id: string;
  actor_user_id: string;
  actor_role: UserRole;
  action: string;
  resource_type: string;
  resource_id: string;
  details: Record<string, unknown>;
}): string {
  const id = `aud_${crypto.randomUUID().slice(0, 12)}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO audit_events (id, tenant_id, actor_user_id, actor_role, action, resource_type, resource_id, details_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    params.tenant_id,
    params.actor_user_id,
    params.actor_role,
    params.action,
    params.resource_type,
    params.resource_id,
    JSON.stringify(params.details),
    now
  );
  return id;
}
