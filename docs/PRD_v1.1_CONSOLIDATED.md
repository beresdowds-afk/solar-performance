# Solar Performance Intelligence — Consolidated PRD & System Architecture Specification (v1.1)

**Document Version:** 1.1 (Consolidated v1.0 Baseline + v1.1 Commercial Onboarding, Identity, Auth, Subscriptions, Multi-Tenant Provisioning & PWA Addendum)  
**Product Name:** Solar Performance Intelligence (*Understand. Diagnose. Optimise.*)  
**Central Operating Orchestrator:** LYRA  
**Immutable Governing Policy:** `/PLATFORM_POLICY.md`

---

## 1. Governing Platform Policy (Immutable)

> "Solar Performance Intelligence is a LYRA-centred autonomous solar technical-support and performance intelligence platform. LYRA is the central operating orchestrator responsible for understanding customer problems, coordinating specialist technical services, investigating evidence, generating and validating diagnoses, managing safe resolutions, verifying outcomes and escalating cases to human technicians. All specialist modules exist to provide LYRA with reliable technical intelligence or to execute authorised operational workflows. Deterministic engineering, manufacturer operating limits, tenant authorization and independent safety policies remain authoritative and cannot be overridden by the AI model."

**Precedence Rule:** Where any external specification or addendum uses illustrative names, **Solar Performance Intelligence** and **LYRA** remain authoritative across all code, UI, API contracts, documentation, and brand manifests. Safety gates, deterministic engineering limits, manufacturer operating envelopes, and tenant/RBAC authorization are strictly non-overridable by LYRA or subscription states.

---

## 2. Executive Summary & Platform Scope

Solar Performance Intelligence serves three primary persona classes through a unified, multi-tenant web and Progressive Web App (PWA) platform:

1. **Installer / O&M Organisations (`ORGANISATION` scope):** Manage fleets of residential, commercial, and hybrid solar installations, Digital Twin configurations, real-time/manual telemetry, LYRA autonomous/shadow-mode diagnostics, field service work orders, warranties, preventive maintenance, and team RBAC.
2. **System Owners / Direct Customers (`CUSTOMER` scope):** View strictly grant-scoped performance intelligence for their own solar installation(s), log manual/OCR readings, submit LYRA support cases (including offline draft capture), and track customer-visible resolutions without access to internal tenant operations.
3. **Platform Governance Operators (`platform_admin`, `knowledge_curator`):** Curate the shared Equipment Knowledge Repository (approve/reject/quarantine/supersede), govern multi-tenant policies, oversee safety escalations, manage plans/subscriptions/overrides, and execute time-bound, purpose-bound, audited support elevations.

---

## 3. Core Solar Intelligence & LYRA Orchestration Architecture (v1.0 Baseline Preserved)

### 3.1 LYRA Diagnostic State Machine & Evidence Grounding
- **State Machine:** `RECEIVED -> SAFETY_SCREEN -> CONTEXT_ASSEMBLY -> EVIDENCE_GATHERING -> ENGINEERING_ANALYSIS -> HYPOTHESIS_TESTING -> SAFE_RESOLUTION | ESCALATED -> CLOSED`.
- **Independent Safety Gate (Non-Overridable):** Screens every intake message and telemetry fault for electrical/thermal hazards (burning smell, smoke, arcing, battery swelling/thermal runaway, water ingress, shock hazard, Voc exceedance). On trigger, ordinary customer troubleshooting halts immediately, autonomy drops to L3 escalation, and an emergency field Work Order is auto-generated.
- **Deterministic Engineering Engine (`server/engineering.ts`):** Authoritative calculations for PV expected yield (`calculatePvExpectedOutput`), cold-temperature Voc / MPPT string limits (`calculateStringVocLimits`), LiFePO4/Lead-Acid battery autonomy (`calculateBatteryAutonomy`), continuous/surge load headroom (`calculateLoadHeadroom`), equipment compatibility (`checkEquipmentCompatibility`), and system performance balance (`analyzeSystemPerformanceBalance`). Every calculation persists immutable inputs, units, assumptions, outputs, and constraint violations in `calculation_runs`.
- **Autonomy & Shadow Mode Controls:** Tenant-configurable `shadow_mode` holds LYRA customer replies in `pending_human_approval` until an authorised `installer_principal`, `support_agent`, or `platform_admin` reviews/edits and approves delivery. Tenant autonomous ceiling is strictly capped at `L0`/`L1`; L2 remote configuration commands require explicit bounded parameter validation (`REMOTE_PARAM_BOUNDS`) plus Principal/Admin approval with idempotent execution and rollback.

