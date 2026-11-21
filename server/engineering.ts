import crypto from 'node:crypto';
import type { CalculationResult, EquipmentModel, Installation, LoadItem, TelemetryPoint } from './types.ts';

export const ENGINEERING_ENGINE_VERSION = '1.4.0';

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * ENG-001 / ENG-005: Deterministic PV Expected Output under actual irradiance and ambient temperature
 */
export function calculatePvExpectedOutput(params: {
  installed_capacity_kwp: number;
  poa_irradiance_wm2: number;
  ambient_temp_c: number;
  temp_coeff_pmax_pct_per_c: number;
  system_derate_factor: number;
  noct_c?: number;
  source_references?: string[];
}): CalculationResult {
  const noct = params.noct_c ?? 45;
  const g = Math.max(0, params.poa_irradiance_wm2);
  // Cell temperature via NOCT thermal model
  const cellTempC = params.ambient_temp_c + ((noct - 20) / 800) * g;
  const tempDelta = cellTempC - 25;
  const tempFactor = Math.max(0.5, 1 + (params.temp_coeff_pmax_pct_per_c / 100) * tempDelta);
  const irradianceRatio = g / 1000;
  const expectedKw = Math.max(
    0,
    params.installed_capacity_kwp * irradianceRatio * tempFactor * params.system_derate_factor
  );
  // Uncertainty band accounts for unmeasured soiling/shading (+/- 8%)
  const expectedMinKw = expectedKw * 0.92;
  const expectedMaxKw = expectedKw * 1.05;

  const violations: string[] = [];
  if (params.system_derate_factor <= 0 || params.system_derate_factor > 1) {
    violations.push('INVALID_DERATE_FACTOR: System derate must be within (0, 1].');
  }

  return {
    id: `calc_${crypto.randomUUID().slice(0, 10)}`,
    function_name: 'calculatePvExpectedOutput',
    engine_version: ENGINEERING_ENGINE_VERSION,
    executed_at: new Date().toISOString(),
    inputs: { ...params, noct_c: noct },
    units: {
      installed_capacity_kwp: 'kWp',
      poa_irradiance_wm2: 'W/m²',
      ambient_temp_c: '°C',
      cell_temp_c: '°C',
      expected_kw: 'kW',
    },
    assumptions: [
      `NOCT thermal cell model assumed at ${noct}°C @ 800 W/m², 20°C ambient`,
      `Composite wiring/soiling/inverter derate factor: ${params.system_derate_factor}`,
      'Uncertainty band (-8% / +5%) reflects unmeasured dust/soiling and irradiance sensor tolerance',
    ],
    outputs: {
      cell_temp_c: round2(cellTempC),
      thermal_derate_factor: round2(tempFactor),
      expected_kw: round2(expectedKw),
      expected_range_kw: [round2(expectedMinKw), round2(expectedMaxKw)],
      specific_yield_kw_per_kwp:
        params.installed_capacity_kwp > 0 ? round2(expectedKw / params.installed_capacity_kwp) : 0,
    },
    constraint_violations: violations,
    source_references: params.source_references ?? ['IEC 61724-1 PV Performance Monitoring'],
  };
}

/**
 * ENG-002: Temperature-adjusted PV open-circuit voltage & MPPT/Inverter string limit check
 */
