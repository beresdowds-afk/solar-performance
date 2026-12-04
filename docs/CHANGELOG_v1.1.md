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

## 3. Open Product-Owner Decisions Register (Addendum Section 16)

The following commercial, legal, and vendor-selection items remain **explicitly open for Product Owner / Legal / Finance sign-off** and have intentionally NOT been hardcoded as permanent policy:

| ID | Category | Open Decision | Current Safe Implementation Default |
| :--- | :--- | :--- | :--- |
| **OD-01** | Payments & Billing | Primary production payment gateway(s) by launch region (e.g., Paystack/Flutterwave for NG/West Africa vs. Stripe for global markets) and local tax/VAT invoice rules | Provider-agnostic signed webhook contract (`/api/v1/webhooks/payments/:provider`) + non-production sandbox settlement mode |
| **OD-02** | Commercial Pricing | Final NGN/USD/EUR plan prices, annual discount rates, overage billing mechanics, and grace period duration after failed renewal | Seeded editable plan catalog (`plans`) with Super Admin price/status controls + `entitlement_overrides` |
| **OD-03** | Trial Policy | Exact free-trial duration (14 vs. 30 days), eligibility rules for repeat trials per tax ID/domain, and post-trial read-only vs. feature-downgrade matrix | 14-day UTC trial on `plan-org-growth` with commercial telemetry gated on expiry and safety/support never blocked |
| **OD-04** | SMS / WhatsApp OTP Vendor | Production SMS/WhatsApp OTP delivery provider (e.g., Termii, Twilio, Meta WhatsApp Cloud API) and sender ID approvals per country | Pluggable verification transport with non-production sandbox inbox gated behind env flag |
| **OD-05** | Legal & Privacy | Final jurisdiction-specific Terms of Service, Privacy Policy, NDPA/GDPR data retention windows, and data-deletion SLA timelines | Consent policy version (`2026-11-v1.1`) recorded server-side at registration |
| **OD-06** | MFA Enforcement Policy | Whether TOTP MFA is mandatory for all `platform_admin` and `installer_principal` accounts at login or enforced on step-up actions (e.g., L2 remote commands, billing changes) | TOTP MFA enrollment, verification, recovery codes, and session rotation are live; mandatory enforcement toggle awaits policy sign-off |
| **OD-07** | Custom Domain TLS Automation | Production edge/CDN TLS certificate provisioning pipeline (e.g., Cloud Load Balancer / Cloudflare for SaaS) for verified `tenant_domains` | Domain ownership TXT challenge verification and Host-based manifest resolution are live |
| **OD-08** | Native Mobile Packaging | Whether to publish wrapped TWA/Capacitor store listings in addition to the installable origin-scoped PWA | Installable PWA with dynamic manifest, offline draft sync, and Web Push lifecycle is live |
