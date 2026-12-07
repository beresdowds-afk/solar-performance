export type UserRole =
  | 'platform_admin'
  | 'knowledge_curator'
  | 'installer_principal'
  | 'support_agent'
  | 'technician'
  | 'customer'
  | 'contributor';

export type DataSourceType =
  | 'manufacturer_document'
  | 'commissioning_measurement'
  | 'device_telemetry'
  | 'weather_provider'
  | 'technician_observation'
  | 'customer_statement'
  | 'ocr_extraction'
  | 'model_estimate'
  | 'nameplate'
  | 'unknown';

export type ClaimType =
  | 'measured_fact'
  | 'documented_fact'
  | 'commissioning_record'
  | 'technician_confirmed_fact'
  | 'customer_reported_fact'
  | 'modelled_estimate'
  | 'inference'
  | 'hypothesis';

export type TelemetryQualityFlag = 'valid' | 'stale' | 'gap' | 'outlier' | 'estimated';

export type DocumentStatus =
  | 'pending_review'
  | 'approved'
  | 'rejected'
  | 'quarantined'
  | 'superseded';

export type SafetyInterventionLevel = 'L0' | 'L1' | 'L2' | 'L3';

export type DiagnosticState =
  | 'RECEIVED'
  | 'SAFETY_SCREEN'
  | 'CONTEXT_ASSEMBLY'
  | 'EVIDENCE_GATHERING'
  | 'ENGINEERING_ANALYSIS'
  | 'HYPOTHESIS_TESTING'
  | 'SAFE_RESOLUTION'
  | 'ESCALATED'
  | 'FOLLOW_UP'
  | 'CLOSED';

export type TriageCategory =
  | 'safety'
  | 'performance'
  | 'availability'
  | 'expectation'
  | 'configuration'
  | 'maintenance'
  | 'unknown';

export interface Tenant {
  id: string;
  name: string;
  slug: string;
  primary_region: string;
  supported_languages: string[];
  shadow_mode: boolean;
  autonomy_max_level: 'L0' | 'L1';
  support_email: string;
  support_phone: string;
  created_at: string;
}

export interface TenantUser {
  id: string;
  tenant_id: string;
  name: string;
  email: string;
  role: UserRole;
  region: string;
  active: boolean;
}

export interface Customer {
  id: string;
  tenant_id: string;
  name: string;
  contact_channel: 'web' | 'whatsapp' | 'email';
  phone_or_handle: string;
  telemetry_consent: boolean;
  consent_recorded_at: string;
}

export interface StringConfig {
  mppt_channel: string;
  modules_in_series: number;
  parallel_strings: number;
  module_model_id: string;
  tilt_deg: number;
  azimuth_deg: number;
  shading_note: string;
}

export interface Installation {
  id: string;
  tenant_id: string;
  customer_id: string;
  customer_name?: string;
  site_name: string;
  city: string;
  country: string;
  latitude: number;
  longitude: number;
  timezone: string;
  installed_capacity_kwp: number;
  inverter_model_id: string;
  inverter_capacity_kw: number;
  inverter_surge_kw: number;
  inverter_efficiency: number;
  battery_model_id: string;
  battery_nominal_kwh: number;
  battery_chemistry: string;
  battery_permitted_dod: number;
  battery_soh: number;
  module_model_id: string;
  system_derate_factor: number;
  commissioning_date: string;
  commissioning_baseline_kw: number;
  baseline_source: DataSourceType;
  string_topology: StringConfig[];
  status: 'nominal' | 'degraded' | 'fault' | 'maintenance';
  current_revision: number;
}

export interface LoadItem {
  id: string;
  tenant_id: string;
  installation_id: string;
  appliance_name: string;
  rated_watts: number;
  surge_watts: number;
  duty_cycle_hours_per_day: number;
  priority_tier: 'critical' | 'essential' | 'discretionary';
  schedule_window: string;
  source_type: DataSourceType;
  added_at: string;
}

