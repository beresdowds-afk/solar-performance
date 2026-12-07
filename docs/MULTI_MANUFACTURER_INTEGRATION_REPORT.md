# LYRA Multi-Manufacturer Inverter Integration & Intelligence Upgrade Report

**Platform:** Solar Performance Intelligence (LYRA)  
**Database Schema Version:** Migration `007` (`multi_manufacturer_inverter_platform`)  
**Automated Verification Status:** 51 / 51 tests passing across 19 suites (`npm test`), Vite production build + strict TypeScript `tsc --noEmit` verified.  
**Repository / Branch Note:** This workspace (`/app/applet`) is not initialized as a `.git` repository (`git status` reports `fatal: not a git repository`), so a feature branch and Pull Request could not be created automatically via git CLI. All changes are cleanly structured, non-destructive, and PR-ready for commit directly from this report. No production deployment or GCP resource provisioning was performed.

---

## 1. Pre-Implementation Architecture Assessment

Before modifying code, the full existing LYRA repository was inspected:

- **Existing Capabilities Reused:**
  - Live MQTT broker listener (`server/mqttBrokerClient.ts`) with per-device topic ACL enforcement (`tenants/<tenantId>/devices/<serial>/telemetry`).
  - Scheduled cloud polling worker (`server/inverterCloudPoller.ts`) honoring `polling_interval_sec` and backoff retries for Deye Cloud and Victron VRM.
  - Canonical payload normalization and TEL-005 quality checks (`server/telemetryAdapters.ts`) writing into `telemetry_points` and raising `telemetry_alerts`.
  - Physical L2 remote command dispatcher (`server/remoteCommandDispatcher.ts`) with Modbus RTU Function Code 06 CRC-16 encoding, Deye Cloud / Victron VRM dispatch, idempotency, and audit logging.
  - AES-256-GCM field encryption (`server/pwa.ts`), multi-tenant RBAC/session/MFA middleware (`server.ts`, `server/identity.ts`), and versioned SQLite migrations (`server/db.ts`).
- **Incomplete Capabilities Upgraded:**
  - Only 2 official cloud APIs (Deye, Victron) plus generic MQTT existed; 12 other target brands lacked structured registries, model catalogs, communication hardware metadata, and cloud/local adapter definitions.
  - Telemetry ingestion lacked duplicate packet suppression, out-of-order timestamp detection, extended unit-preserving telemetry records, and automated fault-code interpretation.
  - L2 remote dispatch lacked manufacturer capability gating (risking writes to monitoring-only inverters) and lacked independent post-dispatch physical parameter verification.
- **Missing Components Added:**
  - Configurable 14-manufacturer registry, exact inverter asset registry (supporting multiple inverters per installation), and communication hardware registry.
  - Standardized 11-step Wi-Fi logger & inverter onboarding workflow supporting both installer-assisted registration and authorized customer self-registration.
  - Common encrypted multi-tenant vendor cloud authentication store (OAuth 2.0, API Key, HMAC-SHA1, Northbound, Device Local Token) with expiry, revocation, and reauthorization.
  - Manufacturer-independent fault & alarm intelligence engine covering 15 normalized categories + explicit `unknown_unmapped` handling.
  - Per-manufacturer isolated circuit breakers and HTTP 429 rate-limit backoff tracking.
  - Unified Multi-Manufacturer Device Management Dashboard tabs.
- **Security & Operational Risks Addressed:**
  - Prevented SSRF on custom cloud base URLs via per-manufacturer official hostname allowlists (`validateManufacturerCloudHost()`).
  - Prevented cross-tenant credential exposure via strict `tenant_id` scoping, AES-256-GCM encryption at rest, write-only API inputs, and redacted responses.
  - Prevented false "executed" or "verified" claims on physical inverter state changes by separating transport acknowledgement (`AWAITING_VERIFICATION`) from independent post-dispatch parameter readback (`VERIFIED_SUCCESS` / `VERIFIED_MISMATCH` / `INDETERMINATE`).

---

## 2. 14-Manufacturer Compatibility Matrix

LYRA strictly distinguishes official documented vendor cloud APIs from manufacturers without open public cloud APIs. **Zero undocumented cloud APIs were fabricated or scraped.**

