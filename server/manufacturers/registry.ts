import { db } from '../db.ts';
import type { AdapterType, ManufacturerId } from '../types.ts';

export type ControlCapabilityTier =
  | 'monitoring_only'
  | 'read_only_local'
  | 'cloud_control'
  | 'authorized_local_control'
  | 'verified_remote_control';

export type ManufacturerIntegrationStatus =
  | 'fully_implemented'
  | 'partially_implemented'
  | 'monitoring_only'
  | 'requires_credentials'
  | 'requires_hardware'
  | 'blocked_no_official_api';

export interface ManufacturerModelSpec {
  model_number: string;
  product_family: string;
  rated_capacity_kw: number;
  phase_config: '1P' | '3P' | 'split_phase';
  battery_voltage_v: number | null;
  max_pv_input_v: number;
  default_firmware?: string;
}

export interface ManufacturerCommModuleSpec {
  hardware_model: string;
  hardware_type:
    | 'built_in_wifi'
    | 'wifi_dongle'
    | 'wifi_data_logger'
    | 'ethernet_module'
    | 'manufacturer_gateway'
    | 'gx_device'
    | 'rs485_adapter'
    | 'modbus_tcp_gateway'
    | 'mqtt_gateway'
    | 'cellular_gateway';
  communication_type: 'wifi_cloud' | 'wifi_lan' | 'ethernet' | 'modbus_tcp' | 'modbus_rtu_rs485' | 'mqtt' | 'gx_dbus' | 'cellular';
  requires_vendor_pairing_app: boolean;
  pairing_instructions: string;
}

export interface ManufacturerDefinition {
  id: ManufacturerId;
  name: string;
  primary_adapter_type: AdapterType;
  supported_families: string[];
  supported_models: ManufacturerModelSpec[];
  comm_modules: ManufacturerCommModuleSpec[];
  firmware_notes: string;
  supported_protocols: string[];
  cloud_endpoints: {
    default_base_url: string | null;
    allowed_host_suffixes: string[];
    official_cloud_api_available: boolean;
    docs_reference: string;
  };
  auth_methods: Array<
    'oauth2' | 'api_key' | 'access_token' | 'refresh_token' | 'hmac_signed_app' | 'northbound_credentials' | 'device_local_token'
  >;
  telemetry_capabilities: string[];
  control_capabilities: string[];
  control_tier: ControlCapabilityTier;
  integration_status: ManufacturerIntegrationStatus;
  api_docs_availability: string;
  onboarding_notes: string;
}

/**
 * Authoritative 14-Manufacturer Registry for LYRA (Solar Performance Intelligence).
 * Explicitly distinguishes official documented cloud APIs from local Modbus/MQTT-only ecosystems.
 */
