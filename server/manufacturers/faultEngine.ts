import crypto from 'node:crypto';
import { db, recordAuditEvent } from '../db.ts';
import type { ManufacturerId, UserRole } from '../types.ts';

export type NormalizedFaultCategory =
  | 'grid_fault'
  | 'pv_input_fault'
  | 'battery_fault'
  | 'overvoltage'
  | 'undervoltage'
  | 'overcurrent'
  | 'overtemperature'
  | 'communication_failure'
  | 'insulation_fault'
  | 'ground_fault'
  | 'inverter_hardware_fault'
  | 'firmware_fault'
  | 'bms_fault'
  | 'protection_shutdown'
  | 'abnormal_operating_condition'
  | 'unknown_unmapped';

export interface FaultDictionaryEntry {
  manufacturer_id: ManufacturerId | '*';
  code: string;
  original_description: string;
  category: NormalizedFaultCategory;
  severity: 'critical' | 'warning' | 'info';
  recommended_action: string;
}

export interface InterpretedFault {
  manufacturer_id: ManufacturerId;
  manufacturer_fault_code: string;
  original_description: string;
  normalized_category: NormalizedFaultCategory;
  interpreted: boolean;
  severity: 'critical' | 'warning' | 'info';
  recommended_action: string;
}

/**
 * Extensible multi-manufacturer fault dictionary covering all 14 registered manufacturers.
 * Unknown codes are NEVER falsely marked as interpreted.
 */