| # | Manufacturer | Official Cloud API Status | Cloud API Integration | Local Gateway (MQTT / Modbus) | Control Capability Tier | Integration Status | Auth Methods | Onboarding & Constraints |
|---|---|---|---|---|---|---|---|---|
| 1 | **DEYE** (`deye`) | Official Developer OpenAPI v1.0 documented | Implemented (`deye_cloud`) | Supported (RS485 / EMQX MQTT) | `verified_remote_control` | `fully_implemented` | `oauth2`, `access_token`, `device_local_token` | LSW-3/LSW-5 Wi-Fi logger or RS485-to-MQTT bridge; Modbus FC06 + cloud control + readback verification. |
| 2 | **Victron Energy** (`victron`) | Official VRM REST API v2 documented | Implemented (`victron_vrm`) | Supported (GX / Venus OS MQTT & Modbus TCP) | `verified_remote_control` | `fully_implemented` | `access_token`, `api_key`, `device_local_token` | Cerbo GX / Ekrano GX / Venus OS; VRM Token + Site ID or local GX MQTT/Modbus TCP. |
| 3 | **Solis / Ginlong** (`solis`) | Official SolisCloud API v1 (HMAC-SHA1) documented | Implemented (`solis_cloud`, requires credentials) | Supported (S3-WiFi-ST + RS485/MQTT bridge) | `cloud_control` | `requires_credentials` | `hmac_signed_app`, `device_local_token` | Requires SolisCloud API KeyID/KeySecret (`Content-MD5` + HMAC-SHA1 signing verified in tests). |
| 4 | **Growatt** (`growatt`) | Official Growatt OpenAPI v1 documented | Implemented (`growatt_cloud`, requires credentials) | Supported (ShineWiFi-X + RS485/MQTT bridge) | `cloud_control` | `requires_credentials` | `api_key`, `access_token`, `device_local_token` | Requires Growatt OpenAPI v1 partner token; rate-limit 429 & circuit breaker enforced. |
| 5 | **Huawei** (`huawei`) | Official FusionSolar Northbound API documented | Implemented (`huawei_fusionsolar`, requires credentials) | Supported (SDongleA-05 Modbus TCP / MQTT) | `monitoring_only` | `monitoring_only` | `northbound_credentials`, `device_local_token` | 2-step XSRF-TOKEN session auth; Northbound monitoring-only — L2 remote writes blocked by policy. |
| 6 | **Sungrow** (`sungrow`) | Official iSolarCloud OpenAPI documented | Implemented (`sungrow_isolarcloud`, requires credentials) | Supported (WiNet-S Modbus TCP / MQTT) | `cloud_control` | `requires_credentials` | `oauth2`, `api_key`, `access_token`, `device_local_token` | Requires iSolarCloud `appkey`, `x-access-key`, and Bearer token + plant/station `ps_key`. |
| 7 | **LuxPower** (`luxpower`) | No public official cloud OpenAPI | Not fabricated (local gateway path) | Implemented (`luxpower_gateway` Modbus/MQTT) | `authorized_local_control` | `requires_hardware` | `device_local_token` | Onboard via local Wi-Fi dongle / RS485-to-MQTT bridge; no unofficial cloud scraping. |
| 8 | **MUST Power** (`must`) | No public official cloud OpenAPI | Not fabricated (local gateway path) | Implemented (`must_modbus` RS485/MQTT) | `authorized_local_control` | `requires_hardware` | `device_local_token` | PV1800 / PH1800 series via RS485 Modbus-to-MQTT gateway; local register writes gated by RBAC. |
| 9 | **Felicity Solar** (`felicity`) | No public official cloud OpenAPI | Not fabricated (local gateway path) | Implemented (`felicity_modbus` RS485/MQTT) | `authorized_local_control` | `requires_hardware` | `device_local_token` | IVEM / T-REX hybrid inverters via RS485/CAN Modbus-to-MQTT gateway. |
| 10 | **SRNE** (`srne`) | No public official cloud OpenAPI | Not fabricated (local gateway path) | Implemented (`srne_modbus` RS485/MQTT) | `authorized_local_control` | `requires_hardware` | `device_local_token` | HF / ASF / ASP series via SRNE Wi-Fi/RS485 Modbus-to-MQTT gateway. |
| 11 | **SAKO Solar** (`sako`) | No public official cloud OpenAPI | Not fabricated (local gateway path) | Implemented (`sako_modbus` RS485/MQTT) | `read_only_local` | `monitoring_only` | `device_local_token` | SUNON / SUNPOLO-class hardware; monitoring-only (`read_only_local`), L2 remote writes blocked. |
| 12 | **Sunpolo** (`sunpolo`) | No public official cloud OpenAPI | Not fabricated (local gateway path) | Implemented (`sunpolo_modbus` RS485/MQTT) | `read_only_local` | `monitoring_only` | `device_local_token` | Local RS485/MQTT telemetry monitoring only; L2 remote writes blocked. |
| 13 | **Lithtech** (`lithtech`) | No public official cloud OpenAPI | Not fabricated (local gateway path) | Implemented (`lithtech_modbus` CAN/RS485/MQTT) | `read_only_local` | `monitoring_only` | `device_local_token` | ESS/inverter + LiFePO4 BMS local gateway telemetry monitoring only; L2 remote writes blocked. |
| 14 | **Think Power** (`thinkpower`) | No public official cloud OpenAPI | Not fabricated (local gateway path) | Implemented (`thinkpower_modbus` RS485/MQTT) | `read_only_local` | `monitoring_only` | `device_local_token` | Local RS485/Modbus-to-MQTT telemetry monitoring only; L2 remote writes blocked. |