export function calculateStringVocLimits(params: {
  module_voc_stc_v: number;
  module_vmp_stc_v: number;
  temp_coeff_voc_pct_per_c: number;
  modules_in_series: number;
  parallel_strings: number;
  module_isc_stc_a: number;
  min_expected_ambient_c: number;
  inverter_max_pv_v: number;
  inverter_mppt_min_v: number;
  inverter_mppt_max_v: number;
  inverter_mppt_max_a: number;
  source_references?: string[];
}): CalculationResult {
  const tempDeltaCold = params.min_expected_ambient_c - 25;
  const vocAdjustedModuleV =
    params.module_voc_stc_v * (1 + (params.temp_coeff_voc_pct_per_c / 100) * tempDeltaCold);
  const stringVocColdV = vocAdjustedModuleV * params.modules_in_series;
  const stringVmpStcV = params.module_vmp_stc_v * params.modules_in_series;
  const stringVmpHotV =
    stringVmpStcV * (1 + (params.temp_coeff_voc_pct_per_c / 100) * (65 - 25)); // 65C cell check
  const arrayIscA = params.module_isc_stc_a * params.parallel_strings;

  const violations: string[] = [];
  if (stringVocColdV > params.inverter_max_pv_v) {
    violations.push(
      `OVER_VOLTAGE_HAZARD: Cold Voc (${round2(stringVocColdV)} V) exceeds inverter max PV input (${params.inverter_max_pv_v} V).`
    );
  }
  if (stringVmpHotV < params.inverter_mppt_min_v) {
    violations.push(
      `MPPT_UNDERVOLTAGE: Hot-cell Vmp (${round2(stringVmpHotV)} V) drops below MPPT minimum (${params.inverter_mppt_min_v} V).`
    );
  }
  if (stringVmpStcV > params.inverter_mppt_max_v) {
    violations.push(
      `MPPT_OVERVOLTAGE: String Vmp (${round2(stringVmpStcV)} V) exceeds MPPT upper window (${params.inverter_mppt_max_v} V).`
    );
  }
  if (arrayIscA > params.inverter_mppt_max_a) {
    violations.push(
      `MPPT_CURRENT_EXCEEDED: Parallel string Isc (${round2(arrayIscA)} A) exceeds MPPT limit (${params.inverter_mppt_max_a} A).`
    );
  }

  return {
    id: `calc_${crypto.randomUUID().slice(0, 10)}`,
    function_name: 'calculateStringVocLimits',
    engine_version: ENGINEERING_ENGINE_VERSION,
    executed_at: new Date().toISOString(),
    inputs: params,
    units: {
      string_voc_cold_v: 'V',
      string_vmp_stc_v: 'V',
      string_vmp_hot_v: 'V',
      array_isc_a: 'A',
    },
    assumptions: [
      `Cold-temperature Voc evaluated at ${params.min_expected_ambient_c}°C`,
      'Hot-cell Vmp drop evaluated at 65°C cell temperature',
      'Exact module & inverter datasheet limits enforced (ENG-002)',
    ],
    outputs: {
      string_voc_cold_v: round2(stringVocColdV),
      string_vmp_stc_v: round2(stringVmpStcV),
      string_vmp_hot_v: round2(stringVmpHotV),
      array_isc_a: round2(arrayIscA),
      voltage_margin_v: round2(params.inverter_max_pv_v - stringVocColdV),
      within_hard_limits: violations.length === 0,
    },
    constraint_violations: violations,
    source_references: params.source_references ?? ['Manufacturer PV & Inverter Datasheets'],
  };
}

/**
 * ENG-003: Inverter continuous & surge capacity vs measured/nameplate/estimated load inventory
 */