export const DEFAULT_MANUFACTURER_DEFINITIONS: ManufacturerDefinition[] = [
  {
    id: 'deye',
    name: 'DEYE',
    primary_adapter_type: 'deye_cloud',
    supported_families: ['SUN Hybrid LV 1P', 'SUN Hybrid LV 3P', 'SUN Hybrid HV 3P', 'SUN String'],
    supported_models: [
      { model_number: 'SUN-5K-SG04LP1-EU', product_family: 'SUN Hybrid LV 1P', rated_capacity_kw: 5, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 500, default_firmware: 'MAIN 3384-1515' },
      { model_number: 'SUN-8K-SG01LP1-EU', product_family: 'SUN Hybrid LV 1P', rated_capacity_kw: 8, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 500 },
      { model_number: 'SUN-10K-SG04LP3-EU', product_family: 'SUN Hybrid LV 3P', rated_capacity_kw: 10, phase_config: '3P', battery_voltage_v: 48, max_pv_input_v: 800 },
      { model_number: 'SUN-12K-SG04LP3-EU', product_family: 'SUN Hybrid LV 3P', rated_capacity_kw: 12, phase_config: '3P', battery_voltage_v: 48, max_pv_input_v: 800 },
    ],
    comm_modules: [
      { hardware_model: 'LSW-3 Wi-Fi Logger', hardware_type: 'wifi_data_logger', communication_type: 'wifi_cloud', requires_vendor_pairing_app: true, pairing_instructions: 'Pair logger to site Wi-Fi via Deye Cloud / Solarman Business AP mode, then register logger SN in LYRA.' },
      { hardware_model: 'LSW-5 Wi-Fi Stick', hardware_type: 'wifi_dongle', communication_type: 'wifi_cloud', requires_vendor_pairing_app: true, pairing_instructions: 'Connect stick to RS232 port, provision Wi-Fi via Deye Cloud app, then link serial number.' },
      { hardware_model: 'RS485 Modbus-to-MQTT Bridge', hardware_type: 'mqtt_gateway', communication_type: 'mqtt', requires_vendor_pairing_app: false, pairing_instructions: 'Connect RS485 BMS/Modbus port (9600 8N1) to EMQX MQTT bridge with device topic ACL.' },
    ],
    firmware_notes: 'Deye Cloud v1.0 /order/customControl requires logger firmware >= LSW3_15_FFFF_1.0.9E for Modbus passthrough.',
    supported_protocols: ['Deye Cloud OpenAPI v1.0', 'Modbus RTU (RS485)', 'Modbus-over-MQTT (EMQX)'],
    cloud_endpoints: {
      default_base_url: 'https://eu1-developer.deyecloud.com',
      allowed_host_suffixes: ['deyecloud.com'],
      official_cloud_api_available: true,
      docs_reference: 'Deye Cloud Developer Portal OpenAPI v1.0',
    },
    auth_methods: ['oauth2', 'access_token', 'device_local_token'],
    telemetry_capabilities: ['pv_dc', 'ac_output', 'grid_io', 'battery_bms', 'daily_total_energy', 'temperature', 'fault_codes'],
    control_capabilities: ['grid_charge_reserve_soc_pct', 'max_grid_charge_current_a', 'bulk_charge_voltage_v'],
    control_tier: 'verified_remote_control',
    integration_status: 'fully_implemented',
    api_docs_availability: 'Official Deye Cloud Developer OpenAPI documented (AppId/AppSecret + Bearer token)',
    onboarding_notes: 'Supports Deye Cloud API polling + control and local RS485/MQTT gateway with post-write parameter re-read verification.',
  },
  {
    id: 'victron',
    name: 'Victron Energy',
    primary_adapter_type: 'victron_vrm',
    supported_families: ['MultiPlus-II', 'Quattro', 'EasySolar-II GX', 'RS Smart Solar'],
    supported_models: [
      { model_number: 'MultiPlus-II 48/5000/70-50', product_family: 'MultiPlus-II', rated_capacity_kw: 4.0, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 450 },
      { model_number: 'MultiPlus-II 48/8000/110-100', product_family: 'MultiPlus-II', rated_capacity_kw: 6.4, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 450, default_firmware: 'VE.Bus v508' },
      { model_number: 'Quattro 48/10000/140-100/100', product_family: 'Quattro', rated_capacity_kw: 8.0, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 450 },
    ],
    comm_modules: [
      { hardware_model: 'Cerbo GX / Cerbo-S GX', hardware_type: 'gx_device', communication_type: 'gx_dbus', requires_vendor_pairing_app: true, pairing_instructions: 'Enable VRM Portal & MQTT on LAN/TLS in Venus OS Remote Console, then link VRM Site ID.' },
      { hardware_model: 'Ekrano GX', hardware_type: 'gx_device', communication_type: 'gx_dbus', requires_vendor_pairing_app: true, pairing_instructions: 'Provision Wi-Fi/Ethernet on Ekrano GX touchscreen and authorize VRM Access Token.' },
      { hardware_model: 'GX Modbus TCP / MQTT Bridge', hardware_type: 'modbus_tcp_gateway', communication_type: 'modbus_tcp', requires_vendor_pairing_app: false, pairing_instructions: 'Enable Modbus TCP service (port 502) or MQTT bridge on GX device.' },
    ],
    firmware_notes: 'Venus OS >= v3.10 recommended for VRM v2 diagnostics and Venus OS MQTT/Modbus register stability.',
    supported_protocols: ['Victron VRM API v2', 'Venus OS MQTT', 'Modbus TCP (GX)'],
    cloud_endpoints: {
      default_base_url: 'https://vrmapi.victronenergy.com',
      allowed_host_suffixes: ['victronenergy.com'],
      official_cloud_api_available: true,
      docs_reference: 'Victron Energy VRM API v2 Official Documentation',
    },
    auth_methods: ['access_token', 'device_local_token'],
    telemetry_capabilities: ['pv_dc', 'ac_output', 'grid_io', 'battery_bms', 'daily_total_energy', 'temperature', 'fault_codes'],
    control_capabilities: ['grid_charge_reserve_soc_pct', 'max_grid_charge_current_a', 'bulk_charge_voltage_v'],
    control_tier: 'verified_remote_control',
    integration_status: 'fully_implemented',
    api_docs_availability: 'Official public VRM API v2 documented (X-Authorization: Token)',
    onboarding_notes: 'Supports VRM v2 diagnostics polling, GX MQTT/Modbus telemetry, and capability-gated settings writes with re-read verification.',
  },
  {
    id: 'growatt',
    name: 'Growatt',
    primary_adapter_type: 'growatt_cloud',
    supported_families: ['SPF Off-Grid', 'SPH Hybrid', 'MIN TL-XH', 'MOD TL3-XH', 'WIT Commercial'],
    supported_models: [
      { model_number: 'SPF 5000 ES', product_family: 'SPF Off-Grid', rated_capacity_kw: 5.0, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 450 },
      { model_number: 'SPH 6000TL BL-UP', product_family: 'SPH Hybrid', rated_capacity_kw: 6.0, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 550 },
      { model_number: 'MOD 10KTL3-XH', product_family: 'MOD TL3-XH', rated_capacity_kw: 10.0, phase_config: '3P', battery_voltage_v: 48, max_pv_input_v: 1100 },
    ],
    comm_modules: [
      { hardware_model: 'ShineWiFi-X / ShineWiFi-S', hardware_type: 'wifi_dongle', communication_type: 'wifi_cloud', requires_vendor_pairing_app: true, pairing_instructions: 'Pair ShineWiFi dongle to site Wi-Fi using Growatt ShinePhone app, then enter Growatt OpenAPI token and datalogger SN.' },
      { hardware_model: 'ShineLan-X', hardware_type: 'ethernet_module', communication_type: 'ethernet', requires_vendor_pairing_app: true, pairing_instructions: 'Connect ShineLan-X via RJ45 and associate datalogger serial in ShineServer.' },
      { hardware_model: 'RS485 Modbus-to-MQTT Gateway', hardware_type: 'mqtt_gateway', communication_type: 'mqtt', requires_vendor_pairing_app: false, pairing_instructions: 'Attach RS485 Modbus RTU (Growatt v1.24 register map) to local MQTT gateway.' },
    ],
    firmware_notes: 'Growatt OpenAPI v1 requires an authorized developer/installer OpenAPI token; local Modbus follows Growatt RTU Protocol v1.24.',
    supported_protocols: ['Growatt OpenAPI v1 (ShineServer)', 'Modbus RTU (RS485)', 'Modbus-over-MQTT'],
    cloud_endpoints: {
      default_base_url: 'https://openapi.growatt.com',
      allowed_host_suffixes: ['growatt.com'],
      official_cloud_api_available: true,
      docs_reference: 'Growatt Official OpenAPI v1 Specification',
    },
    auth_methods: ['api_key', 'access_token', 'device_local_token'],
    telemetry_capabilities: ['pv_dc', 'ac_output', 'grid_io', 'battery_bms', 'daily_total_energy', 'temperature', 'fault_codes'],
    control_capabilities: ['grid_charge_reserve_soc_pct', 'max_grid_charge_current_a'],
    control_tier: 'cloud_control',
    integration_status: 'requires_credentials',
    api_docs_availability: 'Official Growatt OpenAPI v1 documented (requires Growatt installer/partner OpenAPI token)',
    onboarding_notes: 'Live OpenAPI v1 poller and Modbus/MQTT gateway implemented; requires Growatt OpenAPI token for cloud polling.',
  },
  {
    id: 'solis',
    name: 'Solis (Ginlong)',
    primary_adapter_type: 'solis_cloud',
    supported_families: ['S6-EH1P Hybrid', 'S5-EH1P Hybrid', 'S6-EH3P 3P Hybrid', 'S5-GR3P String'],
    supported_models: [
      { model_number: 'S6-EH1P5K-L-PLUS', product_family: 'S6-EH1P Hybrid', rated_capacity_kw: 5.0, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 600 },
      { model_number: 'S5-EH1P6K-L', product_family: 'S5-EH1P Hybrid', rated_capacity_kw: 6.0, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 600 },
      { model_number: 'S6-EH3P10K-H-EU', product_family: 'S6-EH3P 3P Hybrid', rated_capacity_kw: 10.0, phase_config: '3P', battery_voltage_v: 200, max_pv_input_v: 1000 },
    ],
    comm_modules: [
      { hardware_model: 'S3-WIFI-ST / S4-WiFi Data Logger', hardware_type: 'wifi_data_logger', communication_type: 'wifi_cloud', requires_vendor_pairing_app: true, pairing_instructions: 'Configure logger Wi-Fi via SolisCloud app, enable SolisCloud API KeyID/KeySecret on portal, then register inverter SN.' },
      { hardware_model: 'S2-WL-ST Wi-Fi/LAN Stick', hardware_type: 'wifi_dongle', communication_type: 'ethernet', requires_vendor_pairing_app: true, pairing_instructions: 'Connect S2-WL-ST via Wi-Fi or Ethernet and link station/inverter serial.' },
      { hardware_model: 'Solis RS485 Modbus-to-MQTT Bridge', hardware_type: 'mqtt_gateway', communication_type: 'mqtt', requires_vendor_pairing_app: false, pairing_instructions: 'Connect COM/RS485 port (Solis Hybrid Modbus spec) to local MQTT bridge.' },
    ],
    firmware_notes: 'SolisCloud API requires HMAC-SHA1 Content-MD5 signature with developer KeyID and KeySecret; remote /v2/api/control requires Solis write whitelist.',
    supported_protocols: ['SolisCloud OpenAPI (HMAC-SHA1)', 'Modbus RTU (RS485)', 'Modbus-over-MQTT'],
    cloud_endpoints: {
      default_base_url: 'https://www.soliscloud.com:13333',
      allowed_host_suffixes: ['soliscloud.com'],
      official_cloud_api_available: true,
      docs_reference: 'SolisCloud Official API v1/v2 Documentation',
    },
    auth_methods: ['hmac_signed_app', 'device_local_token'],
    telemetry_capabilities: ['pv_dc', 'ac_output', 'grid_io', 'battery_bms', 'daily_total_energy', 'temperature', 'fault_codes'],
    control_capabilities: ['grid_charge_reserve_soc_pct', 'max_grid_charge_current_a'],
    control_tier: 'cloud_control',
    integration_status: 'requires_credentials',
    api_docs_availability: 'Official SolisCloud API documented (KeyID + KeySecret HMAC-SHA1)',
    onboarding_notes: 'Official SolisCloud HMAC-SHA1 poller and Modbus/MQTT gateway implemented; requires SolisCloud API approval.',
  },
  {
    id: 'huawei',
    name: 'Huawei',
    primary_adapter_type: 'huawei_fusionsolar',
    supported_families: ['SUN2000-L1 Hybrid', 'SUN2000-M1 3P', 'SUN2000-M2/M3 Commercial'],
    supported_models: [
      { model_number: 'SUN2000-5KTL-L1', product_family: 'SUN2000-L1 Hybrid', rated_capacity_kw: 5.0, phase_config: '1P', battery_voltage_v: 400, max_pv_input_v: 600 },
      { model_number: 'SUN2000-10KTL-M1', product_family: 'SUN2000-M1 3P', rated_capacity_kw: 10.0, phase_config: '3P', battery_voltage_v: 600, max_pv_input_v: 1100 },
    ],
    comm_modules: [
      { hardware_model: 'Smart Dongle-WLAN-FE', hardware_type: 'wifi_dongle', communication_type: 'wifi_cloud', requires_vendor_pairing_app: true, pairing_instructions: 'Commission Smart Dongle via FusionSolar installer app, create a FusionSolar Northbound API account, and link devId/stationCode.' },
      { hardware_model: 'SmartLogger3000A', hardware_type: 'manufacturer_gateway', communication_type: 'modbus_tcp', requires_vendor_pairing_app: true, pairing_instructions: 'Enable Modbus TCP on SmartLogger3000 WebUI for local telemetry and authorized control.' },
    ],
    firmware_notes: 'FusionSolar Northbound OpenAPI enforces strict 5-minute rate limits per account and requires SPC125+ on Smart Dongle for Modbus TCP.',
    supported_protocols: ['Huawei FusionSolar Northbound OpenAPI', 'Modbus TCP (Smart Dongle/SmartLogger)', 'Modbus-over-MQTT'],
    cloud_endpoints: {
      default_base_url: 'https://eu5.fusionsolar.huawei.com',
      allowed_host_suffixes: ['fusionsolar.huawei.com'],
      official_cloud_api_available: true,
      docs_reference: 'Huawei FusionSolar SmartPVMS Northbound Interface Reference',
    },
    auth_methods: ['northbound_credentials', 'device_local_token'],
    telemetry_capabilities: ['pv_dc', 'ac_output', 'grid_io', 'battery_bms', 'daily_total_energy', 'temperature', 'fault_codes'],
    control_capabilities: [],
    control_tier: 'monitoring_only',
    integration_status: 'requires_credentials',
    api_docs_availability: 'Official FusionSolar Northbound API documented (monitoring; write restricted to SmartLogger/local Modbus)',
    onboarding_notes: 'FusionSolar Northbound login (XSRF-TOKEN) and getDevRealKpi poller implemented; remote control intentionally disabled on standard cloud monitoring accounts.',
  },
  {
    id: 'sungrow',
    name: 'Sungrow',
    primary_adapter_type: 'sungrow_isolarcloud',
    supported_families: ['SH-RS 1P Hybrid', 'SH-RT 3P Hybrid', 'SG-CX Commercial'],
    supported_models: [
      { model_number: 'SH5.0RS', product_family: 'SH-RS 1P Hybrid', rated_capacity_kw: 5.0, phase_config: '1P', battery_voltage_v: 200, max_pv_input_v: 600 },
      { model_number: 'SH10RT', product_family: 'SH-RT 3P Hybrid', rated_capacity_kw: 10.0, phase_config: '3P', battery_voltage_v: 250, max_pv_input_v: 1000 },
    ],
    comm_modules: [
      { hardware_model: 'WiNet-S / WiNet-S2 Dongle', hardware_type: 'wifi_dongle', communication_type: 'wifi_cloud', requires_vendor_pairing_app: true, pairing_instructions: 'Pair WiNet-S via iSolarCloud app, authorize OAuth2 / AppKey credentials on Sungrow Developer Portal, and map ps_key.' },
      { hardware_model: 'Sungrow Ethernet / Modbus TCP Port', hardware_type: 'modbus_tcp_gateway', communication_type: 'modbus_tcp', requires_vendor_pairing_app: false, pairing_instructions: 'Connect dedicated LAN port on SH-RT series for local Modbus TCP polling.' },
    ],
    firmware_notes: 'iSolarCloud OpenAPI requires registered AppKey + OAuth2 Bearer Token; local Modbus TCP on SH-RT uses dedicated LAN port (port 502).',
    supported_protocols: ['Sungrow iSolarCloud OpenAPI', 'Modbus TCP (WiNet-S/LAN)', 'Modbus-over-MQTT'],
    cloud_endpoints: {
      default_base_url: 'https://gateway.isolarcloud.eu',
      allowed_host_suffixes: ['isolarcloud.com', 'isolarcloud.eu', 'isolarcloud.com.hk'],
      official_cloud_api_available: true,
      docs_reference: 'Sungrow iSolarCloud Developer Portal OpenAPI Documentation',
    },
    auth_methods: ['oauth2', 'api_key', 'access_token', 'device_local_token'],
    telemetry_capabilities: ['pv_dc', 'ac_output', 'grid_io', 'battery_bms', 'daily_total_energy', 'temperature', 'fault_codes'],
    control_capabilities: [],
    control_tier: 'monitoring_only',
    integration_status: 'requires_credentials',
    api_docs_availability: 'Official iSolarCloud Developer OpenAPI documented (AppKey + OAuth2 approval required)',
    onboarding_notes: 'iSolarCloud real-time polling adapter and Modbus/MQTT gateway implemented; remote parameter control gated to monitoring-only until partner write scopes are approved.',
  },
  {
    id: 'luxpower',
    name: 'LuxPower',
    primary_adapter_type: 'luxpower_gateway',
    supported_families: ['LXP Hybrid', 'SNA Off-Grid Hybrid', 'LXP-LB-EU'],
    supported_models: [
      { model_number: 'SNA5000 WPV', product_family: 'SNA Off-Grid Hybrid', rated_capacity_kw: 5.0, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 480 },
      { model_number: 'LXP-LB-EU 6K', product_family: 'LXP Hybrid', rated_capacity_kw: 6.0, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 550 },
    ],
    comm_modules: [
      { hardware_model: 'LuxPower Wi-Fi Dongle (BA/CA series)', hardware_type: 'wifi_dongle', communication_type: 'wifi_lan', requires_vendor_pairing_app: true, pairing_instructions: 'Pair dongle to site Wi-Fi via LuxPowerView app; for LYRA telemetry use local LAN/MQTT gateway bridge (official cloud OpenAPI requires partner agreement).' },
      { hardware_model: 'RS485 / Local Dongle MQTT Bridge', hardware_type: 'mqtt_gateway', communication_type: 'mqtt', requires_vendor_pairing_app: false, pairing_instructions: 'Bridge LuxPower inverter Modbus registers via local EMQX MQTT gateway.' },
    ],
    firmware_notes: 'Public LuxPowerView OpenAPI is partner-gated; local LAN TCP / RS485-to-MQTT gateway provides live telemetry and bounded Modbus control.',
    supported_protocols: ['Modbus RTU/TCP over MQTT Gateway', 'Local Wi-Fi LAN Bridge'],
    cloud_endpoints: {
      default_base_url: null,
      allowed_host_suffixes: [],
      official_cloud_api_available: false,
      docs_reference: 'LuxPowerTek Partner API requires direct OEM agreement (no public self-serve cloud API)',
    },
    auth_methods: ['device_local_token'],
    telemetry_capabilities: ['pv_dc', 'ac_output', 'grid_io', 'battery_bms', 'daily_total_energy', 'temperature', 'fault_codes'],
    control_capabilities: ['grid_charge_reserve_soc_pct', 'max_grid_charge_current_a'],
    control_tier: 'authorized_local_control',
    integration_status: 'requires_hardware',
    api_docs_availability: 'Local Modbus register map supported via MQTT gateway; public cloud API unavailable without OEM partnership',
    onboarding_notes: 'Onboard with LuxPower Wi-Fi dongle + local MQTT/Modbus bridge; cloud polling explicitly marked unavailable without partner API.',
  },
  {
    id: 'must',
    name: 'MUST Power',
    primary_adapter_type: 'must_modbus',
    supported_families: ['PV1800 VHM/PRO', 'PH1800 Plus', 'EP3000 Pro'],
    supported_models: [
      { model_number: 'PV18-5248 PRO', product_family: 'PV1800 VHM/PRO', rated_capacity_kw: 5.2, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 450 },
      { model_number: 'PH18-5048 PLUS', product_family: 'PH1800 Plus', rated_capacity_kw: 5.0, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 450 },
    ],
    comm_modules: [
      { hardware_model: 'MUST Wi-Fi Plug Pro (WatchPower)', hardware_type: 'wifi_dongle', communication_type: 'wifi_cloud', requires_vendor_pairing_app: true, pairing_instructions: 'WatchPower mobile app pairs the Wi-Fi plug; because WatchPower has no official public cloud REST API, attach an RS485/USB Modbus-to-MQTT gateway for live LYRA telemetry.' },
      { hardware_model: 'RS485/USB Modbus-to-MQTT Gateway', hardware_type: 'mqtt_gateway', communication_type: 'mqtt', requires_vendor_pairing_app: false, pairing_instructions: 'Connect MUST RS485/USB port (19200 8N1 Modbus RTU) to EMQX MQTT gateway.' },
    ],
    firmware_notes: 'MUST PV1800/PH1800 inverters expose documented RS485 Modbus RTU registers (unit ID 4 default); WatchPower cloud offers no public third-party API.',
    supported_protocols: ['Modbus RTU (RS485/USB)', 'Modbus-over-MQTT'],
    cloud_endpoints: {
      default_base_url: null,
      allowed_host_suffixes: [],
      official_cloud_api_available: false,
      docs_reference: 'No official public WatchPower / MUST cloud developer API; local Modbus RTU documented',
    },
    auth_methods: ['device_local_token'],
    telemetry_capabilities: ['pv_dc', 'ac_output', 'grid_io', 'battery_bms', 'temperature', 'fault_codes'],
    control_capabilities: ['grid_charge_reserve_soc_pct', 'max_grid_charge_current_a'],
    control_tier: 'authorized_local_control',
    integration_status: 'requires_hardware',
    api_docs_availability: 'Blocked for cloud (no official WatchPower API); supported locally via RS485 Modbus-to-MQTT gateway',
    onboarding_notes: 'Register WatchPower Wi-Fi Plug for asset inventory and pair an RS485/USB MQTT gateway for live LYRA telemetry and authorized local control.',
  },
  {
    id: 'felicity',
    name: 'Felicity Solar',
    primary_adapter_type: 'felicity_modbus',
    supported_families: ['T-REX Hybrid', 'IVEM Off-Grid', 'IVGM Hybrid', 'IVPS'],
    supported_models: [
      { model_number: 'T-REX-5KLP1G01', product_family: 'T-REX Hybrid', rated_capacity_kw: 5.0, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 500 },
      { model_number: 'IVEM5048', product_family: 'IVEM Off-Grid', rated_capacity_kw: 5.0, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 450 },
      { model_number: 'T-REX-10KLP3G01', product_family: 'T-REX Hybrid', rated_capacity_kw: 10.0, phase_config: '3P', battery_voltage_v: 48, max_pv_input_v: 800 },
    ],
    comm_modules: [
      { hardware_model: 'Felicity Built-in / External Wi-Fi Module (FSolar)', hardware_type: 'built_in_wifi', communication_type: 'wifi_cloud', requires_vendor_pairing_app: true, pairing_instructions: 'Pair Wi-Fi module using FSolar mobile app; attach RS485 Modbus-to-MQTT gateway for live LYRA telemetry until Felicity publishes an official FSolar OpenAPI.' },
      { hardware_model: 'RS485 Modbus-to-MQTT Bridge', hardware_type: 'mqtt_gateway', communication_type: 'mqtt', requires_vendor_pairing_app: false, pairing_instructions: 'Connect Felicity RS485 port (9600 8N1) to EMQX MQTT bridge.' },
    ],
    firmware_notes: 'FSolar cloud does not currently publish an open third-party developer REST API; T-REX and IVEM series support local RS485 Modbus RTU.',
    supported_protocols: ['Modbus RTU (RS485)', 'Modbus-over-MQTT'],
    cloud_endpoints: {
      default_base_url: null,
      allowed_host_suffixes: [],
      official_cloud_api_available: false,
      docs_reference: 'FSolar cloud lacks public developer API; RS485 Modbus RTU supported via local gateway',
    },
    auth_methods: ['device_local_token'],
    telemetry_capabilities: ['pv_dc', 'ac_output', 'grid_io', 'battery_bms', 'daily_total_energy', 'temperature', 'fault_codes'],
    control_capabilities: ['grid_charge_reserve_soc_pct', 'max_grid_charge_current_a'],
    control_tier: 'authorized_local_control',
    integration_status: 'requires_hardware',
    api_docs_availability: 'Blocked for cloud (no public FSolar OpenAPI); supported via local RS485 Modbus/MQTT gateway',
    onboarding_notes: 'Supports full asset/Wi-Fi module registration and live local RS485-to-MQTT telemetry + bounded local Modbus control.',
  },
  {
    id: 'srne',
    name: 'SRNE',
    primary_adapter_type: 'srne_modbus',
    supported_families: ['HF Hybrid', 'ASF Hybrid', 'ASP Split-Phase', 'HES ESS'],
    supported_models: [
      { model_number: 'HF4850S80-H', product_family: 'HF Hybrid', rated_capacity_kw: 5.0, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 500 },
      { model_number: 'ASF48100U200-H', product_family: 'ASF Hybrid', rated_capacity_kw: 10.0, phase_config: 'split_phase', battery_voltage_v: 48, max_pv_input_v: 500 },
    ],
    comm_modules: [
      { hardware_model: 'SRNE Wi-Fi Plug (SmartESS / SRNE Cloud)', hardware_type: 'wifi_dongle', communication_type: 'wifi_cloud', requires_vendor_pairing_app: true, pairing_instructions: 'Pair SRNE Wi-Fi Plug via manufacturer app; use RS485 Modbus-to-MQTT bridge for live LYRA integration.' },
      { hardware_model: 'RS485 Modbus-to-MQTT Gateway', hardware_type: 'mqtt_gateway', communication_type: 'mqtt', requires_vendor_pairing_app: false, pairing_instructions: 'Connect SRNE RS485 Modbus RTU port (9600 8N1) to EMQX MQTT bridge.' },
    ],
    firmware_notes: 'SRNE publishes RS485 Modbus RTU communication specs for HF/ASF/ASP inverters; no public self-serve cloud OpenAPI.',
    supported_protocols: ['Modbus RTU (RS485)', 'Modbus-over-MQTT'],
    cloud_endpoints: {
      default_base_url: null,
      allowed_host_suffixes: [],
      official_cloud_api_available: false,
      docs_reference: 'SRNE RS485 Modbus protocol documented; no public official cloud developer API',
    },
    auth_methods: ['device_local_token'],
    telemetry_capabilities: ['pv_dc', 'ac_output', 'grid_io', 'battery_bms', 'temperature', 'fault_codes'],
    control_capabilities: ['grid_charge_reserve_soc_pct', 'max_grid_charge_current_a'],
    control_tier: 'authorized_local_control',
    integration_status: 'requires_hardware',
    api_docs_availability: 'Local RS485 Modbus RTU documented; cloud API unavailable publicly',
    onboarding_notes: 'Supports RS485 Modbus-to-MQTT telemetry normalization, fault classification, and capability-gated local control.',
  },
  {
    id: 'sako',
    name: 'SAKO Solar',
    primary_adapter_type: 'sako_modbus',
    supported_families: ['SUNON Pro', 'SUNPOLO Series', 'E-SUN Hybrid'],
    supported_models: [
      { model_number: 'SUNON PRO 5.5KW', product_family: 'SUNON Pro', rated_capacity_kw: 5.5, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 450 },
      { model_number: 'E-SUN 6KW', product_family: 'E-SUN Hybrid', rated_capacity_kw: 6.0, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 500 },
    ],
    comm_modules: [
      { hardware_model: 'SAKO Wi-Fi Plug (SmartESS / WatchPower)', hardware_type: 'wifi_dongle', communication_type: 'wifi_cloud', requires_vendor_pairing_app: true, pairing_instructions: 'Pair Wi-Fi plug via SmartESS/WatchPower app; connect RS232/RS485 Modbus-to-MQTT gateway for live LYRA telemetry.' },
      { hardware_model: 'RS232/RS485 MQTT Bridge', hardware_type: 'mqtt_gateway', communication_type: 'mqtt', requires_vendor_pairing_app: false, pairing_instructions: 'Bridge RS232/RS485 serial interface to EMQX MQTT topic ACL.' },
    ],
    firmware_notes: 'SAKO Wi-Fi plugs rely on proprietary SmartESS/WatchPower mobile clouds without public third-party APIs; local RS232/RS485 telemetry supported.',
    supported_protocols: ['RS232/RS485 Serial-to-MQTT', 'Modbus-over-MQTT'],
    cloud_endpoints: {
      default_base_url: null,
      allowed_host_suffixes: [],
      official_cloud_api_available: false,
      docs_reference: 'No official public SAKO cloud API; local RS232/RS485 gateway integration supported',
    },
    auth_methods: ['device_local_token'],
    telemetry_capabilities: ['pv_dc', 'ac_output', 'grid_io', 'battery_bms', 'temperature', 'fault_codes'],
    control_capabilities: [],
    control_tier: 'read_only_local',
    integration_status: 'blocked_no_official_api',
    api_docs_availability: 'Blocked for cloud (no official public API); read-only local telemetry supported via MQTT gateway',
    onboarding_notes: 'Cloud API unavailable; onboard with local RS232/RS485 MQTT gateway for read-only live monitoring and fault diagnostics.',
  },
  {
    id: 'sunpolo',
    name: 'Sunpolo',
    primary_adapter_type: 'sunpolo_modbus',
    supported_families: ['Sunpolo Hybrid', 'Sunpolo Off-Grid'],
    supported_models: [
      { model_number: 'SUNPOLO 5K-48V', product_family: 'Sunpolo Hybrid', rated_capacity_kw: 5.0, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 450 },
      { model_number: 'SUNPOLO 8K-48V', product_family: 'Sunpolo Hybrid', rated_capacity_kw: 8.0, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 500 },
    ],
    comm_modules: [
      { hardware_model: 'Sunpolo Wi-Fi Data Logger', hardware_type: 'wifi_data_logger', communication_type: 'wifi_cloud', requires_vendor_pairing_app: true, pairing_instructions: 'Configure logger Wi-Fi using vendor mobile app; bridge RS485/RS232 via MQTT gateway for LYRA telemetry.' },
      { hardware_model: 'RS485 MQTT Telemetry Bridge', hardware_type: 'mqtt_gateway', communication_type: 'mqtt', requires_vendor_pairing_app: false, pairing_instructions: 'Connect RS485 telemetry interface to EMQX MQTT bridge.' },
    ],
    firmware_notes: 'No official public Sunpolo cloud OpenAPI exists; local RS485/RS232-to-MQTT read-only telemetry is supported.',
    supported_protocols: ['RS485-to-MQTT Gateway'],
    cloud_endpoints: {
      default_base_url: null,
      allowed_host_suffixes: [],
      official_cloud_api_available: false,
      docs_reference: 'No official public Sunpolo cloud developer API documented',
    },
    auth_methods: ['device_local_token'],
    telemetry_capabilities: ['pv_dc', 'ac_output', 'grid_io', 'battery_bms', 'temperature', 'fault_codes'],
    control_capabilities: [],
    control_tier: 'read_only_local',
    integration_status: 'blocked_no_official_api',
    api_docs_availability: 'Blocked for cloud (no official public API); read-only local MQTT bridge supported',
    onboarding_notes: 'Registered for inventory, manual/admin model verification, and local MQTT read-only monitoring.',
  },
  {
    id: 'lithtech',
    name: 'Lithtech',
    primary_adapter_type: 'lithtech_modbus',
    supported_families: ['Lithtech Hybrid Inverter', 'Lithtech All-in-One ESS'],
    supported_models: [
      { model_number: 'LT-HYB-5K', product_family: 'Lithtech Hybrid Inverter', rated_capacity_kw: 5.0, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 500 },
      { model_number: 'LT-ESS-10K', product_family: 'Lithtech All-in-One ESS', rated_capacity_kw: 10.0, phase_config: '3P', battery_voltage_v: 51.2, max_pv_input_v: 800 },
    ],
    comm_modules: [
      { hardware_model: 'Lithtech Wi-Fi Stick Logger', hardware_type: 'wifi_data_logger', communication_type: 'wifi_cloud', requires_vendor_pairing_app: true, pairing_instructions: 'Pair Wi-Fi stick via Lithtech mobile app; attach CAN/RS485-to-MQTT gateway for live LYRA telemetry.' },
      { hardware_model: 'CAN/RS485 MQTT Gateway', hardware_type: 'mqtt_gateway', communication_type: 'mqtt', requires_vendor_pairing_app: false, pairing_instructions: 'Connect Lithtech RS485/CAN bus to EMQX MQTT bridge.' },
    ],
    firmware_notes: 'Lithtech does not publish an open cloud developer API; local RS485/CAN-to-MQTT read-only telemetry is supported.',
    supported_protocols: ['RS485/CAN-to-MQTT Gateway'],
    cloud_endpoints: {
      default_base_url: null,
      allowed_host_suffixes: [],
      official_cloud_api_available: false,
      docs_reference: 'No official public Lithtech cloud developer API documented',
    },
    auth_methods: ['device_local_token'],
    telemetry_capabilities: ['pv_dc', 'ac_output', 'grid_io', 'battery_bms', 'temperature', 'fault_codes'],
    control_capabilities: [],
    control_tier: 'read_only_local',
    integration_status: 'blocked_no_official_api',
    api_docs_availability: 'Blocked for cloud (no official public API); read-only local MQTT bridge supported',
    onboarding_notes: 'Supports asset/BMS inventory, Wi-Fi logger registration, and local MQTT monitoring.',
  },
  {
    id: 'thinkpower',
    name: 'Think Power',
    primary_adapter_type: 'thinkpower_modbus',
    supported_families: ['Think Power T-Series String', 'Think Power H-Series Hybrid'],
    supported_models: [
      { model_number: 'TP-H5000L', product_family: 'Think Power H-Series Hybrid', rated_capacity_kw: 5.0, phase_config: '1P', battery_voltage_v: 48, max_pv_input_v: 550 },
      { model_number: 'TP-T10000', product_family: 'Think Power T-Series String', rated_capacity_kw: 10.0, phase_config: '3P', battery_voltage_v: null, max_pv_input_v: 1000 },
    ],
    comm_modules: [
      { hardware_model: 'Think Power Wi-Fi Stick Logger', hardware_type: 'wifi_data_logger', communication_type: 'wifi_cloud', requires_vendor_pairing_app: true, pairing_instructions: 'Pair Wi-Fi stick via vendor monitoring app; connect RS485 Modbus-to-MQTT gateway for live LYRA telemetry.' },
      { hardware_model: 'RS485 Modbus-to-MQTT Gateway', hardware_type: 'mqtt_gateway', communication_type: 'mqtt', requires_vendor_pairing_app: false, pairing_instructions: 'Connect RS485 port to local EMQX MQTT gateway.' },
    ],
    firmware_notes: 'No official public Think Power cloud OpenAPI documented; local RS485 Modbus-to-MQTT read-only monitoring supported.',
    supported_protocols: ['Modbus RTU (RS485)', 'RS485-to-MQTT Gateway'],
    cloud_endpoints: {
      default_base_url: null,
      allowed_host_suffixes: [],
      official_cloud_api_available: false,
      docs_reference: 'No official public Think Power cloud developer API documented',
    },
    auth_methods: ['device_local_token'],
    telemetry_capabilities: ['pv_dc', 'ac_output', 'grid_io', 'battery_bms', 'temperature', 'fault_codes'],
    control_capabilities: [],
    control_tier: 'read_only_local',
    integration_status: 'blocked_no_official_api',
    api_docs_availability: 'Blocked for cloud (no official public API); read-only local MQTT bridge supported',
    onboarding_notes: 'Registered for exact model identification, logger onboarding, and local MQTT monitoring.',
  },
];

