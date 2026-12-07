import React, { useEffect, useState } from 'react';
import {
  UserCheck,
  Mail,
  Phone,
  ShieldCheck,
  Building2,
  Link2,
  KeyRound,
  LogOut,
  CheckCircle2,
  AlertTriangle,
  UserPlus,
  Send,
} from 'lucide-react';
import { apiFetch, setApiSession, setCsrfToken } from '../api';
import { clearUserLocalState } from '../pwa/offlineDrafts';
import type { Installation, PlatformUserProfile, UserRole } from '../types';

interface AuthProvidersInfo {
  google_oidc_configured: boolean;
  google_oidc_redirect_uri?: string;
  email_password_enabled: boolean;
  phone_otp_enabled: boolean;
  sendchamp_configured?: boolean;
  sandbox_verification_inbox_enabled: boolean;
  webhook_signing_fingerprint: string;
  rate_limit_backend?: string;
}

interface OrganisationRow {
  organisation_id: string;
  legal_name: string;
  display_name: string;
  role_key: UserRole;
  onboarding_stage: string;
  completed_stages: string[];
  service_regions: string;
  support_email: string;
  support_phone: string;
  timezone: string;
  currency: string;
  subscription_status?: string;
  plan_name?: string;
  trial_started_at?: string;
  trial_ends_at?: string;
}

interface ProvisioningStep {
  step_key: string;
  status: string;
  details: string;
  updated_at: string;
}

interface GrantRow {
  id: string;
  installation_id: string;
  user_id: string;
  user_name: string;
  relationship_type: string;
  status: string;
  starts_at: string;
}

export type AuthSubTab = 'signin' | 'register' | 'phone_otp' | 'reset_password';

interface Props {
  authenticatedProfile: PlatformUserProfile | null;
  installations: Installation[];
  onAuthChanged: () => Promise<void>;
  initialSubTab?: AuthSubTab;
  initialPurpose?: 'organisation' | 'customer' | 'dual';
  onEnterWorkspace?: () => void;
}