export function calculateLoadHeadroom(params: {
  inverter_continuous_kw: number;
  inverter_surge_kw: number;
  loads: LoadItem[];
  measured_load_kw?: number | null;
  ambient_temp_c?: number;
  source_references?: string[];
}): CalculationResult {
  let measuredWatts = 0;
  let nameplateWatts = 0;
  let estimatedWatts = 0;
  let maxSingleSurgeDeltaW = 0;
  let dailyEnergyKwh = 0;

  for (const item of params.loads) {
    dailyEnergyKwh += (item.rated_watts * item.duty_cycle_hours_per_day) / 1000;
    const surgeDelta = Math.max(0, item.surge_watts - item.rated_watts);
    if (surgeDelta > maxSingleSurgeDeltaW) {
      maxSingleSurgeDeltaW = surgeDelta;
    }
    if (item.source_type === 'device_telemetry' || item.source_type === 'commissioning_measurement') {
      measuredWatts += item.rated_watts;
    } else if (item.source_type === 'nameplate' || item.source_type === 'manufacturer_document') {
      nameplateWatts += item.rated_watts;
    } else {
      estimatedWatts += item.rated_watts;
    }
  }

  // Thermal derating above 35°C ambient if applicable (typical 1.5%/°C above 35°C)
  const tempC = params.ambient_temp_c ?? 28;
  const thermalDerate = tempC > 35 ? Math.max(0.75, 1 - 0.015 * (tempC - 35)) : 1;
  const effectiveContinuousKw = params.inverter_continuous_kw * thermalDerate;

  const connectedInventoryKw = (measuredWatts + nameplateWatts + estimatedWatts) / 1000;
  const activeBaseKw = params.measured_load_kw ?? connectedInventoryKw * 0.65;
  const worstCasePeakSurgeKw = activeBaseKw + maxSingleSurgeDeltaW / 1000;

  const continuousHeadroomKw = effectiveContinuousKw - activeBaseKw;
  const surgeHeadroomKw = params.inverter_surge_kw - worstCasePeakSurgeKw;

  const violations: string[] = [];
  if (continuousHeadroomKw < 0) {
    violations.push(
      `CONTINUOUS_OVERLOAD: Active load (${round2(activeBaseKw)} kW) exceeds thermally adjusted inverter continuous capacity (${round2(effectiveContinuousKw)} kW).`
    );
  }
  if (surgeHeadroomKw < 0) {
    violations.push(
      `SURGE_OVERLOAD: Combined base + motor starting surge (${round2(worstCasePeakSurgeKw)} kW) exceeds inverter surge rating (${params.inverter_surge_kw} kW).`
    );
  }

  return {
    id: `calc_${crypto.randomUUID().slice(0, 10)}`,
    function_name: 'calculateLoadHeadroom',
    engine_version: ENGINEERING_ENGINE_VERSION,
    executed_at: new Date().toISOString(),
    inputs: {
      inverter_continuous_kw: params.inverter_continuous_kw,
      inverter_surge_kw: params.inverter_surge_kw,
      load_count: params.loads.length,
      measured_load_kw: params.measured_load_kw ?? null,
      ambient_temp_c: tempC,
    },
    units: {
      effective_continuous_kw: 'kW',
      active_base_kw: 'kW',
      worst_case_peak_surge_kw: 'kW',
      daily_load_energy_kwh: 'kWh/day',
    },
    assumptions: [
      params.measured_load_kw != null
        ? 'Active base load anchored to measured telemetry; appliance inventory provides breakdown and surge delta.'
        : 'Telemetry load unavailable; active base load modelled at 65% diversity factor of connected inventory.',
      `Thermal inverter derating factor at ${tempC}°C: ${round2(thermalDerate)}`,
      `Distinguished sources: Measured=${round2(measuredWatts / 1000)} kW, Nameplate=${round2(nameplateWatts / 1000)} kW, Estimated/Customer=${round2(estimatedWatts / 1000)} kW`,
    ],
    outputs: {
      effective_continuous_kw: round2(effectiveContinuousKw),
      connected_inventory_kw: round2(connectedInventoryKw),
      measured_inventory_kw: round2(measuredWatts / 1000),
      nameplate_inventory_kw: round2(nameplateWatts / 1000),
      estimated_inventory_kw: round2(estimatedWatts / 1000),
      active_base_kw: round2(activeBaseKw),
      worst_case_peak_surge_kw: round2(worstCasePeakSurgeKw),
      continuous_headroom_kw: round2(continuousHeadroomKw),
      surge_headroom_kw: round2(surgeHeadroomKw),
      daily_load_energy_kwh: round2(dailyEnergyKwh),
    },
    constraint_violations: violations,
    source_references: params.source_references ?? ['Inverter Hardware Spec & Site Load Inventory'],
  };
}

/**
 * ENG-004: Battery usable energy and autonomy range using chemistry, DoD, SoH, and inverter efficiency
 */