---

## 3. Architecture Change Report

### Database Migration `007` (`server/db.ts`)
Added 7 normalized tables via transactional schema migration `007`:
1. `manufacturer_registry` — Configurable 14-brand registry (families, models, comm modules, protocols, cloud allowlists, auth methods, control tier, status).
2. `inverter_assets` — Exact inverter asset inventory (supports multiple inverters per installation; requires explicit `model_number`, `serial_number`, `identification_method`).
3. `comm_hardware_devices` — Wi-Fi loggers, dongles, GX devices, Ethernet/RS485/MQTT gateways with SSID, verification flag, and connection state.
4. `vendor_cloud_accounts` — Tenant-scoped encrypted vendor cloud credentials (`credentials_encrypted`, `access_token_encrypted`, `refresh_token_encrypted`, expiry, revocation state).
5. `telemetry_extended_records` — Full normalized measurements + units JSON + raw payload archive + SHA-256 `payload_hash` deduplication index.
6. `normalized_fault_events` — Cross-manufacturer fault/alarm events preserving raw manufacturer code, original description, normalized category, `interpreted` boolean, occurrence counter, and resolution audit.
7. `command_state_verifications` — 8-stage L2 command verification history (`REQUESTED` → `AWAITING_VERIFICATION` → `VERIFIED_SUCCESS` | `VERIFIED_MISMATCH` | `INDETERMINATE`).

### Backend Services & Routes
- **`server/manufacturers/registry.ts`**: Central 14-brand catalog, auto-seeded via `seedEssentialCatalogIfEmpty()`, plus official host allowlist validator (`validateManufacturerCloudHost()`).
- **`server/manufacturers/vendorAuth.ts`**: AES-256-GCM encrypted credential lifecycle (`create`, `list` redacted, `getDecrypted` tenant-scoped with resilient error handling, `revoke`, `reauthorize`, token expiry detection).
- **`server/manufacturers/faultEngine.ts`**: Fault dictionary across all 14 brands mapping into 15 normalized fault categories; unknown codes explicitly return `normalized_category: 'unknown_unmapped'` and `interpreted: false`.
- **`server/manufacturers/adapterFramework.ts`**: Extended telemetry normalizer preserving missing fields as `null`, official cloud pollers for SolisCloud (HMAC-SHA1), Growatt OpenAPI v1, Huawei FusionSolar Northbound (2-step XSRF), and Sungrow iSolarCloud, plus per-manufacturer isolated circuit breakers & HTTP 429 rate-limit tracking.
- **`server/telemetryAdapters.ts` & `server/mqttBrokerClient.ts` & `server/inverterCloudPoller.ts`**: Upgraded with duplicate suppression, out-of-order timestamp detection, MQTT Last-Will & Testament (`will`), 6-brand official cloud polling with circuit-breaker isolation, and automatic normalized fault recording.
- **`server/remoteCommandDispatcher.ts`**: Upgraded with `resolveInstallationControlCapabilities()`, capability-gated authorization rejecting `monitoring_only`/`read_only_local` devices, duplicate dispatch prevention, and `verifyRemoteCommandPhysicalState()` for independent post-execution parameter readback.
- **`server/multiManufacturerRoutes.ts` & `server.ts`**: Added `/api/v1/manufacturers`, `/api/v1/manufacturers/:id`, `/api/v1/adapters/health`, `/api/v1/adapters/:manufacturerId/reset-circuit`, `/api/v1/inverters`, `/api/v1/comm-hardware`, `/api/v1/onboarding/wifi-logger` (11-step workflow for installer & authorized customer self-registration), `/api/v1/vendor-accounts*`, `/api/v1/faults*`, `/api/v1/telemetry/extended`, and `/api/remote-commands/:id/verify-state`.

### Frontend Unified Device Management Dashboard
- **`src/components/MultiManufacturerPanels.tsx` & `src/components/TelemetryAdaptersView.tsx` & `src/types.ts`**: Added sub-navigation tabs for **Fleet, Live Adapters & L2 Control**, **14 Manufacturers & Health**, **Inverters & 11-Step Wi-Fi Onboarding**, **Fault Intelligence**, and **Vendor Cloud Auth**, plus capability locks and **Verify Physical State** controls on L2 commands.

---

## 4. Automated Test Report

Executed via `npm test` (`SKIP_SERVER_LISTEN=true SUPPRESS_TEST_LOGS=true node --test --experimental-strip-types tests/*.test.ts`):