### 3.2 Digital Twin, Telemetry, Knowledge Governance & Field Operations
- **Installation Digital Twin:** Versioned `installations`, `load_items`, and `installation_revisions` tracking site topology, string arrays, battery chemistry/DoD/SoH, inverter ratings, and weather/irradiance baselines.
- **Equipment Knowledge Repository (EKR):** Strict separation between tenant-private documents and shared manufacturer knowledge. Shared submissions require explicit contributor rights confirmation (EKR-011), SHA-256 duplicate detection (EKR-009), and mandatory Curator/Admin review (`pending_review -> approved | rejected | quarantined | superseded`).
- **Telemetry & MQTT ACLs:** Adapter ingestion (`server/telemetryAdapters.ts`) enforces per-device MQTT topic ACLs (`tenants/{tenantId}/devices/{serial}/telemetry`), credential fingerprint validation, freshness SLAs, and anomaly alerting.
- **Field Service, Warranty & Predictive Fleet Analytics:** Work order dispatch with mandatory root-cause/corrective-action closure rules (FSM-003/004), proof-of-purchase gated warranty claims (FSM-005), preventive maintenance schedules (FSM-006), and cohort performance analytics (`server/analytics.ts`).

---

## 4. Identity, Authentication & Access Control Architecture (v1.1)

### 4.1 Canonical User Identity (`platform_users`, `user_contacts`, `user_identities`)
- One canonical `platform_users` record per person, supporting multiple verified sign-in methods (`email_password`, `phone_otp`, `google_oidc`) and dual-purpose personas (`organisation`, `customer`, `dual`).
- **Independent Contact Verification:** Email (`user_contacts.contact_type = 'email'`) and E.164 normalized phone (`contact_type = 'phone'`) verification statuses are tracked independently; verifying a phone OTP never marks an email address verified and vice versa.
- **Collision-Safe Linking (No Silent Auto-Merge):** Contacts belong to a single canonical user. Cross-account collisions are rejected (`409`); additional providers/contacts require authenticated explicit linking via `/api/v1/auth/identities/link`.
- **Password & Token Security:** Passwords hashed with Node `crypto.scrypt` (`salt:hash`, timing-safe comparison). Single-use verification tokens and 6-digit OTPs stored exclusively as SHA-256 hashes with strict expiry, attempt caps (max 5), and single-use redemption.

### 4.2 Sessions, CSRF, MFA & Rate Limiting
- **Session Cookies & CSRF:** Signed HttpOnly session cookies (`sp_session`) with `SameSite=None; Secure; Partitioned` over HTTPS (and `SameSite=Lax` on localhost HTTP). Cookie-authenticated state-changing requests (`POST`, `PATCH`, `PUT`, `DELETE`) require matching `X-CSRF-Token` verified against `user_sessions.csrf_token_hash`.
- **Account Status Enforcement:** `SUSPENDED`, `LOCKED`, and `DEACTIVATED` accounts are blocked from both new authentication (`/login`, `/phone/otp/verify`) and existing session resolution (`resolveCookieSession()`), with immediate session & push subscription revocation on suspension.
- **TOTP Multi-Factor Authentication (`user_mfa_methods`):** RFC 6238 SHA-1 6-digit TOTP with AES-256-GCM encrypted secrets, single-use hashed recovery codes, and session rotation (`rotateUserSession`) upon verification (`POST /api/v1/auth/mfa/enroll`, `POST /api/v1/auth/mfa/verify`).
- **Abuse Controls:** Sliding-window rate limiting enforced on registration, login, checkout creation, and device registration (`429 RATE_LIMITED`). Ephemeral cryptographic fallback secrets via `crypto.randomBytes()` ensure zero hardcoded production secrets.

---

## 5. Multi-Tenant Provisioning, Onboarding & Isolation Boundaries (v1.1)

### 5.1 Idempotent Organisation Provisioning (`provisionOrganisationIdempotent`)
- `POST /api/v1/organisations` accepts an `Idempotency-Key` header and atomically executes inside a single database transaction:
  1. Creates `tenants` and `organisation_profiles` records (`shadow_mode = 1`, `autonomy_max_level = 'L1'` safe defaults).
  2. Assigns the creator as `installer_principal` in `organisation_memberships` and synchronizes `tenant_users`.
  3. Initializes a 14-day UTC trial (`plan-org-growth`, `TRIALING`) in `subscriptions`.
  4. Persists step-by-step audit checkpoints in `provisioning_runs` and emits a transactional `ORGANISATION_PROVISIONED` event into `outbox_events`.
- Replaying the same `Idempotency-Key` for the same user returns the original organisation without duplicating tenants, memberships, or trials.

### 5.2 Strictly Enforced RBAC & Isolation Boundaries
- **Cross-Tenant Isolation (TEN-001/002):** Every tenant-scoped endpoint verifies active `organisation_memberships` (or explicit platform governance role). Cross-tenant IDOR attempts on subscriptions, billing events, domains, invitations, or operational records return `403`.
- **Technician Role Boundary (TEN-005):** `technician` users on `GET /api/work-orders` and `PATCH /api/work-orders/:id` are strictly scoped to `assigned_technician_id = actor_user_id`.
- **Customer Isolation (TEN-007):**
  - Unlinked authenticated customers (zero active `installation_access_grants`) resolve to an isolated `__customer_unlinked__` context and observe 0 installations, 0 cases, and 0 warranties.
  - Linked customers access ONLY installations, support cases, warranties, and maintenance schedules covered by an `ACTIVE` `installation_access_grants` row.
  - Customer `GET /api/cases/:id` filters `case_messages` strictly to `visibility = 'customer_visible'`.
  - Customers receive `403 CUSTOMER_ACCESS_DENIED` on all internal operational endpoints (`/api/work-orders`, `/api/audit-events`, `/api/telemetry/*`, `/api/remote-commands`, `/api/analytics/fleet`, warranty/maintenance mutations).