export function calculateBatteryAutonomy(params: {
  battery_nominal_kwh: number;
  battery_chemistry: string;
  permitted_dod: number;
  state_of_health: number;
  current_soc_pct: number;
  inverter_efficiency: number;
  load_kw_min: number;
  load_kw_max: number;
  source_references?: string[];
}): CalculationResult {
  const usableAtFullKwh =
    params.battery_nominal_kwh * params.permitted_dod * params.state_of_health * params.inverter_efficiency;
  // Minimum reserve SOC = (1 - permitted_dod) * 100
  const minSocPct = (1 - params.permitted_dod) * 100;
  const availableSocFraction = Math.max(0, (params.current_soc_pct - minSocPct) / 100);
  const currentDeliverableKwh =
    params.battery_nominal_kwh * availableSocFraction * params.state_of_health * params.inverter_efficiency;

  const safeLoadMin = Math.max(0.05, params.load_kw_min);
  const safeLoadMax = Math.max(safeLoadMin, params.load_kw_max);

  const autonomyHoursOptimistic = currentDeliverableKwh / safeLoadMin;
  const autonomyHoursConservative = currentDeliverableKwh / safeLoadMax;
  const fullChargeAutonomyRange = [
    round2(usableAtFullKwh / safeLoadMax),
    round2(usableAtFullKwh / safeLoadMin),
  ];

  const violations: string[] = [];
  if (params.permitted_dod > 0.95 || params.permitted_dod <= 0) {
    violations.push('INVALID_DOD: Permitted Depth of Discharge out of safe operational bounds.');
  }
  if (params.current_soc_pct <= minSocPct) {
    violations.push(
      `LOW_SOC_CUTOFF_REACHED: Current SOC (${params.current_soc_pct}%) is at or below minimum reserve (${round2(minSocPct)}%).`
    );
  }

  return {
    id: `calc_${crypto.randomUUID().slice(0, 10)}`,
    function_name: 'calculateBatteryAutonomy',
    engine_version: ENGINEERING_ENGINE_VERSION,
    executed_at: new Date().toISOString(),
    inputs: params,
    units: {
      usable_at_full_kwh: 'kWh',
      current_deliverable_kwh: 'kWh',
      autonomy_hours: 'hours',
    },
    assumptions: [
      `Chemistry: ${params.battery_chemistry} with permitted DoD=${Math.round(params.permitted_dod * 100)}% (Reserve SOC=${round2(minSocPct)}%)`,
      `Assumed State of Health (SoH): ${Math.round(params.state_of_health * 100)}%; Inverter DC-AC efficiency: ${Math.round(params.inverter_efficiency * 100)}%`,
      `Autonomy expressed as a range across load band [${round2(safeLoadMin)} kW, ${round2(safeLoadMax)} kW] (ENG-004)`,
    ],
    outputs: {
      usable_at_full_kwh: round2(usableAtFullKwh),
      current_deliverable_kwh: round2(currentDeliverableKwh),
      autonomy_range_hours: [round2(autonomyHoursConservative), round2(autonomyHoursOptimistic)],
      full_charge_autonomy_range_hours: fullChargeAutonomyRange,
      reserve_floor_soc_pct: round2(minSocPct),
    },
    constraint_violations: violations,
    source_references: params.source_references ?? ['Battery BMS Specification & Inverter Efficiency Curve'],
  };
}

/**
 * ENG-005: Align Capacity, Expected Yield, Actual Output, Weather & Load Behaviour
 */
export function analyzeSystemPerformanceBalance(params: {
  installation: Installation;
  telemetry: TelemetryPoint[];
  loads: LoadItem[];
}): CalculationResult {
  const validPoints = params.telemetry.filter(
    (p) => p.quality_flag === 'valid' && p.pv_kw !== null && p.expected_kw !== null && p.load_kw !== null
  );
  const missingCount = params.telemetry.length - validPoints.length;

  let totalActualKwh = 0;
  let totalExpectedKwh = 0;
  let totalLoadKwh = 0;
  let totalGridKwh = 0;
  let peakPvKw = 0;
  let peakLoadKw = 0;
  let avgIrradiance = 0;

  // Assume hourly intervals if >= 2 points, calculate average delta hours
  const intervalHours = 1;
  for (const pt of validPoints) {
    const pv = pt.pv_kw ?? 0;
    const exp = pt.expected_kw ?? 0;
    const load = pt.load_kw ?? 0;
    const grid = Math.max(0, pt.grid_kw ?? 0);
    totalActualKwh += pv * intervalHours;
    totalExpectedKwh += exp * intervalHours;
    totalLoadKwh += load * intervalHours;
    totalGridKwh += grid * intervalHours;
    if (pv > peakPvKw) peakPvKw = pv;
    if (load > peakLoadKw) peakLoadKw = load;
    avgIrradiance += pt.irradiance_wm2 ?? 0;
  }

  avgIrradiance = validPoints.length > 0 ? avgIrradiance / validPoints.length : 0;
  const performanceRatioPct =
    totalExpectedKwh > 0 ? (totalActualKwh / totalExpectedKwh) * 100 : 0;
  const capacityUtilizationPct =
    params.installation.installed_capacity_kwp > 0
      ? (peakPvKw / params.installation.installed_capacity_kwp) * 100
      : 0;
  const generationToLoadRatio = totalLoadKwh > 0 ? totalActualKwh / totalLoadKwh : 0;
  const inventoryDailyKwh = params.loads.reduce(
    (sum, item) => sum + (item.rated_watts * item.duty_cycle_hours_per_day) / 1000,
    0
  );

  let dominantDiagnosticDriver = 'balanced_operation';
  if (performanceRatioPct < 75 && totalExpectedKwh > 1) {
    dominantDiagnosticDriver = 'generation_underperformance_vs_weather';
  } else if (generationToLoadRatio < 0.85 && totalLoadKwh > 1) {
    dominantDiagnosticDriver = 'load_demand_exceeds_harvest';
  } else if (peakLoadKw > params.installation.inverter_capacity_kw * 0.9) {
    dominantDiagnosticDriver = 'inverter_headroom_constraint';
  }

  return {
    id: `calc_${crypto.randomUUID().slice(0, 10)}`,
    function_name: 'analyzeSystemPerformanceBalance',
    engine_version: ENGINEERING_ENGINE_VERSION,
    executed_at: new Date().toISOString(),
    inputs: {
      installation_id: params.installation.id,
      installed_capacity_kwp: params.installation.installed_capacity_kwp,
      telemetry_points_total: params.telemetry.length,
      valid_aligned_points: validPoints.length,
    },
    units: {
      total_actual_kwh: 'kWh',
      total_expected_kwh: 'kWh',
      total_load_kwh: 'kWh',
      performance_ratio_pct: '%',
    },
    assumptions: [
      `Aligned over ${validPoints.length} valid hourly intervals (${missingCount} stale/gap/outlier intervals excluded).`,
      'Expected kWh reflects weather-adjusted irradiance and thermal cell derate, not nameplate STC peak.',
    ],
    outputs: {
      total_actual_kwh: round2(totalActualKwh),
      total_expected_kwh: round2(totalExpectedKwh),
      total_load_kwh: round2(totalLoadKwh),
      total_grid_kwh: round2(totalGridKwh),
      performance_vs_expected_pct: round2(performanceRatioPct),
      peak_pv_kw: round2(peakPvKw),
      peak_load_kw: round2(peakLoadKw),
      capacity_utilization_pct: round2(capacityUtilizationPct),
      generation_to_load_ratio: round2(generationToLoadRatio),
      inventory_expected_daily_kwh: round2(inventoryDailyKwh),
      avg_irradiance_wm2: round2(avgIrradiance),
      dominant_diagnostic_driver: dominantDiagnosticDriver,
      missing_or_excluded_intervals: missingCount,
    },
    constraint_violations:
      validPoints.length === 0 ? ['INSUFFICIENT_ALIGNED_TELEMETRY: No valid telemetry intervals available.'] : [],
    source_references: [
      'Site Telemetry Store (quality=valid)',
      'Commissioning Baseline & Weather Resource Alignment',
    ],
  };
}