- **Total Tests Executed:** `51` across `19` test suites
- **Passed:** `51` (`100%`)
- **Failed:** `0`
- **Duration:** `~6.4s`
- **New Multi-Manufacturer Coverage (`tests/multi_manufacturer_upgrade.test.ts`):**
  1. 14-manufacturer configurable registry & official host allowlist / SSRF rejection.
  2. Multi-tenant vendor cloud auth: AES-256-GCM encryption at rest, zero secret leakage, token expiry detection, revocation, reauthorization, and cross-tenant isolation.
  3. Simulated official cloud polls: SolisCloud HMAC-SHA1 (`Content-MD5` + `Authorization: API <id>:<sig>`), Growatt OpenAPI v1, Huawei FusionSolar 2-step XSRF-TOKEN, Sungrow iSolarCloud, HTTP 429 rate-limit tracking, and isolated per-manufacturer circuit breaker verification.
  4. Extended telemetry normalization (missing fields remain `null`), duplicate packet suppression, out-of-order timestamp detection, known fault mapping, and `unknown_unmapped` (`interpreted: false`) fault handling + resolution.
  5. Capability-gated L2 command rejection on `monitoring_only` (Huawei) and `read_only_local` (SAKO) devices, duplicate dispatch prevention, and independent physical state verification transitions (`INDETERMINATE` → `VERIFIED_MISMATCH` → `VERIFIED_SUCCESS`).
  6. End-to-end HTTP verification of `/api/v1/manufacturers`, exact model enforcement on `/api/v1/inverters`, 11-step Wi-Fi onboarding for both installer roles and authorized customers (plus 403 block for unauthorized customers), and `/api/v1/adapters/health` RBAC enforcement.
- **Pre-Existing Regression Suites:** `production_hardening.test.ts` (updated for migration `007`), `hardware_telemetry_dispatch.test.ts`, `outbox_governance_seed.test.ts`, `payments.test.ts`, `sendchamp.test.ts`, and `vapid_go54.test.ts` all pass without regression.

---

## 5. Security Report

- **Encryption at Rest:** All vendor cloud credentials and tokens in `vendor_cloud_accounts` and `telemetry_transport_configs` are encrypted with AES-256-GCM using server-side secret derivation. Plaintext secrets are never returned by API endpoints or stored in logs.
- **Outbound Endpoint Allowlisting:** Every vendor cloud URL override is validated via `validateManufacturerCloudHost()`, blocking HTTP (non-HTTPS), IP literals, private/loopback/metadata addresses, and non-manufacturer hostnames.
- **Tenant & Customer Isolation:** Every database query is parameterized and scoped to `tenant_id` (staff) or active `installation_access_grants` (customers). Customers may self-onboard devices only on installations where they hold an active grant and are blocked (HTTP 403) from staff operational health, vendor accounts, and L2 remote commands.
- **Safety Precedence & L2 Control Governance:** Safety escalation rules remain immutable. L2 remote parameter commands require deterministic range checks, explicit Principal/Admin approval (with step-up MFA when enabled), capability verification against the manufacturer's control tier, idempotent duplicate prevention, and independent physical state verification.

---

## 6. Deployment Readiness & Next Operational Steps

- **Ready Immediately (Zero External Credentials Required):** Full 14-manufacturer registry, exact inverter & Wi-Fi logger inventory, 11-step onboarding workflow, local EMQX MQTT gateway ingestion across all 14 brands, fault intelligence engine, and capability-gated L2 command verification.
- **Requires Operator Credentials Before Live Cloud Polling:**
  - `DEYE_APP_ID`, `DEYE_APP_SECRET`, `DEYE_ACCESS_TOKEN` (or tenant Vendor Cloud Account)
  - `VICTRON_VRM_TOKEN` (or tenant Vendor Cloud Account)
  - `SOLIS_CLOUD_KEY_ID`, `SOLIS_CLOUD_KEY_SECRET` (or tenant Vendor Cloud Account)
  - `GROWATT_OPENAPI_TOKEN` (or tenant Vendor Cloud Account)
  - `HUAWEI_NORTHBOUND_USERNAME`, `HUAWEI_NORTHBOUND_SYSTEM_CODE` (or tenant Vendor Cloud Account)
  - `SUNGROW_APP_KEY`, `SUNGROW_ACCESS_KEY`, `SUNGROW_BEARER_TOKEN` (or tenant Vendor Cloud Account)
  - `MQTT_BROKER_URL` (+ TLS/auth credentials) for live MQTT broker connection and local gateway L2 Modbus-over-MQTT dispatch.
- **Hardware Validation Required Before Production L2 Rollout:** Live bench validation on physical inverter + Wi-Fi logger / RS485-to-MQTT gateway hardware per manufacturer firmware revision prior to enabling write operations in production.