export interface EquipmentModel {
  id: string;
  manufacturer: string;
  family: string;
  model_number: string;
  variant: string;
  category: 'inverter' | 'pv_module' | 'battery' | 'controller';
  specs: Record<string, string | number | boolean>;
  created_at: string;
}

export interface EquipmentDocument {
  id: string;
  equipment_model_id: string;
  manufacturer?: string;
  model_number?: string;
  title: string;
  document_type: 'datasheet' | 'manual' | 'fault_codes' | 'compatibility_bulletin' | 'sop';
  version: string;
  effective_date: string;
  visibility: 'shared' | 'private';
  owner_tenant_id: string;
  uploaded_by_user_id: string;
  uploaded_by_name?: string;
  source_attribution: string;
  rights_confirmed: boolean;
  content_hash: string;
  status: DocumentStatus;
  reviewer_id: string | null;
  review_reason: string | null;
  reviewed_at: string | null;
  extracted_specs: Record<string, string | number | boolean>;
  passages: Array<{ page: number; section: string; text: string; confidence: number }>;
  created_at: string;
}

export interface TelemetryPoint {
  id: number;
  tenant_id: string;
  installation_id: string;
  timestamp: string;
  pv_kw: number | null;
  expected_kw: number | null;
  load_kw: number | null;
  battery_soc_pct: number | null;
  battery_kw: number | null;
  grid_kw: number | null;
  irradiance_wm2: number | null;
  ambient_temp_c: number | null;
  inverter_temp_c: number | null;
  mppt1_v: number | null;
  mppt1_a: number | null;
  mppt2_v: number | null;
  mppt2_a: number | null;
  fault_code: string | null;
  source_type: 'telemetry' | 'manual' | 'ocr';
  quality_flag: TelemetryQualityFlag;
}

export interface WeatherSnapshot {
  provider: string;
  status: 'live' | 'cached' | 'unavailable';
  data_type: 'satellite_forecast_model' | 'unavailable';
  fetched_at: string;
  timezone: string;
  current_ghi_wm2: number | null;
  current_temp_c: number | null;
  current_cloud_cover_pct: number | null;
  hourly: Array<{
    timestamp: string;
    ghi_wm2: number;
    dni_wm2: number;
    temp_c: number;
    cloud_cover_pct: number;
  }>;
  error_message?: string;
}

export interface CalculationResult {
  id: string;
  function_name: string;
  engine_version: string;
  executed_at: string;
  inputs: Record<string, unknown>;
  units: Record<string, string>;
  assumptions: string[];
  outputs: Record<string, unknown>;
  constraint_violations: string[];
  source_references: string[];
}

export interface DiagnosticHypothesis {
  title: string;
  claim_type: ClaimType;
  likelihood: 'primary' | 'secondary' | 'unlikely';
  supporting_evidence: string[];
  contradicting_evidence: string[];
  confidence_band: 'high' | 'medium' | 'low' | 'insufficient_evidence';
}

export interface DiagnosticRun {
  id: string;
  case_id: string;
  tenant_id: string;
  installation_id: string;
  state: DiagnosticState;
  triage_category: TriageCategory;
  triage_rationale: string;
  safety_triggered: boolean;
  safety_reason: string | null;
  intervention_level: SafetyInterventionLevel;
  model_id: string;
  prompt_version: string;
  engine_version: string;
  sources_consulted: Array<{ source: string; type: string; freshness: string }>;
  hypotheses: DiagnosticHypothesis[];
  missing_evidence: string[];
  safe_actions: Array<{ level: 'L0' | 'L1'; action: string; policy_checked: boolean }>;
  blocked_actions: string[];
  calculation_ids: string[];
  customer_draft: string;
  approval_status: 'not_required' | 'pending_human_approval' | 'approved' | 'rejected';
  approved_by: string | null;
  approved_at: string | null;
  escalation_recommended: boolean;
  escalation_reason: string | null;
  created_at: string;
}