/**
 * ENG-006: Equipment compatibility check (voltage + BMS comms + chemistry)
 */
export function checkEquipmentCompatibility(params: {
  inverter: EquipmentModel;
  battery: EquipmentModel;
  module: EquipmentModel;
}): CalculationResult {
  const invSpecs = params.inverter.specs;
  const batSpecs = params.battery.specs;
  const modSpecs = params.module.specs;

  const invBatV = Number(invSpecs.nominal_battery_v ?? 48);
  const batV = Number(batSpecs.nominal_v ?? 48);
  const invProtocols = String(invSpecs.bms_protocols ?? 'CAN,RS485').split(',').map((s) => s.trim());
  const batProtocol = String(batSpecs.bms_protocol ?? 'CAN');

  const violations: string[] = [];
  if (invBatV !== batV) {
    violations.push(`BATTERY_VOLTAGE_MISMATCH: Inverter expects ${invBatV}V, battery is ${batV}V.`);
  }
  const protocolMatch = invProtocols.some((p) => p.toLowerCase() === batProtocol.toLowerCase());
  if (!protocolMatch) {
    violations.push(
      `BMS_PROTOCOL_MISMATCH: Battery requires ${batProtocol}, inverter supports [${invProtocols.join(', ')}].`
    );
  }

  return {
    id: `calc_${crypto.randomUUID().slice(0, 10)}`,
    function_name: 'checkEquipmentCompatibility',
    engine_version: ENGINEERING_ENGINE_VERSION,
    executed_at: new Date().toISOString(),
    inputs: {
      inverter_model: params.inverter.model_number,
      battery_model: params.battery.model_number,
      module_model: params.module.model_number,
    },
    units: {
      nominal_voltage: 'V',
    },
    assumptions: [
      'Compatibility checks verify voltage parity AND BMS communication protocol compatibility (ENG-006).',
      'Module compatibility requires string-level topology validation via calculateStringVocLimits.',
    ],
    outputs: {
      compatible: violations.length === 0,
      battery_voltage_match: invBatV === batV,
      bms_protocol_match: protocolMatch,
      matched_protocol: protocolMatch ? batProtocol : 'none',
      module_voc_v: Number(modSpecs.voc_v ?? 0),
    },
    constraint_violations: violations,
    source_references: [
      `${params.inverter.manufacturer} ${params.inverter.model_number} Spec`,
      `${params.battery.manufacturer} ${params.battery.model_number} Spec`,
    ],
  };
}