const FAULT_DICTIONARY: FaultDictionaryEntry[] = [
  // DEYE (SUN Hybrid LV/HV)
  { manufacturer_id: 'deye', code: 'F13', original_description: 'Working mode change / AC grid phase mismatch', category: 'grid_fault', severity: 'warning', recommended_action: 'Verify AC grid phase sequence and breaker continuity.' },
  { manufacturer_id: 'deye', code: 'F18', original_description: 'AC overcurrent fault of hardware', category: 'overcurrent', severity: 'critical', recommended_action: 'Inspect connected motor/AC surge loads and verify inverter surge headroom.' },
  { manufacturer_id: 'deye', code: 'F20', original_description: 'DC overcurrent fault of hardware', category: 'overcurrent', severity: 'critical', recommended_action: 'Isolate PV and battery breakers and inspect DC bus for short circuit.' },
  { manufacturer_id: 'deye', code: 'F23', original_description: 'AC leakage current / GFCI transient overcurrent', category: 'ground_fault', severity: 'critical', recommended_action: 'Stop operation immediately; inspect earth bonding and PV string insulation resistance.' },
  { manufacturer_id: 'deye', code: 'F24', original_description: 'DC insulation impedance failure', category: 'insulation_fault', severity: 'critical', recommended_action: 'Perform Megger insulation resistance test on all PV strings before re-energizing.' },
  { manufacturer_id: 'deye', code: 'F26', original_description: 'DC busbar unbalanced / overvoltage', category: 'overvoltage', severity: 'critical', recommended_action: 'Check PV open-circuit string Voc and DC bus capacitors.' },
  { manufacturer_id: 'deye', code: 'F35', original_description: 'No AC grid detected', category: 'grid_fault', severity: 'info', recommended_action: 'Confirm utility outage or tripped AC input isolator.' },
  { manufacturer_id: 'deye', code: 'F56', original_description: 'DC busbar / battery low voltage cutoff', category: 'undervoltage', severity: 'critical', recommended_action: 'Verify battery SOC, BMS low-voltage cutoff, and overnight load profile.' },
  { manufacturer_id: 'deye', code: 'F58', original_description: 'BMS communication fault', category: 'bms_fault', severity: 'warning', recommended_action: 'Check CAN/RS485 BMS cable pinout, termination, and battery protocol setting.' },
  { manufacturer_id: 'deye', code: 'F64', original_description: 'Inverter heatsink high temperature protection', category: 'overtemperature', severity: 'critical', recommended_action: 'Clean intake filters, verify fan operation, and check ambient enclosure ventilation.' },

  // Victron Energy (VE.Bus / GX)
  { manufacturer_id: 'victron', code: 'VE_ERR_1', original_description: 'VE.Bus Error 1: Device switched off because another phase switched off', category: 'protection_shutdown', severity: 'critical', recommended_action: 'Inspect multi-phase VE.Bus synchronization and primary phase fault log.' },
  { manufacturer_id: 'victron', code: 'VE_ERR_11', original_description: 'VE.Bus Error 11: Relay test fault', category: 'inverter_hardware_fault', severity: 'critical', recommended_action: 'Inspect AC transfer relay and earth-neutral bonding configuration.' },
  { manufacturer_id: 'victron', code: 'VE_ERR_16', original_description: 'VE.Bus Error 16: Internal hardware or firmware mismatch', category: 'firmware_fault', severity: 'critical', recommended_action: 'Verify VE.Bus firmware consistency across parallel/3-phase units.' },
  { manufacturer_id: 'victron', code: 'OVERLOAD', original_description: 'VE.Bus Overload alarm / shutdown', category: 'overcurrent', severity: 'critical', recommended_action: 'Audit starting surge loads (compressors/pumps) against continuous/peak kVA rating.' },
  { manufacturer_id: 'victron', code: 'HIGH_TEMP', original_description: 'VE.Bus High Temperature alarm', category: 'overtemperature', severity: 'critical', recommended_action: 'Verify enclosure airflow and ambient cooling.' },
  { manufacturer_id: 'victron', code: 'LOW_BAT', original_description: 'VE.Bus Low Battery Voltage', category: 'battery_fault', severity: 'critical', recommended_action: 'Check battery bank SOC, DC cable voltage drop, and BMS discharge limits.' },

  // Growatt
  { manufacturer_id: 'growatt', code: '101', original_description: 'Communication fault between main and slave DSP', category: 'communication_failure', severity: 'critical', recommended_action: 'Power-cycle inverter safely and verify internal DSP firmware.' },
  { manufacturer_id: 'growatt', code: '201', original_description: 'Residual current (GFCI) high', category: 'ground_fault', severity: 'critical', recommended_action: 'Inspect PV array grounding and string leakage current.' },
  { manufacturer_id: 'growatt', code: '202', original_description: 'PV input overvoltage', category: 'pv_input_fault', severity: 'critical', recommended_action: 'Verify series module count and cold-temperature Voc calculation.' },
  { manufacturer_id: 'growatt', code: '203', original_description: 'PV insulation resistance low', category: 'insulation_fault', severity: 'critical', recommended_action: 'Isolate PV strings individually to locate damaged cable or moisture ingress.' },
  { manufacturer_id: 'growatt', code: '300', original_description: 'AC voltage out of range', category: 'grid_fault', severity: 'warning', recommended_action: 'Measure grid L-N voltage and verify grid code thresholds.' },
  { manufacturer_id: 'growatt', code: '405', original_description: 'Firmware version mismatch', category: 'firmware_fault', severity: 'warning', recommended_action: 'Update inverter DSP and communication firmware to matching release.' },
  { manufacturer_id: 'growatt', code: '411', original_description: 'Inverter internal overtemperature', category: 'overtemperature', severity: 'critical', recommended_action: 'Inspect heatsink fans and clearance around inverter.' },

  // Solis (Ginlong)
  { manufacturer_id: 'solis', code: '1010', original_description: 'Grid overvoltage', category: 'overvoltage', severity: 'warning', recommended_action: 'Check grid impedance, tap voltage, and Solis grid code profile.' },
  { manufacturer_id: 'solis', code: '1012', original_description: 'Grid undervoltage', category: 'undervoltage', severity: 'warning', recommended_action: 'Verify utility phase voltage and AC isolator terminals.' },
  { manufacturer_id: 'solis', code: '1020', original_description: 'DC bus overvoltage', category: 'pv_input_fault', severity: 'critical', recommended_action: 'Check PV string Voc and surge protection devices.' },
  { manufacturer_id: 'solis', code: '1030', original_description: 'IGBT overcurrent hardware protection', category: 'overcurrent', severity: 'critical', recommended_action: 'Disconnect AC/DC sources and schedule technician inspection.' },
  { manufacturer_id: 'solis', code: '2011', original_description: 'PV isolation fault', category: 'insulation_fault', severity: 'critical', recommended_action: 'Test PV string resistance to ground with insulation tester.' },
  { manufacturer_id: 'solis', code: '2015', original_description: 'Inverter overtemperature protection', category: 'overtemperature', severity: 'critical', recommended_action: 'Verify ambient temperature and fan operation.' },
  { manufacturer_id: 'solis', code: '2033', original_description: 'BMS communication lost', category: 'bms_fault', severity: 'warning', recommended_action: 'Inspect CAN port cable and battery BMS address settings.' },

  // Huawei FusionSolar
  { manufacturer_id: 'huawei', code: '2001', original_description: 'High String Input Voltage', category: 'pv_input_fault', severity: 'critical', recommended_action: 'Reduce modules in series to remain below inverter max PV Voc.' },
  { manufacturer_id: 'huawei', code: '2032', original_description: 'Grid Loss', category: 'grid_fault', severity: 'warning', recommended_action: 'Verify AC grid supply and upstream breaker.' },
  { manufacturer_id: 'huawei', code: '2062', original_description: 'Low Insulation Resistance', category: 'insulation_fault', severity: 'critical', recommended_action: 'Check PV string insulation and DC connector waterproofing.' },
  { manufacturer_id: 'huawei', code: '2064', original_description: 'Device Fault (Hardware internal)', category: 'inverter_hardware_fault', severity: 'critical', recommended_action: 'Log warranty claim and arrange certified technician replacement.' },
  { manufacturer_id: 'huawei', code: '2066', original_description: 'High Internal Temperature', category: 'overtemperature', severity: 'critical', recommended_action: 'Check installation clearance and ambient heat.' },
  { manufacturer_id: 'huawei', code: '2086', original_description: 'Battery Abnormal / BMS Fault', category: 'bms_fault', severity: 'critical', recommended_action: 'Inspect LUNA2000 BMS wiring and battery module alarms.' },

  // Sungrow iSolarCloud
  { manufacturer_id: 'sungrow', code: '002', original_description: 'Grid overvoltage', category: 'overvoltage', severity: 'warning', recommended_action: 'Inspect grid voltage stability and AC cable gauge.' },
  { manufacturer_id: 'sungrow', code: '010', original_description: 'Grid outage / Islanding protection', category: 'grid_fault', severity: 'warning', recommended_action: 'Verify AC utility feed and grid breaker.' },
  { manufacturer_id: 'sungrow', code: '036', original_description: 'Radiator overtemperature', category: 'overtemperature', severity: 'critical', recommended_action: 'Clear ventilation ducts and check cooling fan.' },
  { manufacturer_id: 'sungrow', code: '039', original_description: 'PV insulation resistance low', category: 'insulation_fault', severity: 'critical', recommended_action: 'Perform PV string earth insulation test.' },
  { manufacturer_id: 'sungrow', code: '514', original_description: 'Meter / BMS communication abnormal', category: 'communication_failure', severity: 'warning', recommended_action: 'Inspect RS485 A/B polarity and termination resistor.' },

  // LuxPower
  { manufacturer_id: 'luxpower', code: 'E000', original_description: 'Internal communication fault', category: 'communication_failure', severity: 'critical', recommended_action: 'Inspect inverter control board and restart safely.' },
  { manufacturer_id: 'luxpower', code: 'E008', original_description: 'CAN/BMS communication failed', category: 'bms_fault', severity: 'warning', recommended_action: 'Verify BMS cable pinout and selected lithium protocol.' },
  { manufacturer_id: 'luxpower', code: 'E012', original_description: 'EPS/AC overload protection shutdown', category: 'overcurrent', severity: 'critical', recommended_action: 'Reduce critical load circuit demand below rated inverter output.' },
  { manufacturer_id: 'luxpower', code: 'E017', original_description: 'Inverter heatsink overtemperature', category: 'overtemperature', severity: 'critical', recommended_action: 'Clean fans and verify ambient airflow.' },

  // MUST Power
  { manufacturer_id: 'must', code: '01', original_description: 'Fan locked while inverter is off', category: 'inverter_hardware_fault', severity: 'warning', recommended_action: 'Inspect and clean cooling fan assembly.' },
  { manufacturer_id: 'must', code: '02', original_description: 'Over temperature protection', category: 'overtemperature', severity: 'critical', recommended_action: 'Allow inverter to cool and verify ventilation clearance.' },
  { manufacturer_id: 'must', code: '03', original_description: 'Battery voltage is too high', category: 'overvoltage', severity: 'critical', recommended_action: 'Verify charge voltage setpoint and BMS high-voltage cutoff.' },
  { manufacturer_id: 'must', code: '04', original_description: 'Battery voltage is too low', category: 'undervoltage', severity: 'critical', recommended_action: 'Recharge battery bank and inspect DC cabling.' },
  { manufacturer_id: 'must', code: '07', original_description: 'Overload time out', category: 'overcurrent', severity: 'critical', recommended_action: 'Shed heavy appliances and check surge loads.' },

  // Felicity Solar
  { manufacturer_id: 'felicity', code: 'F01', original_description: 'Battery overvoltage protection', category: 'battery_fault', severity: 'critical', recommended_action: 'Inspect BMS charge voltage limits and MPPT charger settings.' },
  { manufacturer_id: 'felicity', code: 'F02', original_description: 'Battery undervoltage shutdown', category: 'undervoltage', severity: 'critical', recommended_action: 'Check battery SOC and low-voltage disconnect threshold.' },
  { manufacturer_id: 'felicity', code: 'F05', original_description: 'Output short circuit or overload', category: 'overcurrent', severity: 'critical', recommended_action: 'Isolate AC output circuits and inspect for wiring short.' },
  { manufacturer_id: 'felicity', code: 'F08', original_description: 'Internal temperature too high', category: 'overtemperature', severity: 'critical', recommended_action: 'Check fan operation and ambient heat.' },
  { manufacturer_id: 'felicity', code: 'F52', original_description: 'BMS communication timeout', category: 'bms_fault', severity: 'warning', recommended_action: 'Check Felicity LiFePO4 BMS RS485/CAN dip switches and cable.' },

  // SRNE
  { manufacturer_id: 'srne', code: 'E01', original_description: 'Battery undervoltage alarm', category: 'undervoltage', severity: 'warning', recommended_action: 'Verify battery SOC and charging source availability.' },
  { manufacturer_id: 'srne', code: 'E04', original_description: 'Battery over-discharge protection shutdown', category: 'protection_shutdown', severity: 'critical', recommended_action: 'Allow PV or grid recharge before re-enabling AC load.' },
  { manufacturer_id: 'srne', code: 'E07', original_description: 'PV input overvoltage', category: 'pv_input_fault', severity: 'critical', recommended_action: 'Verify PV array series voltage against inverter rating.' },
  { manufacturer_id: 'srne', code: 'E14', original_description: 'Inverter heatsink overtemperature', category: 'overtemperature', severity: 'critical', recommended_action: 'Check fan airflow and ambient enclosure temperature.' },
  { manufacturer_id: 'srne', code: 'E20', original_description: 'BMS communication fault', category: 'bms_fault', severity: 'warning', recommended_action: 'Verify RS485/CAN BMS link and protocol ID.' },

  // SAKO Solar
  { manufacturer_id: 'sako', code: '02', original_description: 'Over temperature shutdown', category: 'overtemperature', severity: 'critical', recommended_action: 'Inspect fans and reduce ambient enclosure heat.' },
  { manufacturer_id: 'sako', code: '05', original_description: 'Output short circuited', category: 'overcurrent', severity: 'critical', recommended_action: 'Disconnect AC output breaker and inspect downstream wiring.' },
  { manufacturer_id: 'sako', code: '07', original_description: 'Overload time out', category: 'protection_shutdown', severity: 'critical', recommended_action: 'Reduce connected AC load below rated capacity.' },

  // Sunpolo
  { manufacturer_id: 'sunpolo', code: '04', original_description: 'Battery voltage low warning/shutdown', category: 'battery_fault', severity: 'critical', recommended_action: 'Check battery bank voltage and load draw.' },
  { manufacturer_id: 'sunpolo', code: '08', original_description: 'Bus voltage is too high', category: 'overvoltage', severity: 'critical', recommended_action: 'Inspect PV string Voc and internal DC bus.' },
  { manufacturer_id: 'sunpolo', code: '51', original_description: 'Over current or surge protection', category: 'overcurrent', severity: 'critical', recommended_action: 'Inspect inductive loads and output breaker.' },

  // Lithtech
  { manufacturer_id: 'lithtech', code: 'BMS_COMM', original_description: 'Lithtech BMS communication loss', category: 'bms_fault', severity: 'warning', recommended_action: 'Verify CAN/RS485 cable and master battery DIP address.' },
  { manufacturer_id: 'lithtech', code: 'CELL_OVP', original_description: 'LiFePO4 cell overvoltage protection', category: 'overvoltage', severity: 'critical', recommended_action: 'Verify absorption/bulk charge voltage ceiling <= 53.5V.' },
  { manufacturer_id: 'lithtech', code: 'TEMP_HIGH', original_description: 'ESS thermal protection triggered', category: 'overtemperature', severity: 'critical', recommended_action: 'Verify cabinet ventilation and ambient temperature.' },

  // Think Power
  { manufacturer_id: 'thinkpower', code: 'TP_GRID_OV', original_description: 'Grid overvoltage protection', category: 'grid_fault', severity: 'warning', recommended_action: 'Measure AC grid voltage and check regional grid settings.' },
  { manufacturer_id: 'thinkpower', code: 'TP_ISO', original_description: 'PV insulation impedance fault', category: 'insulation_fault', severity: 'critical', recommended_action: 'Test PV strings for earth leakage before restarting.' },
  { manufacturer_id: 'thinkpower', code: 'TP_OVERTEMP', original_description: 'Inverter thermal derating/shutdown', category: 'overtemperature', severity: 'critical', recommended_action: 'Inspect airflow and cooling fans.' },
];