const DEFINITION_MAP = new Map<ManufacturerId, ManufacturerDefinition>(
  DEFAULT_MANUFACTURER_DEFINITIONS.map((m) => [m.id, m])
);

export function seedManufacturerRegistry(): void {
  const now = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO manufacturer_registry (
      id, name, supported_families_json, supported_models_json, comm_modules_json, firmware_notes,
      supported_protocols_json, cloud_endpoints_json, auth_methods_json, telemetry_capabilities_json,
      control_capabilities_json, control_tier, integration_status, api_docs_availability, onboarding_notes,
      enabled, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      supported_families_json = excluded.supported_families_json,
      supported_models_json = excluded.supported_models_json,
      comm_modules_json = excluded.comm_modules_json,
      firmware_notes = excluded.firmware_notes,
      supported_protocols_json = excluded.supported_protocols_json,
      cloud_endpoints_json = excluded.cloud_endpoints_json,
      auth_methods_json = excluded.auth_methods_json,
      telemetry_capabilities_json = excluded.telemetry_capabilities_json,
      control_capabilities_json = excluded.control_capabilities_json,
      control_tier = excluded.control_tier,
      integration_status = excluded.integration_status,
      api_docs_availability = excluded.api_docs_availability,
      onboarding_notes = excluded.onboarding_notes,
      updated_at = excluded.updated_at`
  );

  for (const m of DEFAULT_MANUFACTURER_DEFINITIONS) {
    stmt.run(
      m.id,
      m.name,
      JSON.stringify(m.supported_families),
      JSON.stringify(m.supported_models),
      JSON.stringify(m.comm_modules),
      m.firmware_notes,
      JSON.stringify(m.supported_protocols),
      JSON.stringify(m.cloud_endpoints),
      JSON.stringify(m.auth_methods),
      JSON.stringify(m.telemetry_capabilities),
      JSON.stringify(m.control_capabilities),
      m.control_tier,
      m.integration_status,
      m.api_docs_availability,
      m.onboarding_notes,
      now
    );
  }
}

export function getManufacturerDefinition(id: string): ManufacturerDefinition | null {
  const row = db.prepare('SELECT * FROM manufacturer_registry WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!row) {
    return DEFINITION_MAP.get(id as ManufacturerId) || null;
  }
  const fallback = DEFINITION_MAP.get(row.id as ManufacturerId);
  return {
    id: row.id as ManufacturerId,
    name: String(row.name),
    primary_adapter_type: fallback?.primary_adapter_type || 'mqtt_gateway',
    supported_families: JSON.parse(String(row.supported_families_json)),
    supported_models: JSON.parse(String(row.supported_models_json)),
    comm_modules: JSON.parse(String(row.comm_modules_json)),
    firmware_notes: String(row.firmware_notes),
    supported_protocols: JSON.parse(String(row.supported_protocols_json)),
    cloud_endpoints: JSON.parse(String(row.cloud_endpoints_json)),
    auth_methods: JSON.parse(String(row.auth_methods_json)),
    telemetry_capabilities: JSON.parse(String(row.telemetry_capabilities_json)),
    control_capabilities: JSON.parse(String(row.control_capabilities_json)),
    control_tier: String(row.control_tier) as ControlCapabilityTier,
    integration_status: String(row.integration_status) as ManufacturerIntegrationStatus,
    api_docs_availability: String(row.api_docs_availability),
    onboarding_notes: String(row.onboarding_notes),
  };
}

export function listManufacturerDefinitions(): ManufacturerDefinition[] {
  const rows = db.prepare('SELECT id FROM manufacturer_registry WHERE enabled = 1 ORDER BY name ASC').all() as Array<{ id: string }>;
  if (rows.length === 0) {
    seedManufacturerRegistry();
    return DEFAULT_MANUFACTURER_DEFINITIONS;
  }
  return rows.map((r) => getManufacturerDefinition(r.id)).filter((m): m is ManufacturerDefinition => m !== null);
}

export function inferManufacturerIdFromAdapterType(adapterType: string): ManufacturerId {
  switch (adapterType) {
    case 'deye_cloud':
      return 'deye';
    case 'victron_vrm':
      return 'victron';
    case 'solis_cloud':
      return 'solis';
    case 'growatt_cloud':
      return 'growatt';
    case 'huawei_fusionsolar':
      return 'huawei';
    case 'sungrow_isolarcloud':
      return 'sungrow';
    case 'luxpower_gateway':
      return 'luxpower';
    case 'must_modbus':
      return 'must';
    case 'felicity_modbus':
      return 'felicity';
    case 'srne_modbus':
      return 'srne';
    case 'sako_modbus':
      return 'sako';
    case 'sunpolo_modbus':
      return 'sunpolo';
    case 'lithtech_modbus':
      return 'lithtech';
    case 'thinkpower_modbus':
      return 'thinkpower';
    default:
      return 'deye';
  }
}

export function validateManufacturerCloudHost(
  manufacturerId: ManufacturerId,
  rawUrl: string
): { ok: true; baseUrl: string } | { ok: false; error: string } {
  const def = getManufacturerDefinition(manufacturerId);
  if (!def) {
    return { ok: false, error: `Unknown manufacturer "${manufacturerId}".` };
  }
  if (!def.cloud_endpoints.official_cloud_api_available || def.cloud_endpoints.allowed_host_suffixes.length === 0) {
    return {
      ok: false,
      error: `${def.name} does not expose an official public cloud API in LYRA; use a local Modbus/MQTT gateway.`,
    };
  }

  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Cloud API base URL is not a valid URL.' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Vendor cloud API URL must use HTTPS.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Vendor cloud API URL must not embed credentials.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(host) ||
    host.includes(':')
  ) {
    return { ok: false, error: `Host "${host}" is blocked for outbound vendor cloud requests.` };
  }

  const allowed = def.cloud_endpoints.allowed_host_suffixes.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`)
  );
  if (!allowed) {
    return {
      ok: false,
      error: `Host "${host}" is not on the official ${def.name} cloud allowlist (${def.cloud_endpoints.allowed_host_suffixes.join(', ')}).`,
    };
  }

  return { ok: true, baseUrl: `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname}` };
}