export const AccountAuthView: React.FC<Props> = ({
  authenticatedProfile,
  installations,
  onAuthChanged,
  initialSubTab = 'signin',
  initialPurpose = 'organisation',
  onEnterWorkspace,
}) => {
  const [providers, setProviders] = useState<AuthProvidersInfo | null>(null);
  const [authSubTab, setAuthSubTab] = useState<AuthSubTab>(initialSubTab);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // Registration & Verification state
  const [regName, setRegName] = useState('');
  const [regPurpose, setRegPurpose] = useState<'organisation' | 'customer' | 'dual'>(initialPurpose);
  const [regMethod, setRegMethod] = useState<'email_password' | 'phone_otp'>('email_password');
  const [regEmail, setRegEmail] = useState('');
  const [regPhone, setRegPhone] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [regTerms, setRegTerms] = useState(true);

  useEffect(() => {
    setAuthSubTab(initialSubTab);
  }, [initialSubTab]);

  useEffect(() => {
    setRegPurpose(initialPurpose);
  }, [initialPurpose]);
  const [pendingVerify, setPendingVerify] = useState<{
    channel: 'email_verify' | 'phone_otp';
    destination: string;
    expiresAt: string;
  } | null>(null);
  const [verifyCode, setVerifyCode] = useState('');

  // Sign-In state
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');

  // Phone OTP Sign-In state
  const [otpPhone, setOtpPhone] = useState('');
  const [otpChannel, setOtpChannel] = useState<'sms' | 'whatsapp'>('sms');
  const [otpRequested, setOtpRequested] = useState(false);
  const [otpCode, setOtpCode] = useState('');

  // Forgot/Reset Password state
  const [resetEmail, setResetEmail] = useState('');
  const [resetToken, setResetToken] = useState('');
  const [resetNewPassword, setResetNewPassword] = useState('');
  const [resetSent, setResetSent] = useState(false);

  // Authenticated Workspace State
  const [orgs, setOrgs] = useState<OrganisationRow[]>([]);
  const [newOrgLegalName, setNewOrgLegalName] = useState('');
  const [newOrgDisplayName, setNewOrgDisplayName] = useState('');
  const [newOrgRegions, setNewOrgRegions] = useState('Lagos, Ogun');
  const [lastProvisionSteps, setLastProvisionSteps] = useState<ProvisioningStep[]>([]);

  // Link Identity state
  const [linkPhone, setLinkPhone] = useState('');
  const [linkPhoneOtp, setLinkPhoneOtp] = useState('');
  const [linkPhonePending, setLinkPhonePending] = useState(false);
  const [linkEmail, setLinkEmail] = useState('');
  const [linkPassword, setLinkPassword] = useState('');

  // Onboarding update state
  const [selectedOrgId, setSelectedOrgId] = useState('');
  const [onboardStage, setOnboardStage] = useState('service_setup');
  const [onboardRegions, setOnboardRegions] = useState('');
  const [onboardSupportEmail, setOnboardSupportEmail] = useState('');

  // Invitations state
  const [inviteDest, setInviteDest] = useState('');
  const [inviteRole, setInviteRole] = useState<UserRole>('support_agent');
  const [createdInviteToken, setCreatedInviteToken] = useState('');
  const [acceptToken, setAcceptToken] = useState('');

  // Installation Claim & Access Grants
  const [claimInstId, setClaimInstId] = useState(installations[0]?.id || 'inst-lekki-res');
  const [claimRel, setClaimRel] = useState<'owner' | 'co_owner' | 'tenant_occupant' | 'facility_manager'>('owner');
  const [grantInstId, setGrantInstId] = useState(installations[0]?.id || 'inst-lekki-res');
  const [grants, setGrants] = useState<GrantRow[]>([]);

  // NDPA 2023 / GDPR Privacy & Data Portability (OD-05)
  const [erasureReason, setErasureReason] = useState('');
  const [privacyRequests, setPrivacyRequests] = useState<
    Array<{ id: string; request_type: string; status: string; sla_due_at: string; requested_at: string }>
  >([]);
  const [privacyBusy, setPrivacyBusy] = useState(false);

  useEffect(() => {
    apiFetch<AuthProvidersInfo>('/api/v1/auth/providers')
      .then(setProviders)
      .catch(() => {});
  }, []);

  // Listen for iframe-safe popup callback messages from Google OIDC
  useEffect(() => {
    const onOidcMessage = (event: MessageEvent) => {
      const origin = event.origin || '';
      if (
        origin !== window.location.origin &&
        !origin.endsWith('.run.app') &&
        !origin.includes('localhost') &&
        !origin.includes('127.0.0.1')
      ) {
        return;
      }
      if (event.data?.type === 'OIDC_AUTH_SUCCESS') {
        if (typeof event.data.csrf_token === 'string' && event.data.csrf_token) {
          setCsrfToken(event.data.csrf_token);
        }
        setNotice('Signed in with Google OIDC.');
        void onAuthChanged();
      } else if (event.data?.type === 'OIDC_AUTH_ERROR') {
        setError(String(event.data.message || 'Google OIDC sign-in failed.'));
      }
    };
    window.addEventListener('message', onOidcMessage);
    return () => window.removeEventListener('message', onOidcMessage);
  }, [onAuthChanged]);

  const loadAuthenticatedOrgState = async () => {
    if (!authenticatedProfile) {
      setOrgs([]);
      return;
    }
    try {
      const res = await apiFetch<{ data: { organisations: OrganisationRow[] } }>('/api/v1/organisations');
      setOrgs(res.data.organisations);
      if (res.data.organisations.length > 0 && !selectedOrgId) {
        setSelectedOrgId(res.data.organisations[0].organisation_id);
        setOnboardRegions(res.data.organisations[0].service_regions || '');
        setOnboardSupportEmail(res.data.organisations[0].support_email || '');
      }
    } catch {
      // Optional if customer only
    }
    try {
      const pRes = await apiFetch<{
        data: { requests: Array<{ id: string; request_type: string; status: string; sla_due_at: string; requested_at: string }> };
      }>('/api/v1/privacy/erasure-requests');
      setPrivacyRequests(pRes.data.requests || []);
    } catch {
      // Optional
    }
  };

  useEffect(() => {
    loadAuthenticatedOrgState();
  }, [authenticatedProfile?.user.id]);

  const fetchSandboxCode = async (destination: string, channel: string, setter: (val: string) => void) => {
    setError(null);
    try {
      const res = await apiFetch<{ item: { code: string; expiresAt: string } | null }>(
        `/api/v1/auth/sandbox-inbox?destination=${encodeURIComponent(destination)}&channel=${encodeURIComponent(channel)}`
      );
      if (!res.item) {
        setError('No pending verification code found in sandbox inbox for that contact.');
        return;
      }
      setter(res.item.code);
      setNotice(`Retrieved verification code from non-production sandbox transport (${channel}).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to read sandbox inbox.');
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setLoading(true);
    try {
      const res = await apiFetch<{
        data: {
          user_id: string;
          verification_channel: 'email_verify' | 'phone_otp';
          destination: string;
          expires_at: string;
        };
      }>('/api/v1/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          display_name: regName,
          purpose: regPurpose,
          method: regMethod,
          email: regMethod === 'email_password' ? regEmail : undefined,
          phone: regMethod === 'phone_otp' ? regPhone : undefined,
          password: regMethod === 'email_password' ? regPassword : undefined,
          country_code: 'NG',
          timezone: 'Africa/Lagos',
          locale: 'en-NG',
          accepted_terms: regTerms,
        }),
      });

      setPendingVerify({
        channel: res.data.verification_channel,
        destination: res.data.destination,
        expiresAt: res.data.expires_at,
      });
      setVerifyCode('');
      setNotice(`Account created (${res.data.user_id}). Verify ${res.data.destination} to activate your session.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Registration failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleRedeemPending = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingVerify) return;
    setError(null);
    setNotice(null);
    setLoading(true);
    try {
      if (pendingVerify.channel === 'email_verify') {
        const res = await apiFetch<{ data: { csrf_token: string; profile: PlatformUserProfile } }>(
          '/api/v1/auth/email/verify',
          {
            method: 'POST',
            body: JSON.stringify({ email: pendingVerify.destination, token: verifyCode }),
          }
        );
        setCsrfToken(res.data.csrf_token);
        if (res.data.profile.memberships[0]?.organisation_id) {
          setApiSession({
            tenantId: res.data.profile.memberships[0].organisation_id,
            userId: res.data.profile.user.id,
          });
        }
      } else {
        const res = await apiFetch<{ data: { csrf_token: string; profile: PlatformUserProfile } }>(
          '/api/v1/auth/phone/otp/verify',
          {
            method: 'POST',
            body: JSON.stringify({ phone: pendingVerify.destination, code: verifyCode }),
          }
        );
        setCsrfToken(res.data.csrf_token);
      }
      setPendingVerify(null);
      setVerifyCode('');
      setNotice('Contact verified and authenticated session established.');
      await onAuthChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Verification failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleEmailLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setLoading(true);
    try {
      const res = await apiFetch<{ data: { csrf_token: string; profile: PlatformUserProfile } }>(
        '/api/v1/auth/login',
        {
          method: 'POST',
          body: JSON.stringify({ email: loginEmail, password: loginPassword }),
        }
      );
      setCsrfToken(res.data.csrf_token);
      const orgId = res.data.profile.memberships[0]?.organisation_id || '';
      if (orgId) {
        setApiSession({ tenantId: orgId, userId: res.data.profile.user.id });
      }
      setNotice(`Signed in as ${res.data.profile.user.display_name}.`);
      await onAuthChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setLoading(false);
    }
  };

  const handlePhoneOtpRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ data: { message: string; destination: string } }>('/api/v1/auth/phone/otp/request', {
        method: 'POST',
        body: JSON.stringify({ phone: otpPhone, delivery_channel: otpChannel }),
      });
      setOtpRequested(true);
      setOtpPhone(res.data.destination);
      setNotice(res.data.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'OTP request failed.');
    }
  };

  const handlePhoneOtpVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ data: { csrf_token: string; profile: PlatformUserProfile } }>(
        '/api/v1/auth/phone/otp/verify',
        {
          method: 'POST',
          body: JSON.stringify({ phone: otpPhone, code: otpCode }),
        }
      );
      setCsrfToken(res.data.csrf_token);
      setOtpRequested(false);
      setOtpCode('');
      setNotice(`Signed in via verified phone OTP as ${res.data.profile.user.display_name}.`);
      await onAuthChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'OTP verification failed.');
    }
  };

  const handleGoogleSso = async () => {
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ data: { authorization_url: string } }>('/api/v1/auth/oidc/google/start');
      // Open Google's authorization URL directly in a popup so AI Studio iframe restrictions never block OAuth
      const popup = window.open(
        res.data.authorization_url,
        'google_oidc_popup',
        'width=560,height=680,noopener=no,noreferrer=no'
      );
      if (!popup) {
        setError('Popup blocked by browser. Please allow popups for this site and click Continue with Google again.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Google SSO could not start.');
    }
  };

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const res = await apiFetch<{ data: { message: string } }>('/api/v1/auth/password/forgot', {
        method: 'POST',
        body: JSON.stringify({ email: resetEmail }),
      });
      setResetSent(true);
      setNotice(res.data.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Reset request failed.');
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const res = await apiFetch<{ data: { message: string } }>('/api/v1/auth/password/reset', {
        method: 'POST',
        body: JSON.stringify({ email: resetEmail, token: resetToken, new_password: resetNewPassword }),
      });
      setResetSent(false);
      setResetToken('');
      setResetNewPassword('');
      setAuthSubTab('signin');
      setNotice(res.data.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Password reset failed.');
    }
  };

  const handleLogout = async () => {
    setError(null);
    try {
      await apiFetch('/api/v1/auth/logout', { method: 'POST' });
      setCsrfToken('');
      setOrgs([]);
      await clearUserLocalState();
      setNotice('Session revoked, cookies cleared, and device-local private state purged.');
      await onAuthChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Logout failed.');
    }
  };

  const handleProvisionOrg = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setLoading(true);
    try {
      const idemKey = `ui_org_${newOrgLegalName.trim().toLowerCase().replace(/\s+/g, '_')}`;
      const res = await apiFetch<{
        data: {
          organisation_id: string;
          status: string;
          idempotent_replay: boolean;
          steps: ProvisioningStep[];
          trial: { status: string; trial_ends_at: string };
        };
      }>('/api/v1/organisations', {
        method: 'POST',
        headers: { 'Idempotency-Key': idemKey },
        body: JSON.stringify({
          legal_name: newOrgLegalName,
          display_name: newOrgDisplayName,
          service_regions: newOrgRegions,
          country_code: 'NG',
          timezone: 'Africa/Lagos',
          currency: 'NGN',
        }),
      });

      setLastProvisionSteps(res.data.steps);
      setApiSession({
        tenantId: res.data.organisation_id,
        userId: authenticatedProfile?.user.id || '',
      });
      setNotice(
        `Organisation ${res.data.organisation_id} provisioned (${res.data.idempotent_replay ? 'idempotent replay' : 'fresh'}), 14-day UTC trial active until ${new Date(res.data.trial.trial_ends_at).toLocaleDateString()}.`
      );
      await onAuthChanged();
      await loadAuthenticatedOrgState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Organisation provisioning failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleSaveOnboarding = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedOrgId) return;
    setError(null);
    try {
      await apiFetch(`/api/v1/organisations/${selectedOrgId}/onboarding`, {
        method: 'PATCH',
        body: JSON.stringify({
          stage: onboardStage,
          service_regions: onboardRegions,
          support_email: onboardSupportEmail,
        }),
      });
      setNotice(`Onboarding stage "${onboardStage}" recorded for ${selectedOrgId}.`);
      await loadAuthenticatedOrgState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update onboarding.');
    }
  };

  const handleLinkPhone = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const res = await apiFetch<{ data: { challenge_sent?: boolean; linked?: boolean; destination?: string } }>(
        '/api/v1/auth/identities/link',
        {
          method: 'POST',
          body: JSON.stringify({
            type: 'phone_otp',
            phone: linkPhone,
            otp_code: linkPhonePending ? linkPhoneOtp : undefined,
          }),
        }
      );
      if (res.data.challenge_sent) {
        setLinkPhonePending(true);
        setLinkPhone(res.data.destination || linkPhone);
        setNotice(`OTP sent to ${res.data.destination || linkPhone}.`);
      } else if (res.data.linked) {
        setLinkPhonePending(false);
        setLinkPhoneOtp('');
        setNotice('Phone number verified and linked to your canonical account.');
        await onAuthChanged();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to link phone.');
    }
  };

  const handleLinkEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const res = await apiFetch<{ data: { destination: string } }>('/api/v1/auth/identities/link', {
        method: 'POST',
        body: JSON.stringify({ type: 'email_password', email: linkEmail, password: linkPassword }),
      });
      setPendingVerify({ channel: 'email_verify', destination: res.data.destination, expiresAt: '' });
      setNotice(`Verification token sent to ${res.data.destination}. Redeem it to complete linking.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to link email.');
    }
  };

  const handleSendInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedOrgId) return;
    setError(null);
    try {
      const res = await apiFetch<{ data: { token: string; role_key: string } }>(
        `/api/v1/organisations/${selectedOrgId}/invitations`,
        {
          method: 'POST',
          body: JSON.stringify({ destination: inviteDest, role_key: inviteRole }),
        }
      );
      setCreatedInviteToken(res.data.token);
      setNotice(`Invitation created for ${inviteDest} (${res.data.role_key}).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invitation creation failed.');
    }
  };

  const handleAcceptInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const res = await apiFetch<{ data: { organisation_id: string; role_key: string } }>(
        `/api/v1/invitations/${encodeURIComponent(acceptToken)}/accept`,
        { method: 'POST' }
      );
      setAcceptToken('');
      setNotice(`Joined ${res.data.organisation_id} as ${res.data.role_key}.`);
      await onAuthChanged();
      await loadAuthenticatedOrgState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to accept invitation.');
    }
  };

  const handleClaimInstallation = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const res = await apiFetch<{ data: { grant_id: string; message: string } }>('/api/v1/installations/claim', {
        method: 'POST',
        body: JSON.stringify({ installation_id: claimInstId, relationship_type: claimRel }),
      });
      setNotice(`${res.data.grant_id}: ${res.data.message}`);
      await onAuthChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Claim submission failed.');
    }
  };

  const loadGrants = async (instId: string) => {
    setError(null);
    try {
      const res = await apiFetch<{ data: { grants: GrantRow[] } }>(
        `/api/v1/installations/${instId}/access-grants`
      );
      setGrants(res.data.grants);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to fetch grants for installation.');
    }
  };

  const handleDecideGrant = async (grantId: string, action: 'approve' | 'revoke') => {
    setError(null);
    try {
      await apiFetch(`/api/v1/installations/${grantInstId}/access-grants`, {
        method: 'POST',
        body: JSON.stringify({ grant_id: grantId, action }),
      });
      await loadGrants(grantInstId);
      await onAuthChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update grant.');
    }
  };

  const handleDownloadDsarExport = async () => {
    setError(null);
    setPrivacyBusy(true);
    try {
      const res = await apiFetch<{ data: Record<string, unknown> }>('/api/v1/privacy/export');
      const blob = new Blob([JSON.stringify(res.data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `solar-intelligence-dsar-${String(res.data.export_id || 'export')}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setNotice('Personal data export (NDPA 2023 / GDPR DSAR) downloaded as JSON.');
      await loadAuthenticatedOrgState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to export personal data.');
    } finally {
      setPrivacyBusy(false);
    }
  };

  const handleRequestErasure = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setPrivacyBusy(true);
    try {
      const res = await apiFetch<{ data: { id: string; sla_due_at: string; alreadyPending: boolean } }>(
        '/api/v1/privacy/erasure-requests',
        {
          method: 'POST',
          body: JSON.stringify({ reason: erasureReason.trim() || undefined }),
        }
      );
      setErasureReason('');
      setNotice(
        res.data.alreadyPending
          ? `Account erasure request ${res.data.id} is already pending (30-day SLA due ${res.data.sla_due_at.slice(0, 10)}).`
          : `Account erasure request ${res.data.id} submitted (30-day NDPA/GDPR SLA due ${res.data.sla_due_at.slice(0, 10)}).`
      );
      await loadAuthenticatedOrgState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to submit erasure request.');
    } finally {
      setPrivacyBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-xs text-red-800 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-lg px-4 py-3 text-xs text-emerald-800 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {/* Pending Verification Redemption Modal / Banner */}
      {pendingVerify && (
        <form
          onSubmit={handleRedeemPending}
          className="bg-white border border-amber-300 rounded-lg p-5 space-y-4"
        >
          <div className="flex items-center justify-between gap-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Single-Use Contact Verification Required ({pendingVerify.channel})
              </h3>
              <p className="text-xs text-slate-600 mt-0.5">
                Enter the verification token or 6-digit OTP issued for{' '}
                <span className="font-mono font-medium text-slate-900">{pendingVerify.destination}</span>.
              </p>
            </div>
            {providers?.sandbox_verification_inbox_enabled && (
              <button
                type="button"
                onClick={() =>
                  fetchSandboxCode(pendingVerify.destination, pendingVerify.channel, setVerifyCode)
                }
                className="px-3 py-1.5 text-xs font-medium bg-slate-100 border border-slate-200 text-slate-800 rounded hover:bg-slate-200 whitespace-nowrap shrink-0"
              >
                Fetch Sandbox Token/OTP
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <input
              type="text"
              value={verifyCode}
              onChange={(e) => setVerifyCode(e.target.value)}
              placeholder="Verification token or 6-digit OTP"
              required
              className="flex-1 min-w-[220px] border border-slate-200 rounded px-3 py-2 text-xs font-mono"
            />
            <button
              type="submit"
              disabled={loading}
              className="px-4 py-2 text-xs font-medium bg-slate-900 text-white rounded hover:bg-slate-800 disabled:opacity-50"
            >
              Verify &amp; Activate Session
            </button>
          </div>
        </form>
      )}

      {/* Authenticated Profile vs Sign-In / Registration */}
      {!authenticatedProfile ? (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Left: Auth Card */}
          <div className="lg:col-span-2 bg-white border border-slate-200 rounded-lg p-5 space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  Identity, Registration &amp; Multi-Factor Auth
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Canonical user identity supporting Google OIDC (PKCE), Email + Password, and E.164 Phone OTP.
                </p>
              </div>
              <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-md text-xs">
                {(
                  [
                    { id: 'signin', label: 'Email Sign-In' },
                    { id: 'register', label: 'Register' },
                    { id: 'phone_otp', label: 'Phone OTP' },
                    { id: 'reset_password', label: 'Reset Password' },
                  ] as const
                ).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setAuthSubTab(t.id)}
                    className={`px-2.5 py-1 rounded text-xs font-medium whitespace-nowrap ${
                      authSubTab === t.id ? 'bg-white text-slate-900 border border-slate-200' : 'text-slate-600'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            </div>

            {authSubTab === 'signin' && (
              <form onSubmit={handleEmailLogin} className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">Verified Email</label>
                    <input
                      type="email"
                      value={loginEmail}
                      onChange={(e) => setLoginEmail(e.target.value)}
                      placeholder="principal@installer.ng"
                      required
                      className="w-full border border-slate-200 rounded px-3 py-2 text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">Password</label>
                    <input
                      type="password"
                      value={loginPassword}
                      onChange={(e) => setLoginPassword(e.target.value)}
                      placeholder="Minimum 8 characters"
                      required
                      className="w-full border border-slate-200 rounded px-3 py-2 text-xs"
                    />
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="submit"
                    disabled={loading}
                    className="px-4 py-2 text-xs font-medium bg-slate-900 text-white rounded hover:bg-slate-800 disabled:opacity-50"
                  >
                    Sign In with Email
                  </button>
                  <button
                    type="button"
                    onClick={handleGoogleSso}
                    className="px-4 py-2 text-xs font-medium bg-white border border-slate-200 text-slate-800 rounded hover:bg-slate-50"
                  >
                    Continue with Google SSO (OIDC + PKCE)
                  </button>
                </div>
              </form>
            )}

            {authSubTab === 'register' && (
              <form onSubmit={handleRegister} className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">Full Name</label>
                    <input
                      type="text"
                      value={regName}
                      onChange={(e) => setRegName(e.target.value)}
                      placeholder="Amina Bello"
                      required
                      className="w-full border border-slate-200 rounded px-3 py-2 text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">Account Purpose</label>
                    <select
                      value={regPurpose}
                      onChange={(e) => setRegPurpose(e.target.value as 'organisation' | 'customer' | 'dual')}
                      className="w-full border border-slate-200 rounded px-3 py-2 text-xs bg-white"
                    >
                      <option value="organisation">Installer / O&amp;M Organisation</option>
                      <option value="customer">Individual System Owner</option>
                      <option value="dual">Dual (Organisation + Owner)</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">Auth Method</label>
                    <select
                      value={regMethod}
                      onChange={(e) => setRegMethod(e.target.value as 'email_password' | 'phone_otp')}
                      className="w-full border border-slate-200 rounded px-3 py-2 text-xs bg-white"
                    >
                      <option value="email_password">Email + Password</option>
                      <option value="phone_otp">Phone Number (E.164 OTP)</option>
                    </select>
                  </div>
                </div>

                {regMethod === 'email_password' ? (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">Email Address</label>
                      <input
                        type="email"
                        value={regEmail}
                        onChange={(e) => setRegEmail(e.target.value)}
                        placeholder="amina@solarcare.ng"
                        required
                        className="w-full border border-slate-200 rounded px-3 py-2 text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Password (scrypt hashed, 8+ chars)
                      </label>
                      <input
                        type="password"
                        value={regPassword}
                        onChange={(e) => setRegPassword(e.target.value)}
                        placeholder="Strong password"
                        required
                        className="w-full border border-slate-200 rounded px-3 py-2 text-xs"
                      />
                    </div>
                  </div>
                ) : (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Phone Number (E.164 or Nigerian local e.g. 08031234567)
                    </label>
                    <input
                      type="tel"
                      value={regPhone}
                      onChange={(e) => setRegPhone(e.target.value)}
                      placeholder="+2348031234567 or 08031234567"
                      required
                      className="w-full border border-slate-200 rounded px-3 py-2 text-xs font-mono"
                    />
                  </div>
                )}

                <label className="flex items-center gap-2 text-xs text-slate-600">
                  <input
                    type="checkbox"
                    checked={regTerms}
                    onChange={(e) => setRegTerms(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  <span>
                    I accept the Terms of Service &amp; Privacy Notice (consent policy version{' '}
                    <span className="font-mono">2026-11-v1.1</span> recorded server-side).
                  </span>
                </label>

                <button
                  type="submit"
                  disabled={loading}
                  className="px-4 py-2 text-xs font-medium bg-slate-900 text-white rounded hover:bg-slate-800 disabled:opacity-50"
                >
                  Create Account &amp; Issue Verification
                </button>
              </form>
            )}

            {authSubTab === 'phone_otp' && (
              <div className="space-y-4">
                <form onSubmit={handlePhoneOtpRequest} className="flex flex-wrap items-end gap-3">
                  <div className="flex-1 min-w-[220px]">
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Registered Phone Number (E.164 or NG local)
                    </label>
                    <input
                      type="tel"
                      value={otpPhone}
                      onChange={(e) => setOtpPhone(e.target.value)}
                      placeholder="+2348031234567"
                      required
                      className="w-full border border-slate-200 rounded px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div className="w-36">
                    <label className="block text-xs font-medium text-slate-700 mb-1">OTP Channel</label>
                    <select
                      value={otpChannel}
                      onChange={(e) => setOtpChannel(e.target.value as 'sms' | 'whatsapp')}
                      className="w-full border border-slate-200 rounded px-2.5 py-2 text-xs bg-white"
                    >
                      <option value="sms">Sendchamp SMS</option>
                      <option value="whatsapp">WhatsApp OTP</option>
                    </select>
                  </div>
                  <button
                    type="submit"
                    className="px-4 py-2 text-xs font-medium bg-slate-900 text-white rounded hover:bg-slate-800"
                  >
                    Request 6-Digit OTP
                  </button>
                </form>

                {otpRequested && (
                  <form onSubmit={handlePhoneOtpVerify} className="pt-3 border-t border-slate-200 flex flex-wrap items-end gap-3">
                    <div className="flex-1 min-w-[180px]">
                      <label className="block text-xs font-medium text-slate-700 mb-1">Enter 6-Digit OTP</label>
                      <input
                        type="text"
                        value={otpCode}
                        onChange={(e) => setOtpCode(e.target.value)}
                        placeholder="6-digit code"
                        required
                        className="w-full border border-slate-200 rounded px-3 py-2 text-xs font-mono"
                      />
                    </div>
                    {providers?.sandbox_verification_inbox_enabled && (
                      <button
                        type="button"
                        onClick={() => fetchSandboxCode(otpPhone, 'phone_otp', setOtpCode)}
                        className="px-3 py-2 text-xs font-medium bg-slate-100 border border-slate-200 rounded hover:bg-slate-200"
                      >
                        Fetch Sandbox OTP
                      </button>
                    )}
                    <button
                      type="submit"
                      className="px-4 py-2 text-xs font-medium bg-emerald-700 text-white rounded hover:bg-emerald-800"
                    >
                      Verify OTP &amp; Sign In
                    </button>
                  </form>
                )}
              </div>
            )}

            {authSubTab === 'reset_password' && (
              <div className="space-y-4">
                <form onSubmit={handleForgotPassword} className="flex flex-wrap items-end gap-3">
                  <div className="flex-1 min-w-[220px]">
                    <label className="block text-xs font-medium text-slate-700 mb-1">Account Email</label>
                    <input
                      type="email"
                      value={resetEmail}
                      onChange={(e) => setResetEmail(e.target.value)}
                      required
                      className="w-full border border-slate-200 rounded px-3 py-2 text-xs"
                    />
                  </div>
                  <button
                    type="submit"
                    className="px-4 py-2 text-xs font-medium bg-slate-900 text-white rounded hover:bg-slate-800"
                  >
                    Request Reset Token
                  </button>
                </form>

                {resetSent && (
                  <form onSubmit={handleResetPassword} className="pt-3 border-t border-slate-200 space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <input
                        type="text"
                        value={resetToken}
                        onChange={(e) => setResetToken(e.target.value)}
                        placeholder="Single-use reset token"
                        required
                        className="border border-slate-200 rounded px-3 py-2 text-xs font-mono"
                      />
                      <input
                        type="password"
                        value={resetNewPassword}
                        onChange={(e) => setResetNewPassword(e.target.value)}
                        placeholder="New password (8+ chars)"
                        required
                        className="border border-slate-200 rounded px-3 py-2 text-xs"
                      />
                    </div>
                    <div className="flex items-center gap-3">
                      {providers?.sandbox_verification_inbox_enabled && (
                        <button
                          type="button"
                          onClick={() => fetchSandboxCode(resetEmail, 'password_reset', setResetToken)}
                          className="px-3 py-2 text-xs font-medium bg-slate-100 border border-slate-200 rounded"
                        >
                          Fetch Sandbox Reset Token
                        </button>
                      )}
                      <button
                        type="submit"
                        className="px-4 py-2 text-xs font-medium bg-slate-900 text-white rounded"
                      >
                        Reset Password &amp; Revoke Prior Sessions
                      </button>
                    </div>
                  </form>
                )}
              </div>
            )}
          </div>

          {/* Right: Security Contract Card */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3 text-xs">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-slate-700" />
              <h3 className="text-sm font-semibold text-slate-900">Auth &amp; Identity Invariants</h3>
            </div>
            <ul className="space-y-2 text-slate-600">
              <li>
                <span className="font-semibold text-slate-800">Google OIDC:</span>{' '}
                {providers?.google_oidc_configured
                  ? 'Configured (Auth Code + PKCE S256 + state/nonce validation)'
                  : 'Returns honest 503 OIDC_PROVIDER_NOT_CONFIGURED until GOOGLE_CLIENT_ID/SECRET are set.'}
              </li>
              <li>
                <span className="font-semibold text-slate-800">No Auto-Merge:</span> Contacts belong to a single canonical user; cross-account collisions require authenticated linking.
              </li>
              <li>
                <span className="font-semibold text-slate-800">Independent Verification:</span> Phone OTP verification never marks email verified, and vice versa.
              </li>
              <li>
                <span className="font-semibold text-slate-800">Session Security:</span> HttpOnly session cookie + CSRF header (`X-CSRF-Token`) + immediate session revocation.
              </li>
            </ul>
          </div>
        </div>
      ) : (
        <div className="space-y-6">
          {/* Canonical Authenticated Identity Card */}
          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-200 pb-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <UserCheck className="w-4 h-4 text-emerald-700" />
                  <h2 className="text-sm font-semibold text-slate-900">
                    {authenticatedProfile.user.display_name}
                  </h2>
                  <span className="font-mono text-[11px] text-slate-500">{authenticatedProfile.user.id}</span>
                </div>
                <div className="text-xs text-slate-600">
                  Purpose: <span className="font-medium text-slate-900">{authenticatedProfile.user.account_purpose}</span> ·{' '}
                  Region: <span className="font-mono">{authenticatedProfile.user.country_code}</span> ·{' '}
                  Timezone: <span className="font-mono">{authenticatedProfile.user.timezone}</span>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {onEnterWorkspace && (
                  <button
                    type="button"
                    onClick={onEnterWorkspace}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium bg-slate-900 text-white rounded hover:bg-slate-800 whitespace-nowrap"
                  >
                    <span>Enter Operations Console</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleLogout}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-white border border-slate-200 text-slate-700 rounded hover:bg-slate-50 whitespace-nowrap"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  <span>Sign Out &amp; Revoke Session</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6 pt-4 text-xs">
              <div>
                <h4 className="font-semibold text-slate-800 mb-2">Verified Contacts (Tracked Independently)</h4>
                <div className="space-y-2">
                  {authenticatedProfile.contacts.map((c) => (
                    <div
                      key={c.id}
                      className="flex items-center justify-between border border-slate-200 rounded px-3 py-2"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        {c.contact_type === 'email' ? (
                          <Mail className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                        ) : (
                          <Phone className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                        )}
                        <span className="font-mono truncate">{c.contact_value_normalized}</span>
                      </div>
                      <span
                        className={`font-mono text-[11px] font-medium ${
                          c.verification_status === 'VERIFIED' ? 'text-emerald-700' : 'text-amber-700'
                        }`}
                      >
                        {c.verification_status}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              <div>
                <h4 className="font-semibold text-slate-800 mb-2">Linked Auth Providers</h4>
                <div className="space-y-2">
                  {authenticatedProfile.identities.map((idn) => (
                    <div
                      key={idn.id}
                      className="flex items-center justify-between border border-slate-200 rounded px-3 py-2"
                    >
                      <div className="flex items-center gap-2">
                        <KeyRound className="w-3.5 h-3.5 text-slate-500" />
                        <span className="font-mono font-medium">{idn.provider}</span>
                      </div>
                      <span className="text-slate-500 font-mono text-[11px]">
                        {idn.verified_at ? 'VERIFIED' : 'PENDING'}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>

          {/* Link Credentials + Provision Organisation */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Link Additional Credential */}
            <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
              <div className="flex items-center gap-2">
                <Link2 className="w-4 h-4 text-slate-700" />
                <h3 className="text-sm font-semibold text-slate-900">Link Sign-In Method (Collision-Safe)</h3>
              </div>

              <form onSubmit={handleLinkPhone} className="space-y-3 border-b border-slate-200 pb-4">
                <label className="block text-xs font-medium text-slate-700">Link Phone Number (E.164 OTP)</label>
                <div className="flex flex-wrap gap-2">
                  <input
                    type="tel"
                    value={linkPhone}
                    onChange={(e) => setLinkPhone(e.target.value)}
                    placeholder="+2348030001122"
                    required
                    className="flex-1 border border-slate-200 rounded px-3 py-1.5 text-xs font-mono"
                  />
                  {linkPhonePending && (
                    <input
                      type="text"
                      value={linkPhoneOtp}
                      onChange={(e) => setLinkPhoneOtp(e.target.value)}
                      placeholder="6-digit OTP"
                      required
                      className="w-28 border border-slate-200 rounded px-3 py-1.5 text-xs font-mono"
                    />
                  )}
                  <button
                    type="submit"
                    className="px-3 py-1.5 text-xs font-medium bg-slate-900 text-white rounded hover:bg-slate-800"
                  >
                    {linkPhonePending ? 'Verify & Link' : 'Send OTP'}
                  </button>
                </div>
                {linkPhonePending && providers?.sandbox_verification_inbox_enabled && (
                  <button
                    type="button"
                    onClick={() => fetchSandboxCode(linkPhone, 'phone_otp', setLinkPhoneOtp)}
                    className="text-[11px] font-medium text-slate-600 underline"
                  >
                    Retrieve sandbox phone OTP
                  </button>
                )}
              </form>

              <form onSubmit={handleLinkEmail} className="space-y-3">
                <label className="block text-xs font-medium text-slate-700">Link Email + Password</label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="email"
                    value={linkEmail}
                    onChange={(e) => setLinkEmail(e.target.value)}
                    placeholder="ops@company.ng"
                    required
                    className="border border-slate-200 rounded px-3 py-1.5 text-xs"
                  />
                  <input
                    type="password"
                    value={linkPassword}
                    onChange={(e) => setLinkPassword(e.target.value)}
                    placeholder="Password (8+ chars)"
                    required
                    className="border border-slate-200 rounded px-3 py-1.5 text-xs"
                  />
                </div>
                <button
                  type="submit"
                  className="px-3 py-1.5 text-xs font-medium bg-white border border-slate-200 text-slate-800 rounded hover:bg-slate-50"
                >
                  Link Email Credential
                </button>
              </form>
            </div>

            {/* Idempotent Organisation Provisioning */}
            <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
              <div className="flex items-center gap-2">
                <Building2 className="w-4 h-4 text-slate-700" />
                <h3 className="text-sm font-semibold text-slate-900">
                  Provision Installer Organisation (14-Day UTC Trial)
                </h3>
              </div>
              <form onSubmit={handleProvisionOrg} className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <input
                    type="text"
                    value={newOrgLegalName}
                    onChange={(e) => setNewOrgLegalName(e.target.value)}
                    placeholder="Legal Name (e.g. SunPeak EPC Ltd)"
                    required
                    className="border border-slate-200 rounded px-3 py-1.5 text-xs"
                  />
                  <input
                    type="text"
                    value={newOrgDisplayName}
                    onChange={(e) => setNewOrgDisplayName(e.target.value)}
                    placeholder="Brand Display Name"
                    required
                    className="border border-slate-200 rounded px-3 py-1.5 text-xs"
                  />
                </div>
                <input
                  type="text"
                  value={newOrgRegions}
                  onChange={(e) => setNewOrgRegions(e.target.value)}
                  placeholder="Service Regions (e.g. Lagos, Ibadan, Abuja)"
                  className="w-full border border-slate-200 rounded px-3 py-1.5 text-xs"
                />
                <button
                  type="submit"
                  disabled={loading}
                  className="px-4 py-2 text-xs font-medium bg-slate-900 text-white rounded hover:bg-slate-800 disabled:opacity-50"
                >
                  Provision Organisation Workspace (Idempotent)
                </button>
              </form>

              {lastProvisionSteps.length > 0 && (
                <div className="border-t border-slate-200 pt-3 space-y-1.5">
                  <div className="text-xs font-semibold text-slate-800">Durable Provisioning Steps</div>
                  <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                    {lastProvisionSteps.map((s) => (
                      <div key={s.step_key} className="flex items-center justify-between bg-slate-50 border border-slate-200 rounded px-2 py-1">
                        <span className="font-mono">{s.step_key}</span>
                        <span className="text-emerald-700 font-semibold">{s.status}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Organisation Onboarding + Invitations */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
              <h3 className="text-sm font-semibold text-slate-900">Progressive Onboarding Profile</h3>
              {orgs.length === 0 ? (
                <p className="text-xs text-slate-500">
                  No active organisation memberships yet. Provision an organisation above or accept a staff invitation.
                </p>
              ) : (
                <form onSubmit={handleSaveOnboarding} className="space-y-3">
                  <select
                    value={selectedOrgId}
                    onChange={(e) => setSelectedOrgId(e.target.value)}
                    className="w-full border border-slate-200 rounded px-3 py-1.5 text-xs bg-white"
                  >
                    {orgs.map((o) => (
                      <option key={o.organisation_id} value={o.organisation_id}>
                        {o.display_name} · {o.role_key} ({o.subscription_status || 'no-sub'})
                      </option>
                    ))}
                  </select>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <select
                      value={onboardStage}
                      onChange={(e) => setOnboardStage(e.target.value)}
                      className="border border-slate-200 rounded px-3 py-1.5 text-xs bg-white"
                    >
                      <option value="business_identity">business_identity</option>
                      <option value="operating_profile">operating_profile</option>
                      <option value="branding">branding</option>
                      <option value="service_setup">service_setup</option>
                      <option value="equipment_catalogue">equipment_catalogue</option>
                      <option value="first_installation">first_installation</option>
                      <option value="billing">billing</option>
                    </select>
                    <input
                      type="text"
                      value={onboardRegions}
                      onChange={(e) => setOnboardRegions(e.target.value)}
                      placeholder="Service regions"
                      className="border border-slate-200 rounded px-3 py-1.5 text-xs"
                    />
                  </div>
                  <input
                    type="email"
                    value={onboardSupportEmail}
                    onChange={(e) => setOnboardSupportEmail(e.target.value)}
                    placeholder="Support contact email"
                    className="w-full border border-slate-200 rounded px-3 py-1.5 text-xs"
                  />
                  <button
                    type="submit"
                    className="px-4 py-1.5 text-xs font-medium bg-slate-900 text-white rounded hover:bg-slate-800"
                  >
                    Save Onboarding Stage
                  </button>
                </form>
              )}
            </div>

            {/* Staff Invitations */}
            <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
              <div className="flex items-center gap-2">
                <UserPlus className="w-4 h-4 text-slate-700" />
                <h3 className="text-sm font-semibold text-slate-900">Organisation Staff Invitations</h3>
              </div>

              {selectedOrgId && (
                <form onSubmit={handleSendInvite} className="space-y-2 border-b border-slate-200 pb-4">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <input
                      type="text"
                      value={inviteDest}
                      onChange={(e) => setInviteDest(e.target.value)}
                      placeholder="Email or +234 phone"
                      required
                      className="sm:col-span-2 border border-slate-200 rounded px-3 py-1.5 text-xs"
                    />
                    <select
                      value={inviteRole}
                      onChange={(e) => setInviteRole(e.target.value as UserRole)}
                      className="border border-slate-200 rounded px-2 py-1.5 text-xs bg-white"
                    >
                      <option value="support_agent">support_agent</option>
                      <option value="technician">technician</option>
                      <option value="installer_principal">installer_principal</option>
                    </select>
                  </div>
                  <button
                    type="submit"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-900 text-white rounded"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>Issue Role-Scoped Invitation</span>
                  </button>
                  {createdInviteToken && (
                    <div className="text-[11px] font-mono bg-slate-50 border border-slate-200 rounded p-2 break-all">
                      Issued token: {createdInviteToken}
                    </div>
                  )}
                </form>
              )}

              <form onSubmit={handleAcceptInvite} className="flex gap-2">
                <input
                  type="text"
                  value={acceptToken}
                  onChange={(e) => setAcceptToken(e.target.value)}
                  placeholder="Paste invitation token (inv_...)"
                  required
                  className="flex-1 border border-slate-200 rounded px-3 py-1.5 text-xs font-mono"
                />
                <button
                  type="submit"
                  className="px-3 py-1.5 text-xs font-medium bg-white border border-slate-200 rounded hover:bg-slate-50 whitespace-nowrap"
                >
                  Accept Invite
                </button>
              </form>
            </div>
          </div>

          {/* Customer Installation Claims & Explicit Access Grants */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Customer Installation Claims &amp; Explicit Access Grants
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Customers never receive private installation telemetry via email matching alone; an explicit ACTIVE grant is required.
              </p>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <form onSubmit={handleClaimInstallation} className="space-y-3 border border-slate-200 rounded p-4">
                <div className="text-xs font-semibold text-slate-800">Submit Installation Claim (Customer)</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={claimInstId}
                    onChange={(e) => setClaimInstId(e.target.value)}
                    placeholder="Installation ID (e.g. inst-lekki-res)"
                    required
                    className="border border-slate-200 rounded px-3 py-1.5 text-xs font-mono"
                  />
                  <select
                    value={claimRel}
                    onChange={(e) =>
                      setClaimRel(
                        e.target.value as 'owner' | 'co_owner' | 'tenant_occupant' | 'facility_manager'
                      )
                    }
                    className="border border-slate-200 rounded px-2 py-1.5 text-xs bg-white"
                  >
                    <option value="owner">owner</option>
                    <option value="co_owner">co_owner</option>
                    <option value="tenant_occupant">tenant_occupant</option>
                    <option value="facility_manager">facility_manager</option>
                  </select>
                </div>
                <button
                  type="submit"
                  className="px-3 py-1.5 text-xs font-medium bg-slate-900 text-white rounded"
                >
                  Request Site Claim (Pending Installer Approval)
                </button>
              </form>

              <div className="space-y-3 border border-slate-200 rounded p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-800">Approve / Revoke Customer Grants (Principal)</span>
                  <button
                    type="button"
                    onClick={() => loadGrants(grantInstId)}
                    className="px-2.5 py-1 text-[11px] font-medium bg-slate-100 border border-slate-200 rounded"
                  >
                    Load Grants
                  </button>
                </div>
                <input
                  type="text"
                  value={grantInstId}
                  onChange={(e) => setGrantInstId(e.target.value)}
                  placeholder="inst-lekki-res"
                  className="w-full border border-slate-200 rounded px-3 py-1.5 text-xs font-mono"
                />
                {grants.length > 0 && (
                  <div className="space-y-1.5 text-xs">
                    {grants.map((g) => (
                      <div key={g.id} className="flex items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded px-2.5 py-1.5">
                        <div className="min-w-0">
                          <span className="font-medium">{g.user_name}</span>{' '}
                          <span className="font-mono text-[11px] text-slate-500">({g.status})</span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {g.status !== 'ACTIVE' && (
                            <button
                              type="button"
                              onClick={() => handleDecideGrant(g.id, 'approve')}
                              className="px-2 py-0.5 text-[11px] bg-emerald-700 text-white rounded"
                            >
                              Approve
                            </button>
                          )}
                          {g.status !== 'REVOKED' && (
                            <button
                              type="button"
                              onClick={() => handleDecideGrant(g.id, 'revoke')}
                              className="px-2 py-0.5 text-[11px] bg-red-700 text-white rounded"
                            >
                              Revoke
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* NDPA 2023 / GDPR Privacy & Data Portability (OD-05) */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  NDPA 2023 &amp; GDPR Privacy, Data Portability &amp; Erasure
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Download a complete machine-readable copy of your account records or submit a 30-day SLA account anonymisation request. Immutable electrical safety and billing ledgers are retained as required by law.
                </p>
              </div>
              <button
                type="button"
                disabled={privacyBusy}
                onClick={() => void handleDownloadDsarExport()}
                className="px-3.5 py-1.5 text-xs font-medium bg-slate-900 text-white rounded hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
              >
                Download My Data (JSON DSAR)
              </button>
            </div>

            <form onSubmit={handleRequestErasure} className="flex flex-wrap gap-2 items-center">
              <input
                type="text"
                value={erasureReason}
                onChange={(e) => setErasureReason(e.target.value)}
                placeholder="Optional reason for account erasure / PII anonymisation..."
                className="flex-1 min-w-[220px] border border-slate-200 rounded px-3 py-1.5 text-xs"
              />
              <button
                type="submit"
                disabled={privacyBusy}
                className="px-3.5 py-1.5 text-xs font-medium bg-white border border-red-300 text-red-700 rounded hover:bg-red-50 disabled:opacity-50 whitespace-nowrap"
              >
                Request Account Erasure
              </button>
            </form>

            {privacyRequests.length > 0 && (
              <div className="space-y-1.5 text-xs">
                {privacyRequests.slice(0, 5).map((pr) => (
                  <div
                    key={pr.id}
                    className="flex items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded px-3 py-1.5 font-mono text-[11px]"
                  >
                    <span>
                      {pr.id} · {pr.request_type}
                    </span>
                    <span className="text-slate-600">
                      {pr.status} · SLA {pr.sla_due_at.slice(0, 10)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