export function registerCustomFaultDefinition(entry: FaultDictionaryEntry): void {
  const idx = FAULT_DICTIONARY.findIndex(
    (d) => d.manufacturer_id === entry.manufacturer_id && d.code.toUpperCase() === entry.code.toUpperCase()
  );
  if (idx >= 0) {
    FAULT_DICTIONARY[idx] = entry;
  } else {
    FAULT_DICTIONARY.push(entry);
  }
}

export function listFaultDictionary(manufacturerId?: ManufacturerId): FaultDictionaryEntry[] {
  if (!manufacturerId) return [...FAULT_DICTIONARY];
  return FAULT_DICTIONARY.filter((d) => d.manufacturer_id === manufacturerId);
}

export function interpretManufacturerFault(
  manufacturerId: ManufacturerId,
  rawFaultCode: string,
  rawDescription?: string | null
): InterpretedFault {
  const code = String(rawFaultCode || '').trim();
  const normalizedCode = code.toUpperCase();
  const match = FAULT_DICTIONARY.find(
    (d) => d.manufacturer_id === manufacturerId && d.code.toUpperCase() === normalizedCode
  );

  if (match) {
    return {
      manufacturer_id: manufacturerId,
      manufacturer_fault_code: code,
      original_description: rawDescription?.trim() || match.original_description,
      normalized_category: match.category,
      interpreted: true,
      severity: match.severity,
      recommended_action: match.recommended_action,
    };
  }

  // Requirement Section 9: Do NOT treat an unknown fault code as a successfully interpreted fault
  return {
    manufacturer_id: manufacturerId,
    manufacturer_fault_code: code,
    original_description: rawDescription?.trim() || `Unmapped ${manufacturerId} fault code "${code}"`,
    normalized_category: 'unknown_unmapped',
    interpreted: false,
    severity: 'warning',
    recommended_action:
      'Consult the exact inverter model manual for this manufacturer fault code and add it to the LYRA fault dictionary once verified.',
  };
}