export interface SupportCase {
  id: string;
  tenant_id: string;
  installation_id: string;
  installation_name?: string;
  customer_id: string;
  customer_name?: string;
  channel: 'web' | 'whatsapp' | 'email';
  title: string;
  symptom_description: string;
  category: TriageCategory;
  state: DiagnosticState;
  safety_flagged: boolean;
  created_at: string;
  updated_at: string;
}

export interface WorkOrder {
  id: string;
  tenant_id: string;
  case_id: string;
  installation_id: string;
  site_name?: string;
  assigned_technician_id: string | null;
  assigned_technician_name?: string | null;
  priority: 'critical_safety' | 'high' | 'normal';
  status: 'open' | 'assigned' | 'in_progress' | 'completed';
  diagnostic_brief: string;
  inspection_plan: string[];
  technician_findings: string | null;
  confirmed_root_cause: string | null;
  corrective_action: string | null;
  parts_used: string | null;
  customer_confirmed: boolean;
  created_at: string;
  completed_at: string | null;
}

export interface AuditEvent {
  id: string;
  tenant_id: string;
  actor_user_id: string;
  actor_role: UserRole;
  action: string;
  resource_type: string;
  resource_id: string;
  details: Record<string, unknown>;
  created_at: string;
}

export type ManufacturerId =
  | 'deye'
  | 'victron'
  | 'growatt'
  | 'must'
  | 'felicity'
  | 'solis'
  | 'srne'
  | 'huawei'
  | 'sungrow'
  | 'luxpower'
  | 'sako'
  | 'sunpolo'
  | 'lithtech'
  | 'thinkpower';

export type AdapterType =
  | 'deye_cloud'
  | 'victron_vrm'
  | 'solis_cloud'
  | 'growatt_cloud'
  | 'huawei_fusionsolar'
  | 'sungrow_isolarcloud'
  | 'luxpower_gateway'
  | 'must_modbus'
  | 'felicity_modbus'
  | 'srne_modbus'
  | 'sako_modbus'
  | 'sunpolo_modbus'
  | 'lithtech_modbus'
  | 'thinkpower_modbus'
  | 'mqtt_gateway'
  | 'smart_meter';

export interface TelemetryIntegration {
  id: string;
  tenant_id: string;
  installation_id: string;
  site_name?: string;
  adapter_type: AdapterType;
  device_serial: string;
  mqtt_topic_acl: string;
  credential_fingerprint: string;
  polling_interval_sec: number;
  freshness_sla_sec: number;
  last_seen_at: string | null;
  status: 'connected' | 'stale' | 'error' | 'paused';
  quality_summary: string;
  created_at: string;
}

export interface TelemetryAlert {
  id: string;
  tenant_id: string;
  installation_id: string;
  site_name?: string;
  alert_type: string;
  severity: 'critical' | 'warning' | 'info';
  metric_name: string;
  observed_value: string;
  threshold_value: string;
  message: string;
  status: 'active' | 'acknowledged' | 'resolved';
  created_at: string;
  acknowledged_by: string | null;
}

export interface WarrantyRecord {
  id: string;
  tenant_id: string;
  installation_id: string;
  site_name?: string;
  equipment_model_id: string;
  model_label?: string;
  serial_number: string;
  component_role: 'inverter' | 'battery' | 'pv_module';
  warranty_provider: string;
  start_date: string | null;
  term_months: number;
  proof_of_purchase_ref: string | null;
  terms_summary: string;
  derived_status: 'active' | 'expiring_soon' | 'expired' | 'uncertain';
  claim_status: 'none' | 'draft' | 'submitted' | 'approved' | 'denied';
  claim_notes: string | null;
  created_at: string;
}

export interface MaintenanceSchedule {
  id: string;
  tenant_id: string;
  installation_id: string;
  site_name?: string;
  task_title: string;
  interval_days: number;
  last_completed_at: string | null;
  next_due_at: string;
  assigned_role: UserRole;
  checklist: string[];
  status: 'scheduled' | 'due_soon' | 'overdue' | 'completed';
}

