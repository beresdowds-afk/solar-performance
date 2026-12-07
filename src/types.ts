export type UserRole =
  | 'platform_admin'
  | 'knowledge_curator'
  | 'installer_principal'
  | 'support_agent'
  | 'technician'
  | 'customer'
  | 'contributor';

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
  customer_name: string;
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
  baseline_source: string;
  string_topology: StringConfig[];
  status: 'nominal' | 'degraded' | 'fault' | 'maintenance';
  current_revision: number;
}

export interface TelemetryPoint {
  id: number;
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
  quality_flag: 'valid' | 'stale' | 'gap' | 'outlier' | 'estimated';
}

export interface LoadItem {
  id: string;
  installation_id: string;
  appliance_name: string;
  rated_watts: number;
  surge_watts: number;
  duty_cycle_hours_per_day: number;
  priority_tier: 'critical' | 'essential' | 'discretionary';
  schedule_window: string;
  source_type: string;
  added_at: string;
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

export interface EquipmentModel {
  id: string;
  manufacturer: string;
  family: string;
  model_number: string;
  variant: string;
  category: 'inverter' | 'pv_module' | 'battery' | 'controller';
  specs: Record<string, string | number | boolean>;
}

export interface EquipmentDocument {
  id: string;
  equipment_model_id: string;
  manufacturer: string;
  model_number: string;
  title: string;
  document_type: string;
  version: string;
  effective_date: string;
  visibility: 'shared' | 'private';
  owner_tenant_id: string;
  uploaded_by_name: string;
  source_attribution: string;
  rights_confirmed: boolean;
  content_hash: string;
  status: 'pending_review' | 'approved' | 'rejected' | 'quarantined' | 'superseded';
  reviewer_id: string | null;
  review_reason: string | null;
  reviewed_at: string | null;
  extracted_specs: Record<string, unknown>;
  passages: Array<{ page: number; section: string; text: string; confidence: number }>;
  created_at: string;
}

export interface SupportCase {
  id: string;
  tenant_id: string;
  installation_id: string;
  installation_name: string;
  customer_id: string;
  customer_name: string;
  channel: 'web' | 'whatsapp' | 'email';
  title: string;
  symptom_description: string;
  category: string;
  state: string;
  safety_flagged: boolean;
  created_at: string;
  updated_at: string;
}

export interface DiagnosticRun {
  id: string;
  case_id: string;
  state: string;
  triage_category: string;
  triage_rationale: string;
  safety_triggered: boolean;
  safety_reason: string | null;
  intervention_level: 'L0' | 'L1' | 'L2' | 'L3';
  model_id: string;
  prompt_version: string;
  engine_version: string;
  sources_consulted: Array<{ source: string; type: string; freshness: string }>;
  hypotheses: Array<{
    title: string;
    claim_type: string;
    likelihood: string;
    supporting_evidence: string[];
    contradicting_evidence: string[];
    confidence_band: string;
  }>;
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

export interface WorkOrder {
  id: string;
  case_id: string;
  installation_id: string;
  site_name: string;
  assigned_technician_id: string | null;
  assigned_technician_name: string | null;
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

export interface IntegrationTransportConfig {
  integration_id: string;
  cloud_base_url: string | null;
  vendor_site_id: string | null;
  vendor_device_sn: string | null;
  modbus_unit_id: number;
  mqtt_command_topic: string | null;
  has_custom_credentials: boolean;
  poll_enabled: boolean;
  last_polled_at: string | null;
  next_poll_at: string | null;
  last_poll_status: string | null;
  last_poll_error: string | null;
  consecutive_failures: number;
  updated_at: string | null;
}

export interface TelemetryRuntimeStatus {
  mqtt_broker: {
    configured: boolean;
    connection_state: string;
    broker_url: string | null;
    client_id: string;
    desired_topic_count: number;
    subscribed_topic_count: number;
    subscribed_topics: string[];
    messages_received: number;
    messages_ingested: number;
    messages_rejected: number;
    commands_published: number;
    last_connected_at: string | null;
    last_message_at: string | null;
    last_error: string | null;
  };
  cloud_poller: {
    worker_running: boolean;
    tick_interval_ms: number;
    deye_cloud_env_configured: boolean;
    victron_vrm_env_configured: boolean;
    cloud_integrations_count: number;
    last_tick_at: string | null;
    total_polls_succeeded: number;
    total_polls_failed: number;
  };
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

export type TelemetryAdapterType =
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
  installation_id: string;
  site_name: string;
  adapter_type: TelemetryAdapterType;
  device_serial: string;
  mqtt_topic_acl: string;
  credential_fingerprint: string;
  polling_interval_sec: number;
  freshness_sla_sec: number;
  last_seen_at: string | null;
  status: 'connected' | 'stale' | 'error' | 'paused';
  quality_summary: string;
  transport_config?: IntegrationTransportConfig;
}

export interface AdapterHealthSnapshot {
  manufacturer_id: ManufacturerId;
  name?: string;
  integration_status?: string;
  control_tier?: string;
  circuit_state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  consecutive_failures: number;
  circuit_open_until: string | null;
  polls_succeeded: number;
  polls_failed: number;
  rate_limit_hits: number;
  rate_limited_until: string | null;
  commands_dispatched: number;
  commands_verified: number;
  last_success_at: string | null;
  last_error: string | null;
}

export interface ManufacturerSummary {
  id: ManufacturerId;
  name: string;
  primary_adapter_type: TelemetryAdapterType;
  supported_families: string[];
  supported_models: Array<{
    model_number: string;
    product_family: string;
    rated_capacity_kw: number;
    phase_config: '1P' | '3P' | 'split_phase';
    battery_voltage_v: number | null;
    max_pv_input_v: number;
    default_firmware?: string;
  }>;
  comm_modules: Array<{
    hardware_model: string;
    hardware_type: string;
    communication_type: string;
    requires_vendor_pairing_app: boolean;
    pairing_instructions: string;
  }>;
  firmware_notes: string;
  supported_protocols: string[];
  cloud_endpoints: {
    default_base_url: string | null;
    allowed_host_suffixes: string[];
    official_cloud_api_available: boolean;
    docs_reference: string;
  };
  auth_methods: string[];
  telemetry_capabilities: string[];
  control_capabilities: string[];
  control_tier:
    | 'monitoring_only'
    | 'read_only_local'
    | 'cloud_control'
    | 'authorized_local_control'
    | 'verified_remote_control';
  integration_status:
    | 'fully_implemented'
    | 'partially_implemented'
    | 'monitoring_only'
    | 'requires_credentials'
    | 'requires_hardware'
    | 'blocked_no_official_api';
  api_docs_availability: string;
  onboarding_notes: string;
  registered_inverters_count: number;
  adapter_health: AdapterHealthSnapshot | null;
}

export interface InverterAsset {
  id: string;
  tenant_id: string;
  installation_id: string;
  site_name?: string;
  manufacturer_id: ManufacturerId;
  manufacturer_name?: string;
  control_tier?: string;
  integration_status?: string;
  model_number: string;
  product_family: string;
  rated_capacity_kw: number;
  phase_config: string;
  battery_voltage_v: number | null;
  max_pv_input_v: number | null;
  firmware_version: string | null;
  hardware_revision: string | null;
  serial_number: string;
  device_identifier: string | null;
  identification_method: string;
  status: string;
  created_at: string;
}

export interface CommHardwareDevice {
  id: string;
  tenant_id: string;
  installation_id: string;
  site_name?: string;
  inverter_asset_id: string | null;
  inverter_model_number?: string | null;
  inverter_serial_number?: string | null;
  integration_id: string | null;
  manufacturer_id: ManufacturerId;
  hardware_manufacturer: string;
  hardware_model: string;
  hardware_type: string;
  serial_number: string;
  firmware_version: string | null;
  communication_type: string;
  wifi_ssid: string | null;
  wifi_verified: number;
  connection_status: string;
  last_communication_at: string | null;
  onboarding_stage: string;
  registered_by_role: string;
  created_at: string;
}

export interface VendorCloudAccount {
  id: string;
  tenant_id: string;
  manufacturer_id: ManufacturerId;
  account_label: string;
  auth_method: string;
  cloud_base_url: string;
  has_credentials: boolean;
  has_access_token: boolean;
  has_refresh_token: boolean;
  token_expires_at: string | null;
  token_expired: boolean;
  status: 'active' | 'expired' | 'auth_failed' | 'revoked' | 'reauth_required';
  last_auth_check_at: string | null;
  last_error: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface NormalizedFaultEvent {
  id: string;
  tenant_id: string;
  installation_id: string;
  site_name?: string;
  inverter_asset_id: string | null;
  integration_id: string | null;
  manufacturer_id: ManufacturerId;
  manufacturer_name?: string;
  manufacturer_fault_code: string;
  original_description: string;
  normalized_category: string;
  interpreted: boolean;
  severity: 'critical' | 'warning' | 'info';
  recommended_action: string;
  first_occurrence: string;
  last_occurrence: string;
  occurrence_count: number;
  current_status: string;
  resolution_status: string;
  resolved_by: string | null;
  resolved_at: string | null;
}

export interface CommandVerificationRecord {
  id: string;
  command_id: string;
  dispatch_id: string | null;
  manufacturer_id: string | null;
  lifecycle_stage: string;
  verification_status: 'PENDING' | 'VERIFIED_SUCCESS' | 'VERIFIED_MISMATCH' | 'FAILED' | 'INDETERMINATE';
  parameter_name: string;
  original_value: string | null;
  requested_value: string;
  observed_value: string | null;
  verification_source: string | null;
  verification_notes: string | null;
  checked_by: string;
  checked_at: string;
}

export interface InstallationControlCapability {
  manufacturerId: ManufacturerId | null;
  controlTier: string;
  supportsControl: boolean;
  supportedParameters: string[];
  reason?: string;
}

export interface TelemetryAlert {
  id: string;
  installation_id: string;
  site_name: string;
  alert_type: string;
  severity: 'critical' | 'warning' | 'info';
  metric_name: string;
  observed_value: string;
  threshold_value: string;
  message: string;
  status: 'active' | 'acknowledged' | 'resolved';
  created_at: string;
}

export interface WarrantyRecord {
  id: string;
  installation_id: string;
  site_name: string;
  equipment_model_id: string;
  model_label: string;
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
}

export interface MaintenanceSchedule {
  id: string;
  installation_id: string;
  site_name: string;
  task_title: string;
  interval_days: number;
  last_completed_at: string | null;
  next_due_at: string;
  assigned_role: UserRole;
  checklist: string[];
  status: 'scheduled' | 'due_soon' | 'overdue' | 'completed';
}

export interface RemoteCommandDispatch {
  id: string;
  command_id: string;
  action: 'execute' | 'rollback';
  transport: 'mqtt_modbus' | 'deye_cloud' | 'victron_vrm' | 'unconfigured_transport';
  target_endpoint: string;
  modbus_unit_id: number | null;
  modbus_function_code: number | null;
  modbus_register: number | null;
  applied_value: string;
  delivery_status: 'ACKNOWLEDGED' | 'SENT' | 'FAILED' | 'UNCONFIGURED';
  http_status: number | null;
  latency_ms: number;
  error_message: string | null;
  dispatched_by: string;
  dispatched_at: string;
}

export interface RemoteCommand {
  id: string;
  installation_id: string;
  site_name: string;
  parameter_name: string;
  current_value: string;
  proposed_value: string;
  unit: string;
  manufacturer_source: string;
  expected_effect: string;
  policy_validation_status: 'passed' | 'blocked';
  policy_notes: string;
  idempotency_key: string;
  status: 'proposed' | 'approved' | 'executed' | 'dispatch_failed' | 'rolled_back' | 'rejected';
  proposed_by: string;
  approved_by: string | null;
  executed_at: string | null;
  rollback_value: string | null;
  created_at: string;
  dispatches?: RemoteCommandDispatch[];
  verifications?: CommandVerificationRecord[];
}

export interface FleetAnalyticsReport {
  kpis: {
    total_installations: number;
    total_cases: number;
    remote_resolved_cases: number;
    escalated_cases: number;
    pending_shadow_approvals: number;
    active_telemetry_alerts: number;
    approved_model_coverage_pct: number;
    ai_technician_agreement_pct: number | null;
    evaluated_field_closures: number;
    expiring_or_uncertain_warranties: number;
    unsafe_guidance_incidents: number;
  };
  assetHealth: Array<{
    installation_id: string;
    site_name: string;
    city: string;
    installed_capacity_kwp: number;
    performance_ratio_pct: number;
    mppt_imbalance_pct: number;
    thermal_stress_hours: number;
    load_to_harvest_ratio: number;
    telemetry_freshness_pct: number;
    predictive_risk: 'nominal' | 'monitor' | 'action_recommended';
    predictive_signals: string[];
  }>;
  evaluationCohort: Array<{
    cohort_ref: string;
    region: string;
    ai_primary_hypothesis: string;
    ai_confidence: string;
    technician_confirmed_root_cause: string;
    corrective_action: string | null;
    agreement: boolean;
  }>;
}

export interface PlatformUserProfile {
  user: {
    id: string;
    display_name: string;
    status: string;
    account_purpose: 'organisation' | 'customer' | 'dual';
    country_code: string;
    locale: string;
    timezone: string;
  };
  contacts: Array<{
    id: string;
    contact_type: 'email' | 'phone';
    contact_value_normalized: string;
    is_primary: number;
    verification_status: string;
    verified_at: string | null;
  }>;
  identities: Array<{
    id: string;
    provider: 'email_password' | 'phone_otp' | 'google_oidc';
    email_normalized: string | null;
    phone_e164: string | null;
    credential_status: string;
    verified_at: string | null;
  }>;
  memberships: Array<{
    id: string;
    organisation_id: string;
    organisation_name: string;
    role_key: UserRole;
    status: string;
    onboarding_stage?: string;
    completed_stages_json?: string;
  }>;
  installation_grants: Array<{
    id: string;
    installation_id: string;
    site_name: string;
    city: string;
    organisation_name: string;
    relationship_type: string;
    permission_set: string[];
    status: string;
  }>;
  consents: Array<{
    consent_type: string;
    policy_version: string;
    accepted_at: string;
  }>;
}

export interface PlanCatalogItem {
  id: string;
  scope_type: 'ORGANISATION' | 'CUSTOMER';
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
}

export interface SubscriptionDetail {
  id: string;
  scope_type: 'ORGANISATION' | 'CUSTOMER';
  scope_id: string;
  plan_id: string;
  plan_name: string;
  plan_key: string;
  price_minor: number;
  currency: string;
  billing_period: string;
  status: string;
  trial_started_at: string | null;
  trial_ends_at: string | null;
  current_period_start: string;
  current_period_end: string;
  cancel_at_period_end: boolean;
  provider: string;
  features: Array<{
    feature_key: string;
    label: string;
    limit_value: number | null;
    limit_unit: string;
  }>;
}

export interface EntitlementDecision {
  scope: { type: 'ORGANISATION' | 'CUSTOMER'; id: string };
  feature: string;
  enabled: boolean;
  limit: { metric: string; value: number | null };
  usage: { current: number; period: string };
  source: string;
  reason: string;
  effective_at: string;
}

export interface PwaOriginConfig {
  mode: 'central' | 'tenant_branded';
  organisation_id: string | null;
  hostname: string;
  verified_domain: boolean;
  brand_name: string;
  short_name: string;
  theme_color: string;
  background_color: string;
  logo_url: string;
  description: string;
}

export interface UserDeviceRecord {
  id: string;
  device_label: string;
  platform: string;
  browser: string;
  origin: string;
  last_seen_at: string;
  trusted_at: string;
  revoked_at: string | null;
}

export interface PushSubscriptionRecord {
  id: string;
  origin: string;
  device_id: string;
  status: string;
  created_at: string;
  revoked_at: string | null;
}