- **Time-Bound, Purpose-Bound Support Elevation (TEN-010):** `platform_admin` cross-tenant support interventions are recorded in `support_elevations` with mandatory justification (>= 10 chars), optional ticket reference, bounded TTL (5–240 minutes), explicit revocation (`POST /api/v1/admin/support-elevations/:id/revoke`), and immutable audit events.

---

## 6. Commercial Subscriptions, Webhooks & Entitlements (v1.1)

### 6.1 Plan Catalog & Lifecycle
- Scoped plans (`ORGANISATION` and `CUSTOMER`) stored in `plans` (`plan-org-starter`, `plan-org-growth`, `plan-org-enterprise`, `plan-cust-free`, `plan-cust-plus`).
- Lifecycle endpoints: `GET /api/v1/plans`, `GET /api/v1/subscriptions/current`, `GET /api/v1/subscriptions/:id`, `GET /api/v1/subscriptions/:id/invoices`, `POST /api/v1/subscriptions/checkout`, `POST /api/v1/subscriptions/:id/change-plan`, `POST /api/v1/subscriptions/:id/cancel`, `GET /api/v1/usage/current`.
- Billing history (`billing_events`, `invoices`) is strictly filtered to subscriptions owned by the authenticated caller's scope—eliminating cross-tenant billing telemetry exposure.

### 6.2 Verified Payment Webhooks & Entitlement Evaluation
- Checkout creation produces a `PENDING` invoice and never activates paid status prematurely.
- `POST /api/v1/webhooks/payments/:provider` verifies HMAC-SHA256 signatures over raw request bodies (`crypto.timingSafeEqual`), rejects invalid signatures with `401`, persists `billing_events` idempotently by `(provider, provider_event_id)`, settles invoices/subscriptions atomically, and emits `SUBSCRIPTION_SETTLED` to `outbox_events`.
- **Entitlement Precedence (`evaluateEntitlement`):**
  1. Active time-bound `entitlement_overrides` (highest priority, Super Admin audited).
  2. Active / Trialing / Grace-Period subscription plan features & numeric limits (`subscriptions` + `plans`).
  3. Safe fallback denial for expired/unsubscribed commercial features.
- **Commercial vs. Safety Boundary (BILL-010 / Section 17):** Server-side entitlement gating is enforced on commercial features (e.g., `POST /api/telemetry/integrations` requires `advanced_telemetry` -> `402 SUBSCRIPTION_ENTITLEMENT_REQUIRED`). Safety escalations, emergency LYRA triage, and active customer support access are **never** blocked by billing status.

---

## 7. Origin-Scoped PWA, Offline Draft Queue & Device Lifecycle (v1.1)

- **Origin-Scoped Manifest (`GET /manifest.webmanifest`):** Resolves `Host` / `X-Forwarded-Host` against `tenant_domains` (`verification_status = 'VERIFIED'`). Verified custom domains receive tenant-branded name, theme color, and icons; unverified or spoofed domains safely fall back to default **Solar Performance Intelligence** branding (PWA-003/004).
- **Verified Custom Domain Ownership:** `GET/POST /api/v1/organisations/:orgId/domains` and `POST /api/v1/organisations/:orgId/domains/:domainId/verify` enforce Principal/Admin ownership and timing-safe TXT challenge verification.
- **Offline Support Case Draft Queue (PWA-009):** `src/pwa/offlineDrafts.ts` and `LyraDiagnosticView.tsx` allow customers/staff to capture support case drafts offline and sync them automatically upon reconnection using `Idempotency-Key` backed by `case_idempotency_keys` on `POST /api/cases`. Remote inverter commands are **never** queued offline.
- **Private Device Logout Purge (PWA-007):** Logout calls `/api/v1/auth/logout` and executes `clearUserLocalState()` to purge all `sp_*` localStorage keys (including offline drafts), `sessionStorage`, and non-shell CacheStorage buckets.
- **Device & Encrypted Push Lifecycle:** `POST /api/v1/devices/register`, `POST /api/v1/push/subscriptions`, and `DELETE /api/v1/push/subscriptions/:id` encrypt push subscription secrets at rest using AES-256-GCM (`server/pwa.ts`).

---

## 8. Observability, Request Tracing & API Standards

- **Correlation IDs:** Global Express middleware validates/generates `X-Request-ID` on every incoming request and echoes `X-Request-ID` in every response header.
- **Immutable Audit Trail:** Security, identity, tenant policy, knowledge curation, remote command, subscription, and support-elevation events persist to `audit_events`.
- **Transactional Outbox:** `outbox_events` records atomic provisioning and billing settlement domain events for downstream asynchronous workers.