export function recordNormalizedFaultEvent(params: {
  tenantId: string;
  installationId: string;
  inverterAssetId?: string | null;
  integrationId?: string | null;
  manufacturerId: ManufacturerId;
  faultCode: string;
  rawDescription?: string | null;
  occurredAt?: string;
}): { id: string; interpretedFault: InterpretedFault; isNew: boolean } {
  const interpreted = interpretManufacturerFault(params.manufacturerId, params.faultCode, params.rawDescription);
  const ts = params.occurredAt || new Date().toISOString();

  const existing = db
    .prepare(
      `SELECT id, occurrence_count FROM normalized_fault_events
       WHERE tenant_id = ? AND installation_id = ? AND manufacturer_id = ?
         AND manufacturer_fault_code = ? AND current_status = 'active'
       LIMIT 1`
    )
    .get(params.tenantId, params.installationId, params.manufacturerId, interpreted.manufacturer_fault_code) as
    | { id: string; occurrence_count: number }
    | undefined;

  if (existing) {
    db.prepare(
      `UPDATE normalized_fault_events
       SET last_occurrence = ?, occurrence_count = occurrence_count + 1
       WHERE id = ?`
    ).run(ts, existing.id);
    return { id: existing.id, interpretedFault: interpreted, isNew: false };
  }

  const id = `flt_${crypto.randomUUID().slice(0, 10)}`;
  db.prepare(
    `INSERT INTO normalized_fault_events (
      id, tenant_id, installation_id, inverter_asset_id, integration_id, manufacturer_id,
      manufacturer_fault_code, original_description, normalized_category, interpreted,
      severity, recommended_action, first_occurrence, last_occurrence, occurrence_count,
      current_status, resolution_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', 'open')`
  ).run(
    id,
    params.tenantId,
    params.installationId,
    params.inverterAssetId ?? null,
    params.integrationId ?? null,
    params.manufacturerId,
    interpreted.manufacturer_fault_code,
    interpreted.original_description,
    interpreted.normalized_category,
    interpreted.interpreted ? 1 : 0,
    interpreted.severity,
    interpreted.recommended_action,
    ts,
    ts
  );

  return { id, interpretedFault: interpreted, isNew: true };
}