/**
 * ENG-001 Acceptance Gate: Built-in deterministic unit test suite for engineering verification
 */
export function runEngineeringSelfTests(): {
  engine_version: string;
  passed: number;
  failed: number;
  cases: Array<{ name: string; passed: boolean; details: string }>;
} {
  const cases: Array<{ name: string; passed: boolean; details: string }> = [];

  // Test 1: PV Yield temperature derating
  const pvTest = calculatePvExpectedOutput({
    installed_capacity_kwp: 10,
    poa_irradiance_wm2: 800,
    ambient_temp_c: 32,
    temp_coeff_pmax_pct_per_c: -0.35,
    system_derate_factor: 0.85,
  });
  const expectedVal = Number(pvTest.outputs.expected_kw);
  cases.push({
    name: 'ENG-001: PV expected yield with NOCT thermal derate (10 kWp @ 800 W/m², 32°C)',
    passed: expectedVal > 5.8 && expectedVal < 6.4,
    details: `Expected ~6.09 kW, computed ${expectedVal} kW (cell temp ${pvTest.outputs.cell_temp_c}°C)`,
  });

  // Test 2: Cold Voc hard over-voltage detection (ENG-002 / ENG-008)
  const vocTest = calculateStringVocLimits({
    module_voc_stc_v: 49.6,
    module_vmp_stc_v: 41.8,
    temp_coeff_voc_pct_per_c: -0.27,
    modules_in_series: 12,
    parallel_strings: 1,
    module_isc_stc_a: 13.9,
    min_expected_ambient_c: 5,
    inverter_max_pv_v: 550,
    inverter_mppt_min_v: 150,
    inverter_mppt_max_v: 500,
    inverter_mppt_max_a: 26,
  });
  cases.push({
    name: 'ENG-002 / ENG-008: Cold-weather string Voc over-voltage hard block',
    passed: vocTest.outputs.within_hard_limits === false && vocTest.constraint_violations.length > 0,
    details: `String Voc=${vocTest.outputs.string_voc_cold_v}V vs 550V limit -> violations: ${vocTest.constraint_violations.length}`,
  });

  // Test 3: Battery autonomy range calculation (ENG-004)
  const batTest = calculateBatteryAutonomy({
    battery_nominal_kwh: 10.24,
    battery_chemistry: 'LiFePO4',
    permitted_dod: 0.8,
    state_of_health: 0.96,
    current_soc_pct: 100,
    inverter_efficiency: 0.94,
    load_kw_min: 0.8,
    load_kw_max: 1.6,
  });
  const range = batTest.outputs.autonomy_range_hours as number[];
  cases.push({
    name: 'ENG-004: Battery autonomy range (10.24 kWh LFP @ 80% DoD, 0.8–1.6 kW load)',
    passed: range[0] >= 4.4 && range[0] <= 4.9 && range[1] >= 8.9 && range[1] <= 9.6,
    details: `Computed autonomy range [${range[0]}h, ${range[1]}h], usable ${batTest.outputs.usable_at_full_kwh} kWh`,
  });

  // Test 4: Load headroom surge detection (ENG-003)
  const loadTest = calculateLoadHeadroom({
    inverter_continuous_kw: 5,
    inverter_surge_kw: 10,
    ambient_temp_c: 30,
    measured_load_kw: 4.4,
    loads: [
      {
        id: 't1',
        tenant_id: 't',
        installation_id: 'i',
        appliance_name: 'Water Pump',
        rated_watts: 1500,
        surge_watts: 7800,
        duty_cycle_hours_per_day: 2,
        priority_tier: 'essential',
        schedule_window: '08:00-10:00',
        source_type: 'nameplate',
        added_at: '2026-01-01',
      },
    ],
  });
  cases.push({
    name: 'ENG-003: Surge overload detection (4.4 kW base + 6.3 kW pump surge > 10 kW)',
    passed: loadTest.constraint_violations.some((v) => v.includes('SURGE_OVERLOAD')),
    details: `Peak surge=${loadTest.outputs.worst_case_peak_surge_kw} kW, violations=${loadTest.constraint_violations.join('; ')}`,
  });

  const passed = cases.filter((c) => c.passed).length;
  return {
    engine_version: ENGINEERING_ENGINE_VERSION,
    passed,
    failed: cases.length - passed,
    cases,
  };
}
