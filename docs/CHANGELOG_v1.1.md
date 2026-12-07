# Version 1.1 Change Log, Forensic Audit Disposition & Open Decisions Register

**Product:** Solar Performance Intelligence (Orchestrator: LYRA)  
**Governing Policy:** `/PLATFORM_POLICY.md`  
**Reference Specification:** Version 1.1 Addendum (Onboarding, Identity, Authentication, Subscriptions, Tenant Provisioning, and PWA Specification)

---

## 1. Conflict Resolutions & Policy Precedence

| Conflict / Topic | Addendum Reference | Resolution Applied | Rationale |
| :--- | :--- | :--- | :--- |
| **Product & AI Orchestrator Naming** | Addendum uses illustrative brand names ("Solar Intelligence Hub", "NORA") | Preserved **Solar Performance Intelligence** and **LYRA** across all code, manifests, UI, and documentation | `/PLATFORM_POLICY.md` is immutable and non-negotiable. |
| **Billing vs. Safety Enforcement** | BILL-010 server-side entitlement checks | Enforced `402 SUBSCRIPTION_ENTITLEMENT_REQUIRED` on commercial features (`POST /api/telemetry/integrations` -> `advanced_telemetry`); **never** applied to safety escalations or support cases | Preserves deterministic safety precedence (`PLATFORM_POLICY.md` & Addendum Section 17 Principle #10). |
| **Cookie Flags in Iframe vs. Localhost** | Secure `HttpOnly` session cookies | Emits `HttpOnly; SameSite=None; Secure; Partitioned` over HTTPS and `HttpOnly; SameSite=Lax` on localhost HTTP | Ensures cross-origin AI Studio iframe compatibility without breaking local HTTP development or automated tests. |
| **Secret Fallbacks** | No hardcoded secrets | Replaced hardcoded fallback strings in `identity.ts`, `pwa.ts`, and `subscriptions.ts` with ephemeral `crypto.randomBytes()` when env vars are unset | Eliminates hardcoded secret material while keeping zero-config dev boot intact. |

---

## 2. Repository Forensic Audit & Remediation Summary

### 2.1 Verified Already Implemented (Preserved Without Duplication)
- v1.0 Solar Intelligence core: Digital Twin (`installations`, `load_items`, `installation_revisions`), Deterministic Engineering Engine (`server/engineering.ts`), LYRA Orchestrator & Safety Gate (`server/lyra.ts`), Shared Equipment Knowledge Repository governance (EKR-004/005/009/011), MQTT ACL Telemetry Ingestion (`server/telemetryAdapters.ts`), Field Operations / Work Orders / Warranties / Maintenance, Controlled Remote Commands (L2 bounds + rollback), Predictive Fleet Analytics (`server/analytics.ts`), and Super Admin Portal (`server/adminRoutes.ts` + `SuperAdminView.tsx`).
- v1.1 Foundations: `platform_users`, `user_contacts`, `user_identities`, `verification_challenges`, `user_sessions`, `organisation_profiles`, `organisation_memberships`, `organisation_invitations`, `installation_access_grants`, `plans`, `subscriptions`, `invoices`, `billing_events`, `tenant_domains`, `tenant_brand_profiles`, `push_subscriptions`, `pwa_install_events`, plus Landing Page (`LandingPage.tsx`) and Account/Billing/PWA UI views.

### 2.2 Security & Isolation Defects Remediated (Amendments)
1. **Hardcoded Fallback Secrets Removed (`server/identity.ts`, `server/pwa.ts`, `server/subscriptions.ts`):** Replaced static fallback strings for session signing, push AES-256-GCM encryption, and payment webhook HMAC secrets with ephemeral `crypto.randomBytes(32)` values when environment variables are absent.
2. **Cross-Tenant IDOR Vulnerabilities Closed (`server/v1Routes.ts`):**
   - `POST /api/v1/subscriptions/:id/cancel` and `POST /api/v1/subscriptions/sandbox-settle` now enforce strict ownership/principal verification (`verifySubscriptionOwnership()`).
   - `GET /api/v1/subscriptions/current` now verifies org membership/persona scope and filters `billing_events` strictly to the caller's own subscription IDs.
   - `GET /api/v1/entitlements/current` now enforces caller org membership / scope authorization.
   - `GET/POST /api/v1/organisations/:orgId/domains` and `POST .../verify` now require org membership (Principal/Admin for writes) and use `crypto.timingSafeEqual` for challenge token verification.
3. **Unlinked Customer Data Leak Fixed (`server.ts`):** Authenticated customers with zero active `installation_access_grants` previously defaulted to `tenant-helios-ng`. Changed fallback to isolated `'__customer_unlinked__'` so unlinked customers observe zero tenant installations, cases, or warranties.
4. **Customer Isolation Hardened (TEN-007, `server.ts`):**
   - Scoped `GET /api/cases`, `POST /api/cases`, `GET /api/cases/:id`, `POST /api/cases/:id/messages`, `POST /api/cases/:id/diagnose`, `POST /api/installations/:id/loads`, `POST /api/installations/:id/manual-reading`, and `GET /api/operations/maintenance-warranty` strictly to active `installation_access_grants` for `customer` role.
   - Filtered `GET /api/cases/:id` messages to `visibility = 'customer_visible'` for customers.
   - Blocked `customer` role (`403`) from internal endpoints: `/api/work-orders`, `/api/audit-events`, `/api/telemetry/*`, `/api/remote-commands`, `/api/analytics/fleet`, and warranty/maintenance mutations.
5. **Technician Scope Enforced (TEN-005, `server.ts`):** Scoped `GET /api/work-orders` and `PATCH /api/work-orders/:id` to `assigned_technician_id = actor_user_id` for `technician` users.
6. **Suspended/Locked Account Enforcement (`server/identity.ts`, `server/v1Routes.ts`):** Blocked `SUSPENDED`, `LOCKED`, and `DEACTIVATED` accounts in `resolveCookieSession()`, `POST /api/v1/auth/login`, and `POST /api/v1/auth/phone/otp/verify` (`403 ACCOUNT_LOCKED_OR_SUSPENDED`).
7. **Rate Limiting Added (`server/v1Routes.ts`):** Added sliding-window rate limits (`429 RATE_LIMITED`) on `/api/v1/auth/register`, `/api/v1/auth/login`, `/api/v1/subscriptions/checkout`, and `/api/v1/devices/register`.

### 2.3 Missing v1.1 Capabilities Added (Additions)
1. **Database Schema Additions (`server/db.ts`):**
   - `user_mfa_methods` (TOTP encrypted secrets + hashed recovery codes)
   - `entitlement_overrides` (Super Admin time-bound feature/limit overrides)
   - `outbox_events` (transactional outbox for provisioning and billing events)
   - `support_elevations` (time-bound, purpose-bound, audited cross-tenant support elevations)
   - `case_idempotency_keys` (idempotent offline draft case submission)
2. **TOTP MFA & Session Rotation (`server/identity.ts`, `server/v1Routes.ts`):**
   - `POST /api/v1/auth/mfa/enroll` and `POST /api/v1/auth/mfa/verify` (RFC 6238 TOTP + AES-256-GCM at-rest encryption + `rotateUserSession()`).
   - `GET /api/v1/auth/me` now surfaces `mfa_status` and `mfa_verified`.
3. **Missing REST v1.1 Endpoints (`server/v1Routes.ts`, `server/adminRoutes.ts`):**
   - `GET /api/v1/organisations/:orgId`, `PATCH /api/v1/organisations/:orgId`
   - `DELETE /api/v1/organisations/:orgId/invitations/:invId`
   - `DELETE /api/v1/installations/:installationId/access-grants/:grantId`
   - `GET /api/v1/subscriptions/:id`, `GET /api/v1/subscriptions/:id/invoices`, `POST /api/v1/subscriptions/:id/change-plan`
   - `GET /api/v1/usage/current`
   - `POST /api/v1/devices/register`
   - `GET/POST /api/v1/admin/support-elevations` & `POST /api/v1/admin/support-elevations/:id/revoke` (TEN-010)
   - `GET/POST /api/v1/admin/entitlement-overrides` (BILL-009)
4. **Transactional Outbox & Entitlement Override Precedence (`server/subscriptions.ts`):**
   - `evaluateEntitlement()` checks active `entitlement_overrides` first before plan limits.
   - Atomic `outbox_events` emission inside `provisionOrganisationIdempotent()` and `processVerifiedPaymentWebhook()`.
5. **Correlation ID Propagation (`server.ts`):** Global `X-Request-ID` middleware attached to all responses.
6. **PWA Offline Draft Queue & Private Logout Purge (`src/pwa/offlineDrafts.ts`, `src/components/LyraDiagnosticView.tsx`, `src/components/AccountAuthView.tsx`):**
   - Offline support case draft persistence with `Idempotency-Key` auto-sync on reconnection (PWA-009). Remote commands are never queued offline.
   - `clearUserLocalState()` purges localStorage (`sp_*`), sessionStorage, and non-shell CacheStorage buckets on logout (PWA-007).

---

## 3. Product-Owner, Legal & Commercial Governance Register (OD-01 – OD-08 — Resolved & Enforced)

All eight previously open decisions from Addendum Section 16 have been implemented as live, auditable backend engines backed by the `platform_governance_policies` registry (editable by `platform_admin` via `GET /api/v1/admin/governance/status` and `PATCH /api/v1/admin/governance/policies/:key`):

| ID | Category | Status | Live Production Implementation |
| :--- | :--- | :--- | :--- |
| **OD-01** | Payments & Regional VAT | **ENFORCED** | **Paystack** (`https://api.paystack.co`) and **OPay** (`POST /api/v1/international/cashier/create` + `status` + HMAC-SHA512 webhooks) with separate `test` and `live` server-side credentials (`server/payments.ts`). Authoritative regional VAT calculation (`NG` 7.5%, `GH` 15%, `KE` 16%, `ZA` 15%, `GB` 20%, `DE` 19%, `US` 0%) applied server-side inside `POST /api/v1/subscriptions/checkout` and exposed via `GET /api/v1/governance/regional-pricing` (`server/governance.ts`). |
| **OD-02** | Commercial Pricing, Overage & Grace | **ENFORCED** | Editable `plans` catalog, deterministic mid-cycle proration ledger (`proration_adjustments` + OPEN/CREDIT_NOTE invoices), configurable `BILLING_GRACE_DAYS` (`7` days default), automated suspension sweep (`server/lifecycleWorker.ts`), audited `entitlement_overrides`, and immutable safety non-gating. |
| **OD-03** | Trial Duration & Repeat-Trial Anti-Abuse | **ENFORCED** | Configurable `TRIAL_DURATION_DAYS` (`14` calendar days UTC default) with SHA-256 hashed fingerprinting across email, non-webmail corporate domain, legal entity name, and support phone (`trial_eligibility_claims`). Repeat trials provision as `TRIAL_EXPIRED` (logged as `REPEAT_TRIAL_BLOCKED`) while keeping safety and support unrestricted (`server/governance.ts`, `server/subscriptions.ts`). |
| **OD-04** | Country SMS, Email, WhatsApp & OTP | **ENFORCED** | **Sendchamp** (`https://api.sendchamp.com/api/v1`) covering SMS (`POST /sms/send`), Email (`POST /email/send`), WhatsApp text/template (`POST /whatsapp/message/send`), and OTP verification (`POST /verification/create` + `/verification/confirm`), paired with country-by-country SMS routing (`NG` DND, `GH`/`KE`/`ZA`/`UG`/`GB`/`US` international) in `resolveCountryMessagingRoute()` (`server/sendchamp.ts`, `server/governance.ts`). |
| **OD-05** | NDPA 2023 & GDPR Privacy / Retention | **ENFORCED** | Self-service DSAR data portability export (`GET /api/v1/privacy/export`), 30-day SLA account erasure requests (`POST /api/v1/privacy/erasure-requests`), Super Admin irreversible PII anonymisation (`POST /api/v1/admin/privacy/erasure-requests/:id/execute`) preserving immutable electrical safety & financial ledgers, and automated retention purge jobs (`runDataRetentionPurge()` scheduled in `lifecycleWorker.ts` + `POST /api/v1/admin/privacy/retention-purge`). |
| **OD-06** | Mandatory Admin MFA & Elevation | **ENFORCED** | RFC 6238 TOTP MFA (`AES-256-GCM` at rest) + session rotation mandatory for `platform_admin` in production (`REQUIRE_ADMIN_MFA`, defaults `true` in `NODE_ENV=production`) alongside time-bound, purpose-bound cross-tenant `support_elevations` middleware (`TEN-010`). |
| **OD-07** | Custom Domain Live DNS & Edge TLS | **ENFORCED** | Live authoritative DNS TXT (`_solar-verify.<hostname>`) and CNAME resolution via `node:dns/promises` paired with **GO54** WHMCS / cPanel AutoSSL edge TLS provisioning and certificate status tracking (`domain_tls_certificates`, `server/go54Domains.ts`). |
| **OD-08** | Native Mobile Store Packaging | **ENFORCED** | Production origin-scoped PWA + VAPID Web Push (`web-push` + `sw-sync.js`) + Android TWA Digital Asset Links (`GET /.well-known/assetlinks.json`), iOS Universal Links (`GET /.well-known/apple-app-site-association`), and `capacitor.config.json` for Play Store & App Store wrapping. |

### 3.1 Transactional Outbox Consumer & Demo Seed Separation (v1.2 Production Hardening)
- **Transactional Outbox Consumer (`server/outboxConsumer.ts`):** Background worker (`startOutboxWorker()`) polls unpublished `outbox_events` and dispatches them to HMAC-SHA256 signed HTTPS webhooks (`webhook_endpoints`, protected by strict public-host HTTPS validation), Sendchamp transactional email (`/email/send`), and the VAPID Web Push queue, recording every attempt in `outbox_deliveries` with 5-attempt retry and dead-letter tracking.
- **Demo Seed Separation (`server/seed.ts`, `server/config.ts`):** Essential catalog data (`plans` + `platform_governance_policies`) seeds unconditionally via `seedEssentialCatalogIfEmpty()`. Demonstration tenants, installations, synthetic historical telemetry, cases, and warranties are strictly gated behind `SEED_DEMO_DATA` (defaults to `false` in `NODE_ENV=production`) and can be cleanly removed via `POST /api/v1/admin/demo-data/purge` with explicit confirmation.