export function resolveNormalizedFaultEvent(params: {
  tenantId: string;
  faultId: string;
  actorUserId: string;
  actorRole: UserRole;
  resolutionStatus: 'acknowledged' | 'resolved' | 'false_positive';
}): boolean {
  const existing = db
    .prepare('SELECT id, manufacturer_id, manufacturer_fault_code FROM normalized_fault_events WHERE id = ? AND tenant_id = ?')
    .get(params.faultId, params.tenantId) as
    | { id: string; manufacturer_id: string; manufacturer_fault_code: string }
    | undefined;
  if (!existing) return false;

  const now = new Date().toISOString();
  const nextCurrentStatus = params.resolutionStatus === 'acknowledged' ? 'acknowledged' : 'resolved';
  db.prepare(
    `UPDATE normalized_fault_events
     SET current_status = ?, resolution_status = ?, resolved_by = ?, resolved_at = ?
     WHERE id = ?`
  ).run(nextCurrentStatus, params.resolutionStatus, params.actorUserId, now, existing.id);

  recordAuditEvent({
    tenant_id: params.tenantId,
    actor_user_id: params.actorUserId,
    actor_role: params.actorRole,
    action: 'NORMALIZED_FAULT_UPDATED',
    resource_type: 'normalized_fault_event',
    resource_id: existing.id,
    details: {
      manufacturer_id: existing.manufacturer_id,
      fault_code: existing.manufacturer_fault_code,
      resolution_status: params.resolutionStatus,
    },
  });
  return true;
}
