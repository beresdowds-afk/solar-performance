import crypto from 'node:crypto';
import { shouldSeedDemoData } from './config.ts';
import { db, recordAuditEvent } from './db.ts';
import { calculatePvExpectedOutput } from './engineering.ts';
import { seedGovernancePoliciesIfEmpty } from './governance.ts';
import { seedManufacturerRegistry } from './manufacturers/registry.ts';
import type { StringConfig } from './types.ts';

export const DEMO_TENANT_IDS = ['tenant-helios-ng', 'tenant-savanna-solar'] as const;
export const DEMO_USER_IDS = [
  'usr-helios-principal',
  'usr-helios-agent',
  'usr-helios-tech',
  'usr-helios-curator',
  'usr-helios-admin',
  'usr-helios-cust',
  'usr-savanna-principal',
  'usr-savanna-tech',
] as const;

function hashContent(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function seedIfEmpty(): void {
  const countRow = db.prepare('SELECT COUNT(*) as cnt FROM tenants').get() as { cnt: number };
  if (countRow.cnt > 0) return;

  const now = new Date();
  const iso = (d: Date) => d.toISOString();

  // 1. Tenants
  db.prepare(
    `INSERT INTO tenants (id, name, slug, primary_region, supported_languages, shadow_mode, autonomy_max_level, support_email, support_phone, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    'tenant-helios-ng',
    'HeliosGrid Energy Ltd',
    'heliosgrid-ng',
    'Lagos & Abuja, Nigeria',
    JSON.stringify(['English', 'Pidgin', 'Yoruba', 'Hausa']),
    1,
    'L1',
    'support@heliosgrid.ng',
    '+234 800 435 4671',
    iso(now)
  );

  db.prepare(
    `INSERT INTO tenants (id, name, slug, primary_region, supported_languages, shadow_mode, autonomy_max_level, support_email, support_phone, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    'tenant-savanna-solar',
    'Savanna Renewables Co',
    'savanna-kano',
    'Kano & Kaduna, Nigeria',
    JSON.stringify(['English', 'Hausa']),
    0,
    'L1',
    'care@savannarenewables.ng',
    '+234 800 728 2662',
    iso(now)
  );

  // 2. Tenant Users (RBAC)
  const users = [
    ['usr-helios-principal', 'tenant-helios-ng', 'Tunde Adebayo', 'tunde@heliosgrid.ng', 'installer_principal', 'Lagos'],
    ['usr-helios-agent', 'tenant-helios-ng', 'Amaka Okafor', 'amaka@heliosgrid.ng', 'support_agent', 'Lagos'],
    ['usr-helios-tech', 'tenant-helios-ng', 'Ibrahim Musa', 'ibrahim@heliosgrid.ng', 'technician', 'Abuja'],
    ['usr-helios-curator', 'tenant-helios-ng', 'Dr. Chidi Eze', 'curator@solarintelligence.io', 'knowledge_curator', 'Platform'],
    ['usr-helios-admin', 'tenant-helios-ng', 'Kemi Balogun', 'ops@solarintelligence.io', 'platform_admin', 'Platform'],
    ['usr-helios-cust', 'tenant-helios-ng', 'Folake Adeyemi', 'folake.adeyemi@example.ng', 'customer', 'Lagos'],
    ['usr-savanna-principal', 'tenant-savanna-solar', 'Sadiq Bello', 'sadiq@savannarenewables.ng', 'installer_principal', 'Kano'],
    ['usr-savanna-tech', 'tenant-savanna-solar', 'Yusuf Danjuma', 'yusuf@savannarenewables.ng', 'technician', 'Kano'],
  ];

  const insertUser = db.prepare(
    `INSERT INTO tenant_users (id, tenant_id, name, email, role, region, active) VALUES (?, ?, ?, ?, ?, ?, 1)`
  );
  for (const u of users) {
    insertUser.run(...u);
  }

  // 3. Customers
  const insertCustomer = db.prepare(
    `INSERT INTO customers (id, tenant_id, name, contact_channel, phone_or_handle, telemetry_consent, consent_recorded_at)
     VALUES (?, ?, ?, ?, ?, 1, ?)`
  );
  insertCustomer.run('cust-adeyemi', 'tenant-helios-ng', 'Folake Adeyemi', 'whatsapp', '+234 803 551 0192', iso(now));
  insertCustomer.run('cust-wuse-clinic', 'tenant-helios-ng', 'Wuse II Specialist Clinic', 'web', 'facility@wuseclinic.ng', iso(now));
  insertCustomer.run('cust-vi-coldhub', 'tenant-helios-ng', 'Atlantic ColdHub VI', 'web', 'ops@atlanticcoldhub.ng', iso(now));
  insertCustomer.run('cust-kano-agro', 'tenant-savanna-solar', 'Dawanau Agro Mill', 'whatsapp', '+234 809 224 8810', iso(now));

  // 4. Shared Canonical Equipment Catalogue
  const insertModel = db.prepare(
    `INSERT INTO equipment_models (id, manufacturer, family, model_number, variant, category, specs, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  insertModel.run(
    'mod-deye-5k',
    'Deye',
    'SUN Hybrid LV',
    'SUN-5K-SG04LP1-EU',
    'Rev 2.1 (48V)',
    'inverter',
    JSON.stringify({
      continuous_kw: 5.0,
      surge_kw: 10.0,
      efficiency: 0.94,
      max_pv_input_v: 500,
      mppt_min_v: 150,
      mppt_max_v: 425,
      mppt_max_a: 26,
      mppt_count: 2,
      nominal_battery_v: 48,
      bms_protocols: 'CAN,RS485',
      thermal_derate_start_c: 45,
    }),
    iso(now)
  );
  insertModel.run(
    'mod-deye-10k',
    'Deye',
    'SUN Hybrid LV 3P',
    'SUN-10K-SG04LP3-EU',
    'Rev 1.4 (48V)',
    'inverter',
    JSON.stringify({
      continuous_kw: 10.0,
      surge_kw: 20.0,
      efficiency: 0.95,
      max_pv_input_v: 800,
      mppt_min_v: 200,
      mppt_max_v: 650,
      mppt_max_a: 26,
      mppt_count: 2,
      nominal_battery_v: 48,
      bms_protocols: 'CAN,RS485',
      thermal_derate_start_c: 45,
    }),
    iso(now)
  );
  insertModel.run(
    'mod-victron-8k',
    'Victron Energy',
    'MultiPlus-II',
    'MultiPlus-II 48/8000/110-100',
    'VE.Bus Firmware v508',
    'inverter',
    JSON.stringify({
      continuous_kw: 6.4,
      surge_kw: 15.0,
      efficiency: 0.95,
      max_pv_input_v: 450,
      mppt_min_v: 120,
      mppt_max_v: 400,
      mppt_max_a: 35,
      mppt_count: 2,
      nominal_battery_v: 48,
      bms_protocols: 'VE.Can,CAN',
      thermal_derate_start_c: 35,
    }),
    iso(now)
  );
  insertModel.run(
    'mod-jasolar-545',
    'JA Solar',
    'DeepBlue 3.0',
    'JAM72S30-545/MR',
    '1500V Mono PERC',
    'pv_module',
    JSON.stringify({
      pmax_w: 545,
      voc_v: 49.75,
      vmp_v: 41.8,
      isc_a: 13.93,
      imp_a: 13.04,
      temp_coeff_pmax_pct_c: -0.35,
      temp_coeff_voc_pct_c: -0.275,
      noct_c: 45,
    }),
    iso(now)
  );
  insertModel.run(
    'mod-pylon-us5000',
    'Pylontech',
    'US Series LFP',
    'US5000',
    '48V 100Ah Rev B',
    'battery',
    JSON.stringify({
      nominal_kwh: 4.8,
      nominal_v: 48,
      chemistry: 'LiFePO4',
      permitted_dod: 0.9,
      max_charge_a: 80,
      bms_protocol: 'CAN',
      operating_temp_c: '0 to 50',
    }),
    iso(now)
  );
  insertModel.run(
    'mod-felicity-15k',
    'Felicity Solar',
    'LPBF Smart LFP',
    'LPBF48300',
    '51.2V 300Ah',
    'battery',
    JSON.stringify({
      nominal_kwh: 15.36,
      nominal_v: 48,
      chemistry: 'LiFePO4',
      permitted_dod: 0.8,
      max_charge_a: 150,
      bms_protocol: 'CAN',
      operating_temp_c: '0 to 45',
    }),
    iso(now)
  );

  // 5. Equipment Knowledge Documents (Approved Shared, Pending Curator Review, and Tenant-Private SOP)
  const insertDoc = db.prepare(
    `INSERT INTO equipment_documents (
      id, equipment_model_id, title, document_type, version, effective_date, visibility,
      owner_tenant_id, uploaded_by_user_id, source_attribution, rights_confirmed, content_hash,
      status, reviewer_id, review_reason, reviewed_at, extracted_specs, passages, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  const doc1Text =
    'Deye SUN-5K-SG04LP1-EU User Manual v2.1: Maximum PV open-circuit voltage is 500V DC; MPPT operating range 150-425V. Fault F56 indicates DC Bus/Battery Low Voltage cutoff. Fault F26 indicates DC Bus soft-start failure. Fault F18 indicates AC output overcurrent/overload.';
  insertDoc.run(
    'doc-deye-5k-manual',
    'mod-deye-5k',
    'Deye SUN-5K-SG04LP1-EU Installation & Fault Reference Manual',
    'manual',
    'v2.1',
    '2025-09-01',
    'shared',
    'tenant-helios-ng',
    'usr-helios-principal',
    'Ningbo Deye Inverter Technology Co., Ltd. Public Technical Documentation',
    1,
    hashContent(doc1Text),
    'approved',
    'usr-helios-curator',
    'Verified manufacturer provenance, model identity SUN-5K-SG04LP1-EU, and electrical limit tables.',
    iso(now),
    JSON.stringify({ max_pv_input_v: 500, mppt_range_v: '150-425', overload_fault: 'F18', low_bat_fault: 'F56' }),
    JSON.stringify([
      {
        page: 14,
        section: '3.2 PV String Sizing Limits',
        text: 'Never exceed 500V Voc at lowest site ambient temperature. Recommended MPPT operating window is 150V to 425V.',
        confidence: 0.98,
      },
      {
        page: 41,
        section: '7.1 Fault Code F56 & F18',
        text: 'F56 (DC Low Voltage): Battery SOC or terminal voltage dropped below configured shutdown cutoff. F18 (AC Overcurrent): Instantaneous load or motor startup surge exceeded inverter limit.',
        confidence: 0.97,
      },
    ]),
    iso(now)
  );

  const doc2Text =
    'Deye SUN-10K-SG04LP3-EU Fault & Dual-MPPT Diagnostics Guide v1.4: MPPT1 and MPPT2 operate independently up to 26A each (200-650V). Sudden single-MPPT current drop while voltage remains normal indicates partial shading, blown string fuse, or DC isolator/MC4 open circuit.';
  insertDoc.run(
    'doc-deye-10k-guide',
    'mod-deye-10k',
    'Deye SUN-10K-SG04LP3-EU Dual-MPPT & Fault Diagnostics Bulletin',
    'fault_codes',
    'v1.4',
    '2026-01-15',
    'shared',
    'tenant-helios-ng',
    'usr-helios-principal',
    'Deye Technical Support Bulletin TB-2026-04',
    1,
    hashContent(doc2Text),
    'approved',
    'usr-helios-curator',
    'Matches canonical SUN-10K-SG04LP3-EU Rev 1.4 specifications.',
    iso(now),
    JSON.stringify({ mppt_count: 2, mppt_max_a: 26, max_pv_input_v: 800 }),
    JSON.stringify([
      {
        page: 6,
        section: '2.4 Asymmetric MPPT Harvest',
        text: 'If MPPT1 outputs nominal current while MPPT2 reports <0.5A with open-circuit or collapsed voltage during >500 W/m2 irradiance, inspect DC string continuity and combiner protection via qualified technician.',
        confidence: 0.96,
      },
    ]),
    iso(now)
  );

  const doc3Text =
    'Victron MultiPlus-II 48/8000 Thermal Derating Notice: Continuous output is 6400W at 25C ambient, derating linearly above 35C ambient down to 5200W at 45C. Overload LED blinks before tripping when compressor starting surge exceeds 15kW peak.';
  insertDoc.run(
    'doc-victron-8k-thermal',
    'mod-victron-8k',
    'Victron MultiPlus-II 48/8000 Thermal Derating & Surge Specification',
    'datasheet',
    'v3.0',
    '2025-11-10',
    'shared',
    'tenant-helios-ng',
    'usr-helios-principal',
    'Victron Energy B.V. Official Datasheet DS-MP2-48-8000',
    1,
    hashContent(doc3Text),
    'approved',
    'usr-helios-curator',
    'Official Victron datasheet verified against VE.Bus v508 limits.',
    iso(now),
    JSON.stringify({ continuous_25c_w: 6400, continuous_45c_w: 5200, surge_w: 15000 }),
    JSON.stringify([
      {
        page: 2,
        section: 'Electrical & Thermal Specifications',
        text: 'Continuous output power at 25C: 6400W; at 40C: 5500W; at 65C: 3000W. Peak power: 15000W.',
        confidence: 0.99,
      },
    ]),
    iso(now)
  );

  const doc4Text =
    'Pylontech US5000 BMS & Firmware Bulletin (PENDING CURATOR REVIEW): Recommended charge voltage 52.5-53.2V; max charge current 80A per module. Avoid setting bulk/absorption above 53.5V to prevent BMS High-Voltage Protection cutoff.';
  insertDoc.run(
    'doc-pylon-pending',
    'mod-pylon-us5000',
    'Pylontech US5000 Charge Voltage & BMS Alarm Addendum',
    'compatibility_bulletin',
    'v2.3-draft',
    '2026-10-12',
    'shared',
    'tenant-savanna-solar',
    'usr-savanna-principal',
    'Contributed by Savanna Renewables Co (Distributor Tech Note)',
    1,
    hashContent(doc4Text),
    'pending_review',
    null,
    null,
    null,
    JSON.stringify({ recommended_charge_v: 53.2, max_charge_a_per_module: 80, permitted_dod: 0.9 }),
    JSON.stringify([
      {
        page: 3,
        section: 'Charge Profile Limits',
        text: 'Set Deye/Victron bulk charge voltage to 52.5V–53.2V. Voltages >= 54.0V trigger cell OVP protection in BMS.',
        confidence: 0.91,
      },
    ]),
    iso(now)
  );

  const doc5Text =
    'HeliosGrid Internal Commissioning & Harmattan Dust Protocol (TENANT PRIVATE): During Nov-Feb Harmattan season in Abuja/Northern corridors, verify MPPT1 vs MPPT2 symmetry before dispatching cleaning crew. Never instruct residential customers onto pitched roofs.';
  insertDoc.run(
    'doc-helios-private-sop',
    'mod-deye-10k',
    'HeliosGrid Field SOP: Harmattan Dust & Safe Customer Triage',
    'sop',
    'v1.2',
    '2026-02-01',
    'private',
    'tenant-helios-ng',
    'usr-helios-principal',
    'HeliosGrid Energy Ltd Internal Engineering Policy',
    1,
    hashContent(doc5Text),
    'approved',
    'usr-helios-principal',
    'Tenant-private SOP approved by Installer Principal.',
    iso(now),
    JSON.stringify({ roof_access_customer_prohibited: true, harmattan_window: 'Nov-Feb' }),
    JSON.stringify([
      {
        page: 1,
        section: 'Safety & Customer Escalation',
        text: 'Customers must NEVER be asked to climb onto roofs to inspect or wash PV modules, nor open DC combiner boxes. Verify MPPT channel symmetry remotely first.',
        confidence: 1.0,
      },
    ]),
    iso(now)
  );

  // 6. Installations (Digital Twins)
  const insertInst = db.prepare(
    `INSERT INTO installations (
      id, tenant_id, customer_id, site_name, city, country, latitude, longitude, timezone,
      installed_capacity_kwp, inverter_model_id, inverter_capacity_kw, inverter_surge_kw, inverter_efficiency,
      battery_model_id, battery_nominal_kwh, battery_chemistry, battery_permitted_dod, battery_soh,
      module_model_id, system_derate_factor, commissioning_date, commissioning_baseline_kw, baseline_source,
      string_topology, status, current_revision
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  const lekkiStrings: StringConfig[] = [
    {
      mppt_channel: 'MPPT1',
      modules_in_series: 5,
      parallel_strings: 1,
      module_model_id: 'mod-jasolar-545',
      tilt_deg: 10,
      azimuth_deg: 180,
      shading_note: 'Unshaded south-facing roof',
    },
    {
      mppt_channel: 'MPPT2',
      modules_in_series: 5,
      parallel_strings: 1,
      module_model_id: 'mod-jasolar-545',
      tilt_deg: 10,
      azimuth_deg: 180,
      shading_note: 'Unshaded south-facing roof',
    },
  ];
  insertInst.run(
    'inst-lekki-res',
    'tenant-helios-ng',
    'cust-adeyemi',
    'Lekki Phase 1 Residence',
    'Lagos',
    'Nigeria',
    6.4474,
    3.4723,
    'Africa/Lagos',
    5.45,
    'mod-deye-5k',
    5.0,
    10.0,
    0.94,
    'mod-pylon-us5000',
    9.6,
    'LiFePO4',
    0.9,
    0.96,
    'mod-jasolar-545',
    0.86,
    '2025-05-14',
    4.35,
    'commissioning_measurement',
    JSON.stringify(lekkiStrings),
    'degraded',
    2
  );

  const wuseStrings: StringConfig[] = [
    {
      mppt_channel: 'MPPT1',
      modules_in_series: 11,
      parallel_strings: 1,
      module_model_id: 'mod-jasolar-545',
      tilt_deg: 12,
      azimuth_deg: 175,
      shading_note: 'East parapet minimal early-AM shade',
    },
    {
      mppt_channel: 'MPPT2',
      modules_in_series: 11,
      parallel_strings: 1,
      module_model_id: 'mod-jasolar-545',
      tilt_deg: 12,
      azimuth_deg: 175,
      shading_note: 'Unshaded west array wing',
    },
  ];
  insertInst.run(
    'inst-wuse-clinic',
    'tenant-helios-ng',
    'cust-wuse-clinic',
    'Wuse II Specialist Clinic',
    'Abuja',
    'Nigeria',
    9.0765,
    7.476,
    'Africa/Lagos',
    11.99,
    'mod-deye-10k',
    10.0,
    20.0,
    0.95,
    'mod-felicity-15k',
    30.72,
    'LiFePO4',
    0.8,
    0.97,
    'mod-jasolar-545',
    0.85,
    '2025-08-22',
    9.45,
    'commissioning_measurement',
    JSON.stringify(wuseStrings),
    'fault',
    1
  );

  const viStrings: StringConfig[] = [
    {
      mppt_channel: 'MPPT1',
      modules_in_series: 8,
      parallel_strings: 2,
      module_model_id: 'mod-jasolar-545',
      tilt_deg: 8,
      azimuth_deg: 180,
      shading_note: 'Flat commercial deck',
    },
  ];
  insertInst.run(
    'inst-vi-coldhub',
    'tenant-helios-ng',
    'cust-vi-coldhub',
    'Atlantic ColdHub VI',
    'Lagos',
    'Nigeria',
    6.4281,
    3.4219,
    'Africa/Lagos',
    8.72,
    'mod-victron-8k',
    6.4,
    15.0,
    0.95,
    'mod-felicity-15k',
    15.36,
    'LiFePO4',
    0.8,
    0.95,
    'mod-jasolar-545',
    0.84,
    '2025-03-04',
    6.8,
    'commissioning_measurement',
    JSON.stringify(viStrings),
    'degraded',
    1
  );

  const kanoStrings: StringConfig[] = [
    {
      mppt_channel: 'MPPT1',
      modules_in_series: 10,
      parallel_strings: 1,
      module_model_id: 'mod-jasolar-545',
      tilt_deg: 14,
      azimuth_deg: 180,
      shading_note: 'Dry dusty corridor',
    },
    {
      mppt_channel: 'MPPT2',
      modules_in_series: 10,
      parallel_strings: 1,
      module_model_id: 'mod-jasolar-545',
      tilt_deg: 14,
      azimuth_deg: 180,
      shading_note: 'Dry dusty corridor',
    },
  ];
  insertInst.run(
    'inst-kano-agro',
    'tenant-savanna-solar',
    'cust-kano-agro',
    'Dawanau Agro Mill',
    'Kano',
    'Nigeria',
    12.0022,
    8.592,
    'Africa/Lagos',
    10.9,
    'mod-deye-10k',
    10.0,
    20.0,
    0.95,
    'mod-felicity-15k',
    15.36,
    'LiFePO4',
    0.8,
    0.98,
    'mod-jasolar-545',
    0.85,
    '2026-01-10',
    8.75,
    'commissioning_measurement',
    JSON.stringify(kanoStrings),
    'nominal',
    1
  );

  // Revisions (DT-008)
  const insertRev = db.prepare(
    `INSERT INTO installation_revisions (id, tenant_id, installation_id, revision_number, change_summary, snapshot_json, recorded_by_user_id, source_type, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  insertRev.run(
    'rev-lekki-1',
    'tenant-helios-ng',
    'inst-lekki-res',
    1,
    'Initial commissioning baseline: 5.45 kWp + 2x Pylontech US5000 (9.6 kWh), night load 0.85 kW.',
    JSON.stringify({ installed_capacity_kwp: 5.45, battery_nominal_kwh: 9.6, baseline_night_load_kw: 0.85 }),
    'usr-helios-tech',
    'commissioning_measurement',
    '2025-05-14T11:00:00.000Z'
  );
  insertRev.run(
    'rev-lekki-2',
    'tenant-helios-ng',
    'inst-lekki-res',
    2,
    'Customer reported adding 1.5 HP Inverter AC and borehole booster pump; evening load rose to 2.1 kW.',
    JSON.stringify({ installed_capacity_kwp: 5.45, battery_nominal_kwh: 9.6, observed_night_load_kw: 2.1 }),
    'usr-helios-agent',
    'customer_statement',
    '2026-11-10T09:15:00.000Z'
  );

  // 7. Load Inventory (DT-006)
  const insertLoad = db.prepare(
    `INSERT INTO load_items (id, tenant_id, installation_id, appliance_name, rated_watts, surge_watts, duty_cycle_hours_per_day, priority_tier, schedule_window, source_type, added_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  // Lekki loads
  insertLoad.run('ld-l1', 'tenant-helios-ng', 'inst-lekki-res', 'LED Lighting & Wi-Fi Router', 220, 240, 14, 'critical', '18:00-08:00', 'commissioning_measurement', '2025-05-14');
  insertLoad.run('ld-l2', 'tenant-helios-ng', 'inst-lekki-res', 'Inverter Chest Freezer (300L)', 180, 520, 12, 'essential', '24h cycling', 'nameplate', '2025-05-14');
  insertLoad.run('ld-l3', 'tenant-helios-ng', 'inst-lekki-res', '1.5 HP Split AC (Master Bedroom)', 1350, 2200, 8, 'discretionary', '20:00-04:00', 'customer_statement', '2026-11-10');
  insertLoad.run('ld-l4', 'tenant-helios-ng', 'inst-lekki-res', 'Borehole Booster Pump (1 HP)', 780, 2600, 1.5, 'essential', '07:00 & 19:00', 'nameplate', '2026-11-10');
  // Wuse Clinic loads
  insertLoad.run('ld-w1', 'tenant-helios-ng', 'inst-wuse-clinic', 'Vaccine Cold-Chain Fridge', 420, 1100, 24, 'critical', '24h continuous', 'device_telemetry', '2025-08-22');
  insertLoad.run('ld-w2', 'tenant-helios-ng', 'inst-wuse-clinic', 'Lab Centrifuge & Diagnostics Bench', 1450, 2800, 7, 'critical', '08:00-17:00', 'commissioning_measurement', '2025-08-22');
  insertLoad.run('ld-w3', 'tenant-helios-ng', 'inst-wuse-clinic', 'Consultation Room ACs (2x 1.5 HP)', 2600, 4400, 8, 'discretionary', '09:00-17:00', 'nameplate', '2025-08-22');
  // VI ColdHub loads
  insertLoad.run('ld-v1', 'tenant-helios-ng', 'inst-vi-coldhub', 'Blast Chiller Compressor Unit', 3900, 11200, 16, 'critical', '06:00-22:00', 'device_telemetry', '2025-03-04');
  insertLoad.run('ld-v2', 'tenant-helios-ng', 'inst-vi-coldhub', 'Condenser Fans & Defrost Controls', 1100, 1600, 18, 'essential', '06:00-24:00', 'nameplate', '2025-03-04');
  // Kano Agro
  insertLoad.run('ld-k1', 'tenant-savanna-solar', 'inst-kano-agro', 'Grain Cleaning & Grading Line', 3200, 7400, 7, 'essential', '08:00-16:00', 'commissioning_measurement', '2026-01-10');

  // 8. 48-hour Telemetry Curves (Coherent physics linking Capacity -> Irradiance -> Expected -> Actual -> Load -> SOC)
  const insertTel = db.prepare(
    `INSERT INTO telemetry_points (
      tenant_id, installation_id, timestamp, pv_kw, expected_kw, load_kw, battery_soc_pct, battery_kw, grid_kw,
      irradiance_wm2, ambient_temp_c, inverter_temp_c, mppt1_v, mppt1_a, mppt2_v, mppt2_a, fault_code, source_type, quality_flag
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  const generate48h = (
    tenantId: string,
    instId: string,
    capacityKwp: number,
    derate: number,
    profile: 'load_growth' | 'mppt2_fault' | 'thermal_surge' | 'nominal_dust'
  ) => {
    let soc = profile === 'load_growth' ? 42 : profile === 'mppt2_fault' ? 54 : 78;
    const baseTime = new Date(now.getTime() - 47 * 3600 * 1000);
    baseTime.setMinutes(0, 0, 0);

    for (let h = 0; h < 48; h++) {
      const t = new Date(baseTime.getTime() + h * 3600 * 1000);
      const hourOfDay = t.getHours();
      // Solar bell curve between 06:30 and 18:30
      const sunAngle = hourOfDay >= 7 && hourOfDay <= 18 ? Math.sin(((hourOfDay - 6.5) / 12) * Math.PI) : 0;
      const cloudNoise = h % 13 === 0 ? 0.72 : h % 7 === 0 ? 0.88 : 1.0;
      const ghi = Math.max(0, Math.round(920 * sunAngle * cloudNoise));
      const ambientTemp = Math.round((25 + 9 * sunAngle + (profile === 'thermal_surge' ? 4 : 0)) * 10) / 10;
      const invTemp = Math.round((ambientTemp + (sunAngle > 0 ? 9 : 3) + (profile === 'thermal_surge' ? 9 : 0)) * 10) / 10;

      const calc = calculatePvExpectedOutput({
        installed_capacity_kwp: capacityKwp,
        poa_irradiance_wm2: ghi,
        ambient_temp_c: ambientTemp,
        temp_coeff_pmax_pct_per_c: -0.35,
        system_derate_factor: derate,
      });
      const expectedKw = Number(calc.outputs.expected_kw);

      let actualPvKw = expectedKw * (0.97 + ((h % 3) - 1) * 0.02);
      let mppt1V = ghi > 40 ? 210 + (capacityKwp > 8 ? 220 : 0) : 12;
      let mppt1A = ghi > 40 ? Number(((actualPvKw * 500) / Math.max(100, mppt1V)).toFixed(1)) : 0;
      let mppt2V = mppt1V;
      let mppt2A = mppt1A;
      let faultCode: string | null = null;
      let qualityFlag = 'valid';

      if (profile === 'mppt2_fault') {
        // MPPT2 string open/dropped after hour 8 -> ~48% drop in PV output
        actualPvKw = expectedKw * 0.51;
        mppt2V = ghi > 40 ? 485 : 0; // Voc floating, zero current!
        mppt2A = 0.0;
        mppt1A = ghi > 40 ? Number(((actualPvKw * 1000) / Math.max(100, mppt1V)).toFixed(1)) : 0;
      } else if (profile === 'nominal_dust') {
        actualPvKw = expectedKw * 0.89; // mild Harmattan dust
      }

      if (h === 31 && profile === 'load_growth') {
        // One telemetry gap point to test TEL-005 quality flag visibility
        qualityFlag = 'gap';
      }

      let loadKw = 0.6;
      if (profile === 'load_growth') {
        // Nighttime AC + evening borehole pump
        loadKw = hourOfDay >= 20 || hourOfDay <= 4 ? 1.95 : hourOfDay === 7 || hourOfDay === 19 ? 2.15 : 0.85;
      } else if (profile === 'mppt2_fault') {
        loadKw = hourOfDay >= 8 && hourOfDay <= 17 ? 4.4 : 1.3;
      } else if (profile === 'thermal_surge') {
        loadKw = hourOfDay >= 9 && hourOfDay <= 20 ? 5.65 : 1.4;
        if (hourOfDay === 14) faultCode = 'OVL_THERM_WARN';
      } else {
        loadKw = hourOfDay >= 8 && hourOfDay <= 16 ? 3.4 : 0.8;
      }

      actualPvKw = Math.round(Math.max(0, actualPvKw) * 100) / 100;
      loadKw = Math.round(loadKw * 100) / 100;

      const netKw = actualPvKw - loadKw;
      const batCapKwh = profile === 'mppt2_fault' ? 30.72 : profile === 'thermal_surge' ? 15.36 : profile === 'load_growth' ? 9.6 : 15.36;
      soc = Math.max(12, Math.min(100, soc + (netKw / batCapKwh) * 100));
      let gridKw = 0;
      if (soc <= 15 && netKw < 0) {
        gridKw = Math.round(Math.abs(netKw) * 100) / 100;
        if (profile === 'load_growth' && hourOfDay === 3) faultCode = 'F56';
      }

      insertTel.run(
        tenantId,
        instId,
        t.toISOString(),
        qualityFlag === 'gap' ? null : actualPvKw,
        expectedKw,
        qualityFlag === 'gap' ? null : loadKw,
        Math.round(soc * 10) / 10,
        Math.round(netKw * 100) / 100,
        gridKw,
        ghi,
        ambientTemp,
        invTemp,
        mppt1V,
        mppt1A,
        mppt2V,
        mppt2A,
        faultCode,
        'telemetry',
        qualityFlag
      );
    }
  };

  generate48h('tenant-helios-ng', 'inst-lekki-res', 5.45, 0.86, 'load_growth');
  generate48h('tenant-helios-ng', 'inst-wuse-clinic', 11.99, 0.85, 'mppt2_fault');
  generate48h('tenant-helios-ng', 'inst-vi-coldhub', 8.72, 0.84, 'thermal_surge');
  generate48h('tenant-savanna-solar', 'inst-kano-agro', 10.9, 0.85, 'nominal_dust');

  // 9. Support Cases (AI-001 to AI-012)
  const insertCase = db.prepare(
    `INSERT INTO support_cases (id, tenant_id, installation_id, customer_id, channel, title, symptom_description, category, state, safety_flagged, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  insertCase.run(
    'case-lekki-101',
    'tenant-helios-ng',
    'inst-lekki-res',
    'cust-adeyemi',
    'whatsapp',
    'Battery shutting down around 03:00 AM with Fault F56',
    'For the past week our inverter stops backing up around 3am and shows F56 on the display. Solar panels look clean and daytime sun is strong, so I think the batteries are failing.',
    'performance',
    'HYPOTHESIS_TESTING',
    0,
    iso(new Date(now.getTime() - 4 * 3600 * 1000)),
    iso(now)
  );
  insertCase.run(
    'case-wuse-102',
    'tenant-helios-ng',
    'inst-wuse-clinic',
    'cust-wuse-clinic',
    'web',
    'Solar generation dropped ~50% despite clear Abuja sun',
    'Since yesterday afternoon peak solar output is capped around 4.5 kW instead of 9 kW even though the sky is bright. Battery is not reaching 100% before sunset.',
    'availability',
    'ESCALATED',
    0,
    iso(new Date(now.getTime() - 12 * 3600 * 1000)),
    iso(now)
  );
  insertCase.run(
    'case-vi-103',
    'tenant-helios-ng',
    'inst-vi-coldhub',
    'cust-vi-coldhub',
    'web',
    'Inverter trips off when blast chiller starts at midday',
    'Every afternoon around 14:00 when the cold room compressor restarts, the Victron inverter alarms and shuts down.',
    'configuration',
    'RECEIVED',
    0,
    iso(new Date(now.getTime() - 1 * 3600 * 1000)),
    iso(now)
  );
  insertCase.run(
    'case-kano-201',
    'tenant-savanna-solar',
    'inst-kano-agro',
    'cust-kano-agro',
    'whatsapp',
    'Afternoon output slightly lower during Harmattan haze',
    'Seeing ~10% less harvest between 2pm and 4pm compared to last month commissioning.',
    'expectation',
    'SAFE_RESOLUTION',
    0,
    iso(new Date(now.getTime() - 6 * 3600 * 1000)),
    iso(now)
  );

  // Case messages
  const insertMsg = db.prepare(
    `INSERT INTO case_messages (id, tenant_id, case_id, sender_role, sender_name, body, evidence_tag, visibility, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  insertMsg.run(
    'msg-1',
    'tenant-helios-ng',
    'case-lekki-101',
    'customer',
    'Folake Adeyemi',
    'For the past week our inverter stops backing up around 3am and shows F56 on the display. Solar panels look clean and daytime sun is strong, so I think the batteries are failing.',
    'customer_reported_fact',
    'customer_visible',
    iso(new Date(now.getTime() - 4 * 3600 * 1000))
  );
  insertMsg.run(
    'msg-2',
    'tenant-helios-ng',
    'case-wuse-102',
    'customer',
    'Wuse II Specialist Clinic',
    'Since yesterday afternoon peak solar output is capped around 4.5 kW instead of 9 kW even though the sky is bright. Battery is not reaching 100% before sunset.',
    'customer_reported_fact',
    'customer_visible',
    iso(new Date(now.getTime() - 12 * 3600 * 1000))
  );

  // Seed initial diagnostic run for case-lekki-101 (awaiting Shadow Mode Human Approval!)
  db.prepare(
    `INSERT INTO diagnostic_runs (
      id, case_id, tenant_id, installation_id, state, triage_category, triage_rationale,
      safety_triggered, safety_reason, intervention_level, model_id, prompt_version, engine_version,
      sources_consulted_json, hypotheses_json, missing_evidence_json, safe_actions_json, blocked_actions_json,
      calculation_ids_json, customer_draft, approval_status, approved_by, approved_at, escalation_recommended, escalation_reason, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    'diag-lekki-seed',
    'case-lekki-101',
    'tenant-helios-ng',
    'inst-lekki-res',
    'HYPOTHESIS_TESTING',
    'performance',
    'No safety hazards detected. Symptom aligns with nocturnal energy deficit and Fault F56 (DC Low Voltage cutoff per Deye manual p.41).',
    0,
    null,
    'L1',
    'gemini-4-hydrogen',
    'lyra-diag-v1.4',
    '1.4.0',
    JSON.stringify([
      { source: 'Deye SUN-5K-SG04LP1-EU Manual v2.1 (p.41)', type: 'manufacturer_document', freshness: 'Approved 2026' },
      { source: 'Lekki Phase 1 Residence Rev 2 Digital Twin', type: 'commissioning_measurement', freshness: 'Rev 2 (2026-11-10)' },
      { source: '48h Inverter Telemetry (1 gap interval excluded)', type: 'device_telemetry', freshness: 'Live' },
    ]),
    JSON.stringify([
      {
        title: 'Nocturnal Load Growth Exceeding Usable Battery Energy',
        claim_type: 'measured_fact',
        likelihood: 'primary',
        supporting_evidence: [
          'Measured daytime PV harvest matches weather-adjusted expected yield (~97% performance ratio).',
          'Revision 2 notes addition of 1.5 HP Split AC (1.35 kW) running 20:00–04:00, raising evening draw from 0.85 kW to ~1.95 kW.',
          'Deterministic autonomy calc (ENG-004): 9.6 kWh @ 90% DoD & 94% inv efficiency = 7.79 kWh usable -> 3.9–4.3h at 1.95 kW (predicts 03:00 F56 cutoff).',
        ],
        contradicting_evidence: [],
        confidence_band: 'high',
      },
      {
        title: 'Battery Cell Degradation (Lower SoH than 96%)',
        claim_type: 'hypothesis',
        likelihood: 'secondary',
        supporting_evidence: ['Customer reports reduced backup window compared to May 2025 commissioning.'],
        contradicting_evidence: [
          'Daytime recharge reaches full voltage/SOC without BMS cell-imbalance fault codes.',
          'Autonomy drop is mathematically explained by the +1.35 kW AC load alone.',
        ],
        confidence_band: 'low',
      },
    ]),
    JSON.stringify(['Confirm whether the 1.5 HP master bedroom AC was running overnight during the 03:00 AM shutdowns.']),
    JSON.stringify([
      { level: 'L0', action: 'Explain energy balance: 7.79 kWh usable battery supplies ~4 hours at 1.95 kW load vs ~9 hours at original 0.85 kW baseline.', policy_checked: true },
      { level: 'L1', action: 'Switch off the discretionary 1.5 HP Split AC before midnight or set a timer to preserve battery backup until morning PV recharge.', policy_checked: true },
    ]),
    JSON.stringify([]),
    JSON.stringify([]),
    'Hello Folake — your solar panels and inverter are generating as expected for Lagos sunlight (~97% of expected yield). Fault F56 means the battery reached its protective low-voltage reserve around 3:00 AM. When the 1.5 HP bedroom AC runs overnight (~1.95 kW total house load), your 9.6 kWh battery bank delivers roughly 4 hours of backup rather than the 9 hours seen at commissioning (0.85 kW load). As a safe L1 test tonight, please try switching off the 1.5 HP AC or setting its timer to stop at 23:30 and let us know if backup holds until sunrise.',
    'pending_human_approval',
    null,
    null,
    0,
    null,
    iso(now)
  );

  // 10. Seed Work Order for Wuse Clinic (MPPT2 fault requires physical technician L3 inspection)
  db.prepare(
    `INSERT INTO work_orders (
      id, tenant_id, case_id, installation_id, assigned_technician_id, priority, status, diagnostic_brief, inspection_plan_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    'wo-wuse-401',
    'tenant-helios-ng',
    'case-wuse-102',
    'inst-wuse-clinic',
    'usr-helios-tech',
    'high',
    'assigned',
    'MPPT2 reporting ~485V open-circuit voltage with 0.0A current under >700 W/m2 irradiance while MPPT1 operates normally. Consistent with Deye TB-2026-04 asymmetric string open-circuit / blown DC fuse / disconnected MC4 on West array wing.',
    JSON.stringify([
      'Verify DC isolator & string fuse continuity on MPPT2 (West array wing) with calibrated meter (L3 qualified technician only).',
      'Inspect roof combiner MC4 terminations for thermal discoloration or loose crimp.',
      'Measure Voc and Isc of String 2 before re-energizing MPPT2.',
    ]),
    iso(new Date(now.getTime() - 10 * 3600 * 1000))
  );

  // 11. Initial Audit Event
  db.prepare(
    `INSERT INTO audit_events (id, tenant_id, actor_user_id, actor_role, action, resource_type, resource_id, details_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    'aud-init-1',
    'tenant-helios-ng',
    'usr-helios-curator',
    'knowledge_curator',
    'DOCUMENT_APPROVED',
    'equipment_document',
    'doc-deye-5k-manual',
    JSON.stringify({ model: 'SUN-5K-SG04LP1-EU', version: 'v2.1', visibility: 'shared' }),
    iso(now)
  );

  seedPhase57IfEmpty();
}

export function seedPhase57IfEmpty(): void {
  const intCount = (db.prepare('SELECT COUNT(*) as cnt FROM telemetry_integrations').get() as { cnt: number }).cnt;
  if (intCount > 0) return;

  const now = new Date();
  const iso = (d: Date) => d.toISOString();

  // Phase 5: Telemetry Integrations (Deye Cloud, Victron VRM, EMQX MQTT)
  const insertInt = db.prepare(
    `INSERT INTO telemetry_integrations (
      id, tenant_id, installation_id, adapter_type, device_serial, mqtt_topic_acl,
      credential_fingerprint, polling_interval_sec, freshness_sla_sec, last_seen_at, status, quality_summary, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  insertInt.run(
    'int-deye-lekki',
    'tenant-helios-ng',
    'inst-lekki-res',
    'deye_cloud',
    'DEYE-NG-2405-8812',
    'tenants/tenant-helios-ng/devices/DEYE-NG-2405-8812/telemetry',
    'sha256:deye-lekki-8812',
    300,
    900,
    iso(new Date(now.getTime() - 4 * 60 * 1000)),
    'connected',
    'Canonical mapping active · 1 gap flagged in 48h window',
    iso(now)
  );
  insertInt.run(
    'int-mqtt-wuse',
    'tenant-helios-ng',
    'inst-wuse-clinic',
    'mqtt_gateway',
    'EMQX-ABJ-10K-4401',
    'tenants/tenant-helios-ng/devices/EMQX-ABJ-10K-4401/telemetry',
    'sha256:emqx-abj-4401',
    60,
    600,
    iso(new Date(now.getTime() - 2 * 60 * 1000)),
    'connected',
    'Per-device TLS + ACL verified · MPPT2 zero-current anomaly active',
    iso(now)
  );
  insertInt.run(
    'int-vrm-vi',
    'tenant-helios-ng',
    'inst-vi-coldhub',
    'victron_vrm',
    'VRM-HQ2509-1190',
    'tenants/tenant-helios-ng/devices/VRM-HQ2509-1190/telemetry',
    'sha256:vrm-vi-1190',
    120,
    900,
    iso(new Date(now.getTime() - 5 * 60 * 1000)),
    'connected',
    'VE.Bus thermal register monitoring active',
    iso(now)
  );
  insertInt.run(
    'int-mqtt-kano',
    'tenant-savanna-solar',
    'inst-kano-agro',
    'mqtt_gateway',
    'EMQX-KAN-10K-9021',
    'tenants/tenant-savanna-solar/devices/EMQX-KAN-10K-9021/telemetry',
    'sha256:emqx-kan-9021',
    60,
    600,
    iso(new Date(now.getTime() - 3 * 60 * 1000)),
    'connected',
    'Canonical telemetry nominal within 600s SLA',
    iso(now)
  );

  // Phase 5: Active Telemetry Alerts
  const insertAlert = db.prepare(
    `INSERT INTO telemetry_alerts (
      id, tenant_id, installation_id, alert_type, severity, metric_name, observed_value, threshold_value, message, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  insertAlert.run(
    'alt-wuse-mppt2',
    'tenant-helios-ng',
    'inst-wuse-clinic',
    'MPPT_STRING_ASYMMETRY',
    'critical',
    'mppt2_a',
    '0.0 A @ 485 V',
    '>= 2.0 A balanced',
    'MPPT2 string open-circuit voltage present (485V) with 0.0A current under high irradiance.',
    'active',
    iso(new Date(now.getTime() - 3 * 3600 * 1000))
  );
  insertAlert.run(
    'alt-vi-therm',
    'tenant-helios-ng',
    'inst-vi-coldhub',
    'THERMAL_DERATE_THRESHOLD',
    'warning',
    'inverter_temp_c',
    '46.0°C',
    '44.0°C',
    'Victron MultiPlus-II enclosure reached 46°C during midday compressor run; continuous rating derated.',
    'active',
    iso(new Date(now.getTime() - 2 * 3600 * 1000))
  );

  // Phase 6: Warranty Records (FSM-005, including uncertain missing proof case)
  const insertWar = db.prepare(
    `INSERT INTO warranty_records (
      id, tenant_id, installation_id, equipment_model_id, serial_number, component_role,
      warranty_provider, start_date, term_months, proof_of_purchase_ref, terms_summary,
      derived_status, claim_status, claim_notes, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  insertWar.run(
    'war-lekki-inv',
    'tenant-helios-ng',
    'inst-lekki-res',
    'mod-deye-5k',
    'DEYE-NG-2405-8812',
    'inverter',
    'Deye Authorized West Africa Warranty',
    '2025-05-14',
    60,
    'INV-HG-2025-0514',
    '5-year manufacturer hardware warranty covering inverter power stage and MPPT boards.',
    'active',
    'none',
    null,
    iso(now)
  );
  insertWar.run(
    'war-wuse-inv',
    'tenant-helios-ng',
    'inst-wuse-clinic',
    'mod-deye-10k',
    'EMQX-ABJ-10K-4401',
    'inverter',
    'Deye Commercial Nigeria',
    '2025-08-22',
    60,
    'INV-HG-2025-0822',
    '5-year warranty subject to commissioning surge protection verification.',
    'active',
    'draft',
    'Preparing MPPT2 fault telemetry & inspection evidence.',
    iso(now)
  );
  insertWar.run(
    'war-vi-bat',
    'tenant-helios-ng',
    'inst-vi-coldhub',
    'mod-felicity-15k',
    'FLC-48300-2503-07',
    'battery',
    'Felicity Solar Distributor',
    '2025-03-04',
    36,
    null,
    '3-year LFP cycle warranty; proof of purchase invoice reference missing — status flagged uncertain (FSM-005).',
    'uncertain',
    'none',
    null,
    iso(now)
  );
  insertWar.run(
    'war-kano-inv',
    'tenant-savanna-solar',
    'inst-kano-agro',
    'mod-deye-10k',
    'EMQX-KAN-10K-9021',
    'inverter',
    'Deye Commercial Nigeria',
    '2026-01-10',
    60,
    'INV-SR-2026-0110',
    '5-year manufacturer warranty.',
    'active',
    'none',
    null,
    iso(now)
  );

  // Phase 6: Preventive Maintenance Schedules (FSM-006)
  const insertMaint = db.prepare(
    `INSERT INTO maintenance_schedules (
      id, tenant_id, installation_id, task_title, interval_days, last_completed_at, next_due_at, assigned_role, checklist_json, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  insertMaint.run(
    'mnt-vi-thermal',
    'tenant-helios-ng',
    'inst-vi-coldhub',
    'Inverter Room Ventilation & Thermal Torque Audit',
    90,
    '2026-08-01',
    '2026-10-30',
    'technician',
    JSON.stringify([
      'Clean inverter intake dust filters and verify louver airflow.',
      'Check DC busbar and battery lug torque with calibrated wrench.',
      'Confirm ambient sensor placement vs Victron VRM reading.',
    ]),
    'overdue'
  );
  insertMaint.run(
    'mnt-lekki-quarterly',
    'tenant-helios-ng',
    'inst-lekki-res',
    'Quarterly Battery BMS & Load Profile Review',
    90,
    '2026-09-01',
    '2026-11-30',
    'support_agent',
    JSON.stringify([
      'Review 90-day SOC depth-of-discharge trends.',
      'Confirm any new household appliances added since Rev 2.',
    ]),
    'due_soon'
  );
  insertMaint.run(
    'mnt-kano-dust',
    'tenant-savanna-solar',
    'inst-kano-agro',
    'Harmattan PV Array Wash & Combiner Seal Check',
    45,
    '2026-10-20',
    '2026-12-04',
    'technician',
    JSON.stringify([
      'Deionized water wash at sunrise before module thermal shock.',
      'Verify MPPT1/MPPT2 post-wash current recovery.',
    ]),
    'scheduled'
  );

  // Phase 6: Controlled Remote Configuration Command Proposal (Section 6.6)
  db.prepare(
    `INSERT INTO remote_commands (
      id, tenant_id, installation_id, case_id, parameter_name, current_value, proposed_value, unit,
      manufacturer_source, expected_effect, policy_validation_status, policy_notes, idempotency_key,
      status, proposed_by, approved_by, executed_at, rollback_value, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    'rcmd-lekki-soc',
    'tenant-helios-ng',
    'inst-lekki-res',
    'case-lekki-101',
    'grid_charge_reserve_soc_pct',
    '15',
    '25',
    '%',
    'Deye SUN-5K-SG04LP1-EU Manual v2.1 (Permitted Reserve Range: 10%–50%)',
    'Raises battery reserve floor from 15% to 25% so critical lighting/freezer loads survive until sunrise when evening AC runs.',
    'passed',
    'Within manufacturer permitted range [10%, 50%] and L2 policy constraints.',
    'idem-lekki-soc-25-v1',
    'proposed',
    'lyra_agent',
    null,
    null,
    '15',
    iso(now)
  );
}

function syncLegacyUsersToPlatform(): void {
  const nowIso = new Date().toISOString();
  const legacyUsers = db.prepare('SELECT id, tenant_id, name, email, role FROM tenant_users').all() as Array<{
    id: string;
    tenant_id: string;
    name: string;
    email: string;
    role: string;
  }>;

  const insertPUser = db.prepare(
    `INSERT OR IGNORE INTO platform_users (id, display_name, status, account_purpose, country_code, locale, timezone, created_at, updated_at)
     VALUES (?, ?, 'ACTIVE', ?, 'NG', 'en-NG', 'Africa/Lagos', ?, ?)`
  );
  const insertContact = db.prepare(
    `INSERT OR IGNORE INTO user_contacts (id, user_id, contact_type, contact_value_normalized, is_primary, verification_status, verified_at)
     VALUES (?, ?, 'email', ?, 1, 'VERIFIED', ?)`
  );
  const insertIdentity = db.prepare(
    `INSERT OR IGNORE INTO user_identities (id, user_id, provider, provider_subject, email_normalized, credential_status, verified_at, created_at)
     VALUES (?, ?, 'email_password', ?, ?, 'ACTIVE', ?, ?)`
  );
  const insertMembership = db.prepare(
    `INSERT OR IGNORE INTO organisation_memberships (id, organisation_id, user_id, legacy_tenant_user_id, role_key, status, joined_at)
     VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?)`
  );

  for (const u of legacyUsers) {
    const purpose = u.role === 'customer' ? 'customer' : 'organisation';
    insertPUser.run(u.id, u.name, purpose, nowIso, nowIso);
    const normEmail = u.email.trim().toLowerCase();
    insertContact.run(`cnt_${u.id}`, u.id, normEmail, nowIso);
    insertIdentity.run(`ident_${u.id}`, u.id, normEmail, normEmail, nowIso, nowIso);
    if (u.role !== 'customer') {
      insertMembership.run(`mem_${u.id}`, u.tenant_id, u.id, u.id, u.role, nowIso);
    }
  }
}

/**
 * Production-safe essential catalog seeding (runs unconditionally on boot):
 * - Commercial subscription plans (ORGANISATION + CUSTOMER scopes)
 * - OD-01..OD-08 platform governance policy registry
 */
export function seedEssentialCatalogIfEmpty(): void {
  seedGovernancePoliciesIfEmpty();
  seedManufacturerRegistry();

  const planCount = (db.prepare('SELECT COUNT(*) as cnt FROM plans').get() as { cnt: number }).cnt;
  if (planCount > 0) return;

  // 1. Seed Distinct Organisation & Customer Plans (Section 5.1 / 8.3)
  const insertPlan = db.prepare(
    `INSERT OR IGNORE INTO plans (id, scope_type, plan_key, name, target_audience, billing_period, currency, price_minor, features_json, active, version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`
  );

  insertPlan.run(
    'plan-org-starter',
    'ORGANISATION',
    'org_starter',
    'Starter Installer',
    'For early-stage solar installers managing residential deployments',
    'MONTHLY',
    'NGN',
    4500000, // ₦45,000 / mo
    JSON.stringify([
      { feature_key: 'staff_seats', label: 'Staff seats', limit_value: 5, limit_unit: 'seats' },
      { feature_key: 'active_installations', label: 'Managed digital twins', limit_value: 30, limit_unit: 'sites' },
      { feature_key: 'lyra_diagnostics', label: 'LYRA case runs / mo', limit_value: 150, limit_unit: 'runs' },
      { feature_key: 'advanced_telemetry', label: 'MQTT & Inverter Cloud Adapters', limit_value: 15, limit_unit: 'gateways' },
      { feature_key: 'whitelabel_pwa', label: 'Custom-Domain Branded PWA', limit_value: 0, limit_unit: 'boolean' },
    ])
  );

  insertPlan.run(
    'plan-org-growth',
    'ORGANISATION',
    'org_growth',
    'Growth Operations',
    'For scaling regional EPC & O&M teams with field dispatch and telemetry',
    'MONTHLY',
    'NGN',
    12500000, // ₦125,000 / mo
    JSON.stringify([
      { feature_key: 'staff_seats', label: 'Staff seats', limit_value: 25, limit_unit: 'seats' },
      { feature_key: 'active_installations', label: 'Managed digital twins', limit_value: 250, limit_unit: 'sites' },
      { feature_key: 'lyra_diagnostics', label: 'LYRA case runs / mo', limit_value: 1000, limit_unit: 'runs' },
      { feature_key: 'advanced_telemetry', label: 'MQTT & Inverter Cloud Adapters', limit_value: 250, limit_unit: 'gateways' },
      { feature_key: 'whitelabel_pwa', label: 'Custom-Domain Branded PWA', limit_value: 1, limit_unit: 'boolean' },
    ])
  );

  insertPlan.run(
    'plan-org-enterprise',
    'ORGANISATION',
    'org_enterprise',
    'Enterprise White-Label',
    'For multi-region commercial fleets requiring branded PWAs and unlimited twins',
    'MONTHLY',
    'NGN',
    35000000, // ₦350,000 / mo
    JSON.stringify([
      { feature_key: 'staff_seats', label: 'Staff seats', limit_value: null, limit_unit: 'unlimited' },
      { feature_key: 'active_installations', label: 'Managed digital twins', limit_value: null, limit_unit: 'unlimited' },
      { feature_key: 'lyra_diagnostics', label: 'LYRA case runs / mo', limit_value: null, limit_unit: 'unlimited' },
      { feature_key: 'advanced_telemetry', label: 'MQTT & Inverter Cloud Adapters', limit_value: null, limit_unit: 'unlimited' },
      { feature_key: 'whitelabel_pwa', label: 'Custom-Domain Branded PWA', limit_value: 1, limit_unit: 'boolean' },
    ])
  );

  insertPlan.run(
    'plan-cust-care',
    'CUSTOMER',
    'customer_care_basic',
    'Solar Care Direct',
    'For individual homeowners monitoring one system with basic alerts',
    'MONTHLY',
    'NGN',
    450000, // ₦4,500 / mo
    JSON.stringify([
      { feature_key: 'customer_installations', label: 'Linked installations', limit_value: 2, limit_unit: 'sites' },
      { feature_key: 'customer_lyra', label: 'LYRA personal checks / mo', limit_value: 25, limit_unit: 'runs' },
      { feature_key: 'push_alerts', label: 'Real-time outage & battery push alerts', limit_value: 1, limit_unit: 'boolean' },
    ])
  );

  insertPlan.run(
    'plan-cust-pro',
    'CUSTOMER',
    'customer_pro_lyra',
    'Solar Care Pro + LYRA',
    'For multi-site owners & estates with priority diagnostic briefings',
    'MONTHLY',
    'NGN',
    1200000, // ₦12,000 / mo
    JSON.stringify([
      { feature_key: 'customer_installations', label: 'Linked installations', limit_value: 10, limit_unit: 'sites' },
      { feature_key: 'customer_lyra', label: 'LYRA personal checks / mo', limit_value: 150, limit_unit: 'runs' },
      { feature_key: 'push_alerts', label: 'Real-time outage & battery push alerts', limit_value: 1, limit_unit: 'boolean' },
    ])
  );
}

export function seedV11IfEmpty(): void {
  seedEssentialCatalogIfEmpty();
  syncLegacyUsersToPlatform();

  const existingDemoProfile = db
    .prepare(`SELECT organisation_id FROM organisation_profiles WHERE organisation_id = 'tenant-helios-ng'`)
    .get();
  if (existingDemoProfile) return;

  const hasDemoTenants = db
    .prepare(`SELECT id FROM tenants WHERE id = 'tenant-helios-ng'`)
    .get();
  if (!hasDemoTenants) return;

  const now = new Date();
  const iso = (d: Date) => d.toISOString();
  const plusDays = (days: number) => new Date(now.getTime() + days * 86400 * 1000).toISOString();

  // 2. Mirror Existing Tenants into Organisation Profiles & Brand Profiles
  db.prepare(
    `INSERT OR IGNORE INTO organisation_profiles (
      organisation_id, legal_name, display_name, business_type, country_code, timezone, currency,
      support_email, support_phone, service_regions, onboarding_stage, completed_stages_json, status, created_by_user_id, provisioned_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`
  ).run(
    'tenant-helios-ng',
    'HeliosGrid Energy Ltd',
    'HeliosGrid Energy',
    'solar_installer',
    'NG',
    'Africa/Lagos',
    'NGN',
    'support@heliosgrid.ng',
    '+234 800 435 4671',
    'Lagos, Abuja, Port Harcourt',
    'operational',
    JSON.stringify(['business_identity', 'operating_profile', 'branding', 'service_setup', 'equipment_catalogue', 'first_installation', 'billing']),
    'usr-helios-principal',
    iso(now),
    iso(now)
  );

  db.prepare(
    `INSERT OR IGNORE INTO organisation_profiles (
      organisation_id, legal_name, display_name, business_type, country_code, timezone, currency,
      support_email, support_phone, service_regions, onboarding_stage, completed_stages_json, status, created_by_user_id, provisioned_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`
  ).run(
    'tenant-savanna-solar',
    'Savanna Renewables Co Ltd',
    'Savanna Renewables',
    'solar_installer',
    'NG',
    'Africa/Lagos',
    'NGN',
    'care@savannarenewables.ng',
    '+234 800 728 2662',
    'Kano, Kaduna',
    'equipment_catalogue',
    JSON.stringify(['business_identity', 'operating_profile', 'branding', 'service_setup']),
    'usr-savanna-principal',
    iso(now),
    iso(now)
  );

  // Brand profiles & verified/pending custom domains
  db.prepare(
    `INSERT OR IGNORE INTO tenant_brand_profiles (id, organisation_id, brand_name, short_name, theme_color, background_color, logo_url, manifest_config_json, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`
  ).run(
    'brand-helios',
    'tenant-helios-ng',
    'HeliosGrid Solar Care',
    'HeliosGrid',
    '#0f172a',
    '#f8fafc',
    '/pwa-192x192.png',
    JSON.stringify({ display: 'standalone', scope: '/', start_url: '/' })
  );

  db.prepare(
    `INSERT OR IGNORE INTO tenant_brand_profiles (id, organisation_id, brand_name, short_name, theme_color, background_color, logo_url, manifest_config_json, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`
  ).run(
    'brand-savanna',
    'tenant-savanna-solar',
    'Savanna Solar Hub',
    'SavannaHub',
    '#14532d',
    '#f8fafc',
    '/pwa-192x192.png',
    JSON.stringify({ display: 'standalone', scope: '/', start_url: '/' })
  );

  db.prepare(
    `INSERT OR IGNORE INTO tenant_domains (id, organisation_id, hostname, verification_status, verification_token, primary_domain, created_at, verified_at)
     VALUES (?, ?, ?, 'VERIFIED', ?, 1, ?, ?)`
  ).run('dom-helios-portal', 'tenant-helios-ng', 'portal.heliosgrid.ng', 'sp-verify-helios-9842', iso(now), iso(now));

  // 3. Mirror Legacy Users idempotently
  syncLegacyUsersToPlatform();

  // Explicit Customer Installation Access Grant for Folake Adeyemi (never implicit email matching!)
  const lekkiInst = db.prepare(`SELECT id, tenant_id FROM installations WHERE customer_id = 'cust-adeyemi' LIMIT 1`).get() as
    | { id: string; tenant_id: string }
    | undefined;
  if (lekkiInst) {
    db.prepare(
      `INSERT OR IGNORE INTO installation_access_grants (
        id, installation_id, organisation_id, user_id, relationship_type, permission_set_json, status, granted_by, starts_at, created_at
      ) VALUES (?, ?, ?, 'usr-helios-cust', 'owner', ?, 'ACTIVE', 'usr-helios-principal', ?, ?)`
    ).run(
      'grant-adeyemi-lekki',
      lekkiInst.id,
      lekkiInst.tenant_id,
      JSON.stringify(['view_telemetry', 'run_lyra_l0_l1', 'submit_case', 'view_warranties']),
      iso(now),
      iso(now)
    );
  }

  // 4. Separate Organisation & Direct Customer Subscriptions (Section 5.1 / 5.2 / 5.3)
  const insertSub = db.prepare(
    `INSERT OR IGNORE INTO subscriptions (
      id, scope_type, scope_id, plan_id, status, trial_started_at, trial_ends_at,
      current_period_start, current_period_end, cancel_at_period_end, provider, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
  );

  insertSub.run(
    'sub-org-helios',
    'ORGANISATION',
    'tenant-helios-ng',
    'plan-org-growth',
    'ACTIVE',
    null,
    null,
    iso(now),
    plusDays(30),
    'paystack_adapter',
    iso(now)
  );

  insertSub.run(
    'sub-org-savanna-trial',
    'ORGANISATION',
    'tenant-savanna-solar',
    'plan-org-growth',
    'TRIALING',
    iso(now),
    plusDays(14), // Exact 14 calendar days from provisioning
    iso(now),
    plusDays(14),
    'trial_engine',
    iso(now)
  );

  insertSub.run(
    'sub-cust-adeyemi',
    'CUSTOMER',
    'usr-helios-cust',
    'plan-cust-pro',
    'ACTIVE',
    null,
    null,
    iso(now),
    plusDays(30),
    'paystack_adapter',
    iso(now)
  );

  db.prepare(
    `INSERT OR IGNORE INTO invoices (id, subscription_id, invoice_number, amount_due_minor, amount_paid_minor, currency, status, due_at, paid_at, provider_invoice_ref)
     VALUES (?, ?, ?, ?, ?, 'NGN', 'PAID', ?, ?, ?)`
  ).run('inv-helios-001', 'sub-org-helios', 'INV-2026-1001', 12500000, 12500000, iso(now), iso(now), 'ps_ref_helios_1001');

  db.prepare(
    `INSERT OR IGNORE INTO invoices (id, subscription_id, invoice_number, amount_due_minor, amount_paid_minor, currency, status, due_at, paid_at, provider_invoice_ref)
     VALUES (?, ?, ?, ?, ?, 'NGN', 'PAID', ?, ?, ?)`
  ).run('inv-cust-001', 'sub-cust-adeyemi', 'INV-2026-2001', 1200000, 1200000, iso(now), iso(now), 'ps_ref_cust_2001');
}

/**
 * Seeds demonstration tenants, installations, synthetic telemetry, cases, and warranties
 * ONLY when SEED_DEMO_DATA permits (defaults to false in NODE_ENV=production).
 */
export function seedDemoDataIfEnabled(env: NodeJS.ProcessEnv = process.env): { seeded: boolean } {
  if (!shouldSeedDemoData(env)) {
    return { seeded: false };
  }
  seedIfEmpty();
  seedPhase57IfEmpty();
  seedV11IfEmpty();
  return { seeded: true };
}

export function getDemoDataStatus(env: NodeJS.ProcessEnv = process.env) {
  const placeholders = DEMO_TENANT_IDS.map(() => '?').join(',');
  const demoTenants = (
    db.prepare(`SELECT COUNT(*) as c FROM tenants WHERE id IN (${placeholders})`).get(...DEMO_TENANT_IDS) as { c: number }
  ).c;
  const demoInstallations = (
    db.prepare(`SELECT COUNT(*) as c FROM installations WHERE tenant_id IN (${placeholders})`).get(...DEMO_TENANT_IDS) as { c: number }
  ).c;
  const demoTelemetry = (
    db.prepare(`SELECT COUNT(*) as c FROM telemetry_points WHERE tenant_id IN (${placeholders})`).get(...DEMO_TENANT_IDS) as { c: number }
  ).c;
  const demoCases = (
    db.prepare(`SELECT COUNT(*) as c FROM support_cases WHERE tenant_id IN (${placeholders})`).get(...DEMO_TENANT_IDS) as { c: number }
  ).c;
  const demoWorkOrders = (
    db.prepare(`SELECT COUNT(*) as c FROM work_orders WHERE tenant_id IN (${placeholders})`).get(...DEMO_TENANT_IDS) as { c: number }
  ).c;
  const plansCount = (db.prepare('SELECT COUNT(*) as c FROM plans').get() as { c: number }).c;

  return {
    seed_demo_data_enabled: shouldSeedDemoData(env),
    demo_data_present: demoTenants > 0 || demoInstallations > 0,
    demo_tenant_ids: [...DEMO_TENANT_IDS],
    counts: {
      demo_tenants: demoTenants,
      demo_installations: demoInstallations,
      demo_telemetry_points: demoTelemetry,
      demo_cases: demoCases,
      demo_work_orders: demoWorkOrders,
      production_plans: plansCount,
    },
  };
}

/**
 * Cleanly removes all seeded demonstration tenant records, installations, synthetic telemetry,
 * demo cases, warranties, and demo subscriptions while preserving essential catalog tables
 * (plans, platform_governance_policies) and all real customer/organisation data.
 */
export function purgeDemoSeedData(actorUserId: string) {
  const tPh = DEMO_TENANT_IDS.map(() => '?').join(',');
  const uPh = DEMO_USER_IDS.map(() => '?').join(',');
  const demoSubIds = ['sub-org-helios', 'sub-org-savanna-trial', 'sub-cust-adeyemi'];
  const sPh = demoSubIds.map(() => '?').join(',');

  const removed: Record<string, number> = {};

  db.exec('BEGIN IMMEDIATE');
  try {
    // Delete child tables referencing demo installations/tenants in FK-safe order
    removed.remote_commands = Number(db.prepare(`DELETE FROM remote_commands WHERE tenant_id IN (${tPh})`).run(...DEMO_TENANT_IDS).changes);
    removed.maintenance_schedules = Number(db.prepare(`DELETE FROM maintenance_schedules WHERE tenant_id IN (${tPh})`).run(...DEMO_TENANT_IDS).changes);
    removed.warranty_records = Number(db.prepare(`DELETE FROM warranty_records WHERE tenant_id IN (${tPh})`).run(...DEMO_TENANT_IDS).changes);
    removed.telemetry_alerts = Number(db.prepare(`DELETE FROM telemetry_alerts WHERE tenant_id IN (${tPh})`).run(...DEMO_TENANT_IDS).changes);
    removed.telemetry_integrations = Number(db.prepare(`DELETE FROM telemetry_integrations WHERE tenant_id IN (${tPh})`).run(...DEMO_TENANT_IDS).changes);
    removed.work_orders = Number(db.prepare(`DELETE FROM work_orders WHERE tenant_id IN (${tPh})`).run(...DEMO_TENANT_IDS).changes);
    removed.diagnostic_runs = Number(db.prepare(`DELETE FROM diagnostic_runs WHERE tenant_id IN (${tPh})`).run(...DEMO_TENANT_IDS).changes);
    removed.case_messages = Number(db.prepare(`DELETE FROM case_messages WHERE tenant_id IN (${tPh})`).run(...DEMO_TENANT_IDS).changes);
    removed.support_cases = Number(db.prepare(`DELETE FROM support_cases WHERE tenant_id IN (${tPh})`).run(...DEMO_TENANT_IDS).changes);
    removed.telemetry_points = Number(db.prepare(`DELETE FROM telemetry_points WHERE tenant_id IN (${tPh})`).run(...DEMO_TENANT_IDS).changes);
    removed.load_items = Number(db.prepare(`DELETE FROM load_items WHERE tenant_id IN (${tPh})`).run(...DEMO_TENANT_IDS).changes);
    removed.installation_revisions = Number(db.prepare(`DELETE FROM installation_revisions WHERE tenant_id IN (${tPh})`).run(...DEMO_TENANT_IDS).changes);
    removed.installation_access_grants = Number(
      db.prepare(`DELETE FROM installation_access_grants WHERE organisation_id IN (${tPh})`).run(...DEMO_TENANT_IDS).changes
    );
    removed.installations = Number(db.prepare(`DELETE FROM installations WHERE tenant_id IN (${tPh})`).run(...DEMO_TENANT_IDS).changes);
    removed.customers = Number(db.prepare(`DELETE FROM customers WHERE tenant_id IN (${tPh})`).run(...DEMO_TENANT_IDS).changes);

    // Demo domain, branding, provisioning, and subscriptions
    db.prepare(`DELETE FROM domain_tls_certificates WHERE organisation_id IN (${tPh})`).run(...DEMO_TENANT_IDS);
    db.prepare(`DELETE FROM tenant_domains WHERE organisation_id IN (${tPh})`).run(...DEMO_TENANT_IDS);
    db.prepare(`DELETE FROM tenant_brand_profiles WHERE organisation_id IN (${tPh})`).run(...DEMO_TENANT_IDS);
    db.prepare(`DELETE FROM organisation_invitations WHERE organisation_id IN (${tPh})`).run(...DEMO_TENANT_IDS);
    db.prepare(`DELETE FROM support_elevations WHERE target_organisation_id IN (${tPh})`).run(...DEMO_TENANT_IDS);
    db.prepare(`DELETE FROM provisioning_steps WHERE job_id IN (SELECT id FROM provisioning_jobs WHERE organisation_id IN (${tPh}))`).run(...DEMO_TENANT_IDS);
    db.prepare(`DELETE FROM provisioning_jobs WHERE organisation_id IN (${tPh})`).run(...DEMO_TENANT_IDS);
    db.prepare(`DELETE FROM organisation_profiles WHERE organisation_id IN (${tPh})`).run(...DEMO_TENANT_IDS);
    db.prepare(`DELETE FROM proration_adjustments WHERE subscription_id IN (${sPh})`).run(...demoSubIds);
    db.prepare(`DELETE FROM payment_transactions WHERE subscription_id IN (${sPh})`).run(...demoSubIds);
    db.prepare(`DELETE FROM invoices WHERE subscription_id IN (${sPh})`).run(...demoSubIds);
    removed.subscriptions = Number(db.prepare(`DELETE FROM subscriptions WHERE id IN (${sPh})`).run(...demoSubIds).changes);

    // Demo organisation memberships & demo tenant_users (preserve actor if actor is non-demo)
    db.prepare(`DELETE FROM organisation_memberships WHERE organisation_id IN (${tPh})`).run(...DEMO_TENANT_IDS);
    removed.tenant_users = Number(db.prepare(`DELETE FROM tenant_users WHERE tenant_id IN (${tPh})`).run(...DEMO_TENANT_IDS).changes);
    removed.tenants = Number(db.prepare(`DELETE FROM tenants WHERE id IN (${tPh})`).run(...DEMO_TENANT_IDS).changes);

    // Mark demo platform users inactive if not the executing actor
    db.prepare(
      `UPDATE platform_users SET status = 'DEACTIVATED', deactivated_at = ? WHERE id IN (${uPh}) AND id != ?`
    ).run(new Date().toISOString(), ...DEMO_USER_IDS, actorUserId);

    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  }

  recordAuditEvent({
    tenant_id: 'platform',
    actor_user_id: actorUserId,
    actor_role: 'platform_admin',
    action: 'DEMO_SEED_DATA_PURGED',
    resource_type: 'platform',
    resource_id: 'demo_seed_data',
    details: { removed },
  });

  return { ok: true, removed, status: getDemoDataStatus() };
}