export interface RemoteCommand {
  id: string;
  tenant_id: string;
  installation_id: string;
  site_name?: string;
  case_id: string | null;
  parameter_name: string;
  current_value: string;
  proposed_value: string;
  unit: string;
  manufacturer_source: string;
  expected_effect: string;
  policy_validation_status: 'passed' | 'blocked';
  policy_notes: string;
  idempotency_key: string;
  status: 'proposed' | 'approved' | 'executed' | 'rolled_back' | 'rejected';
  proposed_by: string;
  approved_by: string | null;
  executed_at: string | null;
  rollback_value: string | null;
  created_at: string;
}

// --- v1.1 Specification Types (Identity, Onboarding, Subscriptions, PWA) ---

export type PlatformUserStatus =
  | 'REGISTERED'
  | 'CONTACT_VERIFICATION_PENDING'
  | 'ACTIVE'
  | 'REAUTHENTICATION_REQUIRED'
  | 'LOCKED'
  | 'DEACTIVATION_PENDING'
  | 'DEACTIVATED';

export type ContactVerificationStatus = 'UNVERIFIED' | 'VERIFIED' | 'BOUNCED' | 'REVOKED' | 'INVALID';

export type AccountPurpose = 'organisation' | 'customer' | 'dual';

export type IdentityProvider = 'email_password' | 'phone_otp' | 'google_oidc';

export type SubscriptionScopeType = 'ORGANISATION' | 'CUSTOMER';

export type SubscriptionStatus =
  | 'TRIALING'
  | 'TRIAL_EXPIRED'
  | 'ACTIVE'
  | 'PAST_DUE'
  | 'GRACE'
  | 'CANCEL_AT_PERIOD_END'
  | 'CANCELLED'
  | 'SUSPENDED'
  | 'EXPIRED';

export interface PlatformUser {
  id: string;
  display_name: string;
  status: PlatformUserStatus;
  account_purpose: AccountPurpose;
  country_code: string;
  locale: string;
  timezone: string;
  created_at: string;
  updated_at: string;
  deactivated_at: string | null;
}

export interface OrganisationMembership {
  id: string;
  organisation_id: string;
  organisation_name?: string;
  user_id: string;
  legacy_tenant_user_id: string | null;
  role_key: UserRole;
  status: 'INVITED' | 'PENDING_VERIFICATION' | 'ACTIVE' | 'SUSPENDED' | 'REVOKED';
  invited_by: string | null;
  joined_at: string | null;
}

export interface InstallationAccessGrant {
  id: string;
  installation_id: string;
  site_name?: string;
  organisation_id: string;
  user_id: string;
  user_name?: string;
  relationship_type: 'owner' | 'co_owner' | 'tenant_occupant' | 'facility_manager';
  permission_set: string[];
  status: 'PENDING_APPROVAL' | 'ACTIVE' | 'REVOKED';
  granted_by: string | null;
  starts_at: string;
  ends_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface PlanRecord {
  id: string;
  scope_type: SubscriptionScopeType;
  plan_key: string;
  name: string;
  target_audience: string;
  billing_period: 'MONTHLY' | 'ANNUAL';
  currency: string;
  price_minor: number;
  features: Array<{
    feature_key: string;
    label: string;
    limit_value: number | null;
    limit_unit: string;
  }>;
  active: boolean;
  version: number;
}

export interface SubscriptionRecord {
  id: string;
  scope_type: SubscriptionScopeType;
  scope_id: string;
  plan_id: string;
  plan_name?: string;
  status: SubscriptionStatus;
  trial_started_at: string | null;
  trial_ends_at: string | null;
  current_period_start: string;
  current_period_end: string;
  cancel_at_period_end: boolean;
  provider: string;
  created_at: string;
}

export interface EntitlementDecision {
  scope: { type: SubscriptionScopeType; id: string };
  feature: string;
  enabled: boolean;
  limit: { metric: string; value: number | null };
  usage: { current: number; period: string };
  source: 'plan' | 'trial' | 'override' | 'none';
  reason: string;
  effective_at: string;
}


