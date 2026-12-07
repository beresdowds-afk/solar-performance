import React, { useEffect, useState } from 'react';
import { ShieldAlert, Play, CheckCircle2, XCircle, Send, Plus, FileCheck2, CloudOff, RefreshCw, Trash2, Paperclip } from 'lucide-react';
import { apiFetch } from '../api';
import {
  estimateOfflineStorage,
  generateDraftIdempotencyKey,
  listOfflineCaseDrafts,
  MAX_DRAFT_ATTACHMENTS,
  readFileAsAttachment,
  removeOfflineCaseDraft,
  saveOfflineCaseDraft,
  updateOfflineCaseDraftError,
  type OfflineCaseDraft,
  type OfflineDraftAttachment,
  type OfflineStorageEstimate,
} from '../pwa/offlineDrafts';
import type { CalculationResult, DiagnosticRun, Installation, SupportCase, Tenant } from '../types';

interface CaseDetailPayload {
  supportCase: SupportCase;
  messages: Array<{
    id: string;
    sender_role: string;
    sender_name: string;
    body: string;
    evidence_tag: string | null;
    created_at: string;
  }>;
  diagnosticRuns: DiagnosticRun[];
  calculations: CalculationResult[];
}

interface Props {
  installations: Installation[];
  activeTenant: Tenant | null;
  preselectedInstallationId?: string | null;
  onWorkOrderCreated: () => void;
}

const STATE_MACHINE_STEPS = [
  'RECEIVED',
  'SAFETY_SCREEN',
  'CONTEXT_ASSEMBLY',
  'EVIDENCE_GATHERING',
  'ENGINEERING_ANALYSIS',
  'HYPOTHESIS_TESTING',
  'SAFE_RESOLUTION',
  'ESCALATED',
  'CLOSED',
];

export const LyraDiagnosticView: React.FC<Props> = ({
  installations,
  activeTenant,
  preselectedInstallationId,
  onWorkOrderCreated,
}) => {
  const [cases, setCases] = useState<SupportCase[]>([]);
  const [selectedCaseId, setSelectedCaseId] = useState<string>('');
  const [detail, setDetail] = useState<CaseDetailPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [runningLyra, setRunningLyra] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Follow-up reply
  const [replyBody, setReplyBody] = useState('');
  const [sendingReply, setSendingReply] = useState(false);

  // Shadow mode draft editor
  const [draftEdit, setDraftEdit] = useState('');
  const [approvingDraft, setApprovingDraft] = useState(false);

  // New Case Modal & Offline Draft Queue (PWA-009)
  const [showNewCase, setShowNewCase] = useState(false);
  const [newCaseInstId, setNewCaseInstId] = useState(preselectedInstallationId || installations[0]?.id || '');
  const [newCaseChannel, setNewCaseChannel] = useState<'web' | 'whatsapp'>('web');
  const [newCaseTitle, setNewCaseTitle] = useState('');
  const [newCaseSymptom, setNewCaseSymptom] = useState('');
  const [newCaseAttachments, setNewCaseAttachments] = useState<OfflineDraftAttachment[]>([]);
  const [creatingCase, setCreatingCase] = useState(false);
  const [offlineDrafts, setOfflineDrafts] = useState<OfflineCaseDraft[]>([]);
  const [offlineStorage, setOfflineStorage] = useState<OfflineStorageEstimate | null>(null);
  const [syncingDrafts, setSyncingDrafts] = useState(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);

  const loadCases = async (preferredId?: string) => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<{ cases: SupportCase[] }>('/api/cases');
      setCases(res.cases);
      const nextId = preferredId || selectedCaseId || res.cases[0]?.id || '';
      if (nextId && res.cases.some((c) => c.id === nextId)) {
        setSelectedCaseId(nextId);
        await loadDetail(nextId);
      } else if (res.cases[0]) {
        setSelectedCaseId(res.cases[0].id);
        await loadDetail(res.cases[0].id);
      } else {
        setDetail(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load support cases.');
    } finally {
      setLoading(false);
    }
  };

  const loadDetail = async (caseId: string) => {
    try {
      const res = await apiFetch<CaseDetailPayload>(`/api/cases/${caseId}`);
      setDetail(res);
      const latestRun = res.diagnosticRuns[0];
      if (latestRun) {
        setDraftEdit(latestRun.customer_draft);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load case details.');
    }
  };

  useEffect(() => {
    loadCases();
  }, [activeTenant?.id]);

  useEffect(() => {
    if (preselectedInstallationId) {
      setNewCaseInstId(preselectedInstallationId);
    }
  }, [preselectedInstallationId]);

  const handleRunLyra = async () => {
    if (!selectedCaseId) return;
    setRunningLyra(true);
    setError(null);
    try {
      const res = await apiFetch<{ workOrderCreated: string | null }>(`/api/cases/${selectedCaseId}/diagnose`, {
        method: 'POST',
      });
      await loadCases(selectedCaseId);
      if (res.workOrderCreated) {
        onWorkOrderCreated();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'LYRA diagnostic run failed.');
    } finally {
      setRunningLyra(false);
    }
  };

  const handleSendMessage = async (e: React.FormEvent, triggerLyra: boolean) => {
    e.preventDefault();
    if (!selectedCaseId || !replyBody.trim()) return;
    setSendingReply(true);
    setError(null);
    try {
      await apiFetch(`/api/cases/${selectedCaseId}/messages`, {
        method: 'POST',
        body: JSON.stringify({ body: replyBody, trigger_lyra: triggerLyra }),
      });
      setReplyBody('');
      await loadCases(selectedCaseId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to post message.');
    } finally {
      setSendingReply(false);
    }
  };

  const handleApproveDraft = async (decision: 'approved' | 'rejected') => {
    if (!detail?.diagnosticRuns[0]) return;
    setApprovingDraft(true);
    setError(null);
    try {
      await apiFetch(`/api/cases/${detail.supportCase.id}/approve-draft`, {
        method: 'POST',
        body: JSON.stringify({
          diagnostic_run_id: detail.diagnosticRuns[0].id,
          edited_message: draftEdit,
          decision,
        }),
      });
      await loadCases(detail.supportCase.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Approval action failed.');
    } finally {
      setApprovingDraft(false);
    }
  };

  const refreshOfflineState = async () => {
    const [drafts, est] = await Promise.all([listOfflineCaseDrafts(), estimateOfflineStorage()]);
    setOfflineDrafts(drafts);
    setOfflineStorage(est);
  };

  const syncOfflineDrafts = async () => {
    const queued = await listOfflineCaseDrafts();
    if (queued.length === 0 || (typeof navigator !== 'undefined' && !navigator.onLine)) return;
    setSyncingDrafts(true);
    setError(null);
    let syncedCount = 0;
    let lastCaseId: string | undefined;

    for (const draft of queued) {
      try {
        const res = await apiFetch<{ id: string; idempotent?: boolean }>('/api/cases', {
          method: 'POST',
          headers: { 'Idempotency-Key': draft.idempotencyKey },
          body: JSON.stringify({
            installation_id: draft.installation_id,
            channel: draft.channel,
            title: draft.title,
            symptom_description: draft.symptom_description,
            run_lyra_immediately: true,
            attachments: (draft.attachments || []).map((a) => ({
              name: a.name,
              type: a.type,
              size: a.size,
            })),
          }),
        });
        setOfflineDrafts(await removeOfflineCaseDraft(draft.idempotencyKey));
        syncedCount += 1;
        lastCaseId = res.id;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Sync failed';
        setOfflineDrafts(await updateOfflineCaseDraftError(draft.idempotencyKey, msg));
      }
    }

    if (syncedCount > 0) {
      setSyncNotice(`Synced ${syncedCount} offline case draft${syncedCount === 1 ? '' : 's'} from IndexedDB idempotently.`);
      await loadCases(lastCaseId);
    }
    setOfflineStorage(await estimateOfflineStorage());
    setSyncingDrafts(false);
  };

  useEffect(() => {
    void refreshOfflineState();

    const onOnline = () => {
      void syncOfflineDrafts();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) {
        void syncOfflineDrafts();
      }
    };
    const onSwMessage = (event: MessageEvent) => {
      if (event.data?.type === 'OFFLINE_DRAFTS_SYNCED') {
        const count = Number(event.data.syncedCount || 0);
        setSyncNotice(`Background Sync delivered ${count} offline case draft${count === 1 ? '' : 's'} automatically.`);
        void refreshOfflineState();
        void loadCases();
      }
    };

    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibility);
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', onSwMessage);
    }
    return () => {
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibility);
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', onSwMessage);
      }
    };
  }, []);

  const handleAttachmentFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setError(null);
    const remaining = Math.max(0, MAX_DRAFT_ATTACHMENTS - newCaseAttachments.length);
    const picked = Array.from(files).slice(0, remaining);
    try {
      const encoded = await Promise.all(picked.map((f) => readFileAsAttachment(f)));
      setNewCaseAttachments((prev) => [...prev, ...encoded].slice(0, MAX_DRAFT_ATTACHMENTS));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to attach evidence file.');
    }
  };

  const handleCreateCase = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatingCase(true);
    setError(null);
    setSyncNotice(null);

    const idempotencyKey = generateDraftIdempotencyKey();
    const selectedInst = installations.find((inst) => inst.id === newCaseInstId);

    const queueLocally = async () => {
      const next = await saveOfflineCaseDraft({
        idempotencyKey,
        installation_id: newCaseInstId,
        installation_name: selectedInst?.site_name || newCaseInstId,
        channel: newCaseChannel,
        title: newCaseTitle.trim(),
        symptom_description: newCaseSymptom.trim(),
        savedAt: new Date().toISOString(),
        attachments: newCaseAttachments,
      });
      setOfflineDrafts(next);
      setOfflineStorage(await estimateOfflineStorage());
      setShowNewCase(false);
      setNewCaseTitle('');
      setNewCaseSymptom('');
      setNewCaseAttachments([]);
      setSyncNotice(
        'Device is offline. Support case draft & attachments saved to IndexedDB and registered for Background Sync.'
      );
    };

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      await queueLocally();
      setCreatingCase(false);
      return;
    }

    try {
      const res = await apiFetch<{ id: string; diagnostic?: { workOrderCreated?: string | null }; diagnosticError?: string }>(
        '/api/cases',
        {
          method: 'POST',
          headers: { 'Idempotency-Key': idempotencyKey },
          body: JSON.stringify({
            installation_id: newCaseInstId,
            channel: newCaseChannel,
            title: newCaseTitle,
            symptom_description: newCaseSymptom,
            run_lyra_immediately: true,
            attachments: newCaseAttachments.map((a) => ({ name: a.name, type: a.type, size: a.size })),
          }),
        }
      );
      setShowNewCase(false);
      setNewCaseTitle('');
      setNewCaseSymptom('');
      setNewCaseAttachments([]);
      if (res.diagnosticError) {
        setError(`Case created, but LYRA reported: ${res.diagnosticError}`);
      }
      if (res.diagnostic?.workOrderCreated) {
        onWorkOrderCreated();
      }
      await loadCases(res.id);
    } catch (err) {
      const isNetworkErr =
        err instanceof TypeError ||
        (err instanceof Error && /failed to fetch|networkerror|load failed/i.test(err.message));
      if (isNetworkErr) {
        await queueLocally();
      } else {
        setError(err instanceof Error ? err.message : 'Failed to create case.');
      }
    } finally {
      setCreatingCase(false);
    }
  };

  const latestRun = detail?.diagnosticRuns[0] ?? null;

  return (
    <div className="space-y-5">
      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-xs text-red-800 flex items-center justify-between gap-4">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} className="text-red-700 font-medium underline">
            Dismiss
          </button>
        </div>
      )}

      {syncNotice && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-lg px-4 py-3 text-xs text-emerald-800 flex items-center justify-between gap-4">
          <span>{syncNotice}</span>
          <button type="button" onClick={() => setSyncNotice(null)} className="text-emerald-700 font-medium underline">
            Dismiss
          </button>
        </div>
      )}

      {offlineDrafts.length > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-xs text-amber-900">
              <CloudOff className="w-4 h-4 shrink-0" />
              <span className="font-semibold">
                {offlineDrafts.length} Offline Support Case Draft{offlineDrafts.length === 1 ? '' : 's'} Queued for Idempotent Sync
              </span>
            </div>
            <button
              type="button"
              onClick={syncOfflineDrafts}
              disabled={syncingDrafts}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-900 text-white rounded hover:bg-slate-800 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncingDrafts ? 'animate-spin' : ''}`} />
              {syncingDrafts ? 'Syncing...' : 'Sync Queued Drafts'}
            </button>
          </div>
          <div className="space-y-2">
            {offlineDrafts.map((d) => (
              <div
                key={d.idempotencyKey}
                className="bg-white border border-amber-200 rounded px-3 py-2 flex items-center justify-between gap-3 text-xs"
              >
                <div className="min-w-0">
                  <div className="font-medium text-slate-900 truncate">{d.title}</div>
                  <div className="text-slate-500 font-mono text-[11px]">
                    {d.installation_name} · {d.idempotencyKey}
                    {d.attachments && d.attachments.length > 0 ? ` · ${d.attachments.length} attachment(s)` : ''}
                  </div>
                  {d.syncError && <div className="text-red-700 mt-0.5">{d.syncError}</div>}
                </div>
                <button
                  type="button"
                  onClick={async () => setOfflineDrafts(await removeOfflineCaseDraft(d.idempotencyKey))}
                  className="text-slate-500 hover:text-red-700 p-1"
                  title="Discard draft"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
          {offlineStorage && (
            <div className="text-[11px] text-amber-800 font-mono">
              Storage: {offlineStorage.backend} ({Math.round(offlineStorage.usageBytes / 1024)} KB used) ·{' '}
              {offlineStorage.backgroundSyncSupported ? 'Background Sync Active' : 'Foreground Reconnect Sync'}
            </div>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left: Case Queue */}
        <div className="lg:col-span-4 bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="p-4 border-b border-slate-200 flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">Support Cases</h2>
              <p className="text-xs text-slate-500">
                {activeTenant?.shadow_mode ? 'Shadow Mode Active (Human Approval Required)' : 'Autonomous L0/L1 Policy Active'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowNewCase(true)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              New Case
            </button>
          </div>

          <div className="divide-y divide-slate-100 max-h-[680px] overflow-y-auto">
            {loading && cases.length === 0 ? (
              <div className="p-6 text-xs text-slate-500">Loading tenant cases...</div>
            ) : cases.length === 0 ? (
              <div className="p-6 text-xs text-slate-500">No support cases in this tenant workspace yet.</div>
            ) : (
              cases.map((c) => {
                const active = c.id === selectedCaseId;
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => {
                      setSelectedCaseId(c.id);
                      loadDetail(c.id);
                    }}
                    className={`w-full text-left p-4 transition-colors hover:bg-slate-50 ${
                      active ? 'bg-amber-50/60' : 'bg-white'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500 font-mono">
                      <span>{c.installation_name}</span>
                      <span
                        className={
                          c.safety_flagged || c.state === 'ESCALATED'
                            ? 'text-red-700 font-semibold'
                            : c.state === 'CLOSED'
                              ? 'text-emerald-700'
                              : 'text-amber-700'
                        }
                      >
                        {c.state}
                      </span>
                    </div>
                    <div className="mt-1 text-sm font-medium text-slate-900 line-clamp-2">{c.title}</div>
                    <div className="mt-1.5 text-xs text-slate-500">
                      {c.customer_name} · {c.channel} · {c.category}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Right: LYRA Investigation Workbench */}
        <div className="lg:col-span-8 space-y-5">
          {!detail ? (
            <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-sm text-slate-500">
              Select a support case or create a new complaint to start LYRA diagnostics.
            </div>
          ) : (
            <>
              {/* Case Header & State Machine */}
              <div className="bg-white border border-slate-200 rounded-lg p-5">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div>
                    <div className="text-xs text-slate-500 font-mono">
                      {detail.supportCase.id} · {detail.supportCase.installation_name} · {detail.supportCase.customer_name}
                    </div>
                    <h3 className="text-lg font-semibold text-slate-900 mt-1">{detail.supportCase.title}</h3>
                  </div>

                  <button
                    type="button"
                    onClick={handleRunLyra}
                    disabled={runningLyra}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-60 whitespace-nowrap shrink-0"
                  >
                    <Play className="w-3.5 h-3.5" />
                    {runningLyra ? 'Running LYRA Investigation...' : 'Run LYRA Diagnostic'}
                  </button>
                </div>

                {/* Diagnostic State Machine Stepper (Section 6.3) */}
                <div className="mt-4 pt-4 border-t border-slate-100 overflow-x-auto">
                  <div className="flex items-center gap-2 min-w-max text-[11px] font-mono">
                    {STATE_MACHINE_STEPS.map((st, idx) => {
                      const isCurrent = detail.supportCase.state === st;
                      return (
                        <React.Fragment key={st}>
                          <span
                            className={`px-2 py-0.5 rounded ${
                              isCurrent
                                ? detail.supportCase.safety_flagged || st === 'ESCALATED'
                                  ? 'bg-red-100 text-red-800 font-semibold'
                                  : 'bg-slate-900 text-white font-semibold'
                                : 'text-slate-400'
                            }`}
                          >
                            {st}
                          </span>
                          {idx < STATE_MACHINE_STEPS.length - 1 && <span className="text-slate-300">→</span>}
                        </React.Fragment>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* Safety Alert Banner if Triggered */}
              {latestRun?.safety_triggered && (
                <div className="bg-red-50 border border-red-200 rounded-lg p-4 flex items-start gap-3">
                  <ShieldAlert className="w-5 h-5 text-red-700 shrink-0 mt-0.5" />
                  <div className="text-xs text-red-900 space-y-1">
                    <div className="font-semibold text-sm">
                      Emergency Safety Gate Triggered ({latestRun.intervention_level})
                    </div>
                    <p>{latestRun.safety_reason}</p>
                    <p className="font-medium">
                      Ordinary troubleshooting has been suspended. An L3 work order has been queued in Field Operations.
                    </p>
                  </div>
                </div>
              )}

              {/* Shadow Mode Human Review Gate (AI-010) */}
              {latestRun && latestRun.approval_status === 'pending_human_approval' && (
                <div className="bg-amber-50/70 border border-amber-200 rounded-lg p-5 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <h4 className="text-sm font-semibold text-slate-900">
                        Shadow Mode Approval Gate — Human Review Required (AI-010)
                      </h4>
                      <p className="text-xs text-slate-600 mt-0.5">
                        LYRA drafted this customer response under {latestRun.intervention_level} policy. Review or edit before sending.
                      </p>
                    </div>
                    <span className="text-xs font-mono text-amber-800 font-medium">
                      {latestRun.model_id} · {latestRun.prompt_version}
                    </span>
                  </div>

                  <textarea
                    rows={4}
                    value={draftEdit}
                    onChange={(e) => setDraftEdit(e.target.value)}
                    className="w-full bg-white border border-slate-200 rounded-md p-3 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-500"
                  />

                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => handleApproveDraft('rejected')}
                      disabled={approvingDraft}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-red-700 bg-white border border-red-200 rounded-md hover:bg-red-50"
                    >
                      <XCircle className="w-3.5 h-3.5" />
                      Reject Draft
                    </button>
                    <button
                      type="button"
                      onClick={() => handleApproveDraft('approved')}
                      disabled={approvingDraft}
                      className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium text-white bg-emerald-700 rounded-md hover:bg-emerald-800"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Approve &amp; Deliver to Customer
                    </button>
                  </div>
                </div>
              )}

              {/* LYRA Evidence Ledger & Competing Hypotheses (AI-005 / Appendix B) */}
              {latestRun && (
                <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-5">
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-100">
                    <div>
                      <h4 className="text-sm font-semibold text-slate-900">
                        LYRA Competing Hypotheses &amp; Evidence Ledger
                      </h4>
                      <p className="text-xs text-slate-500 mt-0.5">
                        Triage: {latestRun.triage_category} · Intervention Level: {latestRun.intervention_level} · Engine v{latestRun.engine_version}
                      </p>
                    </div>
                    <span className="text-[11px] font-mono text-slate-500">
                      Run {latestRun.id}
                    </span>
                  </div>

                  <div className="text-xs text-slate-700 bg-slate-50 border border-slate-200 rounded p-3">
                    <span className="font-semibold text-slate-900">Triage Rationale: </span>
                    {latestRun.triage_rationale}
                  </div>

                  <div className="space-y-3">
                    {latestRun.hypotheses.map((h, i) => (
                      <div key={i} className="border border-slate-200 rounded-md p-4 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-sm font-semibold text-slate-900">{h.title}</span>
                          <span className="text-xs font-mono text-slate-600">
                            {h.likelihood} · {h.claim_type} · confidence: {h.confidence_band}
                          </span>
                        </div>

                        {h.supporting_evidence.length > 0 && (
                          <div className="text-xs text-slate-700">
                            <span className="font-medium text-emerald-800">Supporting evidence: </span>
                            <ul className="list-disc pl-5 mt-1 space-y-0.5">
                              {h.supporting_evidence.map((ev, j) => (
                                <li key={j}>{ev}</li>
                              ))}
                            </ul>
                          </div>
                        )}

                        {h.contradicting_evidence.length > 0 && (
                          <div className="text-xs text-slate-600">
                            <span className="font-medium text-amber-800">Contradicting evidence: </span>
                            <ul className="list-disc pl-5 mt-1 space-y-0.5">
                              {h.contradicting_evidence.map((ev, j) => (
                                <li key={j}>{ev}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>

                  {/* Safe Actions vs Blocked Actions & Missing Evidence */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-slate-100 text-xs">
                    <div>
                      <div className="font-semibold text-slate-900 mb-1.5">Policy-Checked Customer Actions</div>
                      {latestRun.safe_actions.length === 0 ? (
                        <div className="text-slate-500">No direct customer actions permitted.</div>
                      ) : (
                        <ul className="space-y-1.5 text-slate-700">
                          {latestRun.safe_actions.map((act, i) => (
                            <li key={i} className="flex items-start gap-2">
                              <span className="font-mono font-semibold text-slate-900 shrink-0">[{act.level}]</span>
                              <span>{act.action}</span>
                            </li>
                          ))}
                        </ul>
                      )}

                      {latestRun.blocked_actions.length > 0 && (
                        <div className="mt-3 p-2.5 bg-red-50 border border-red-200 rounded text-red-800">
                          <div className="font-semibold">Blocked by Safety Policy (ENG-008):</div>
                          {latestRun.blocked_actions.map((b, i) => (
                            <div key={i}>· {b}</div>
                          ))}
                        </div>
                      )}
                    </div>

                    <div>
                      <div className="font-semibold text-slate-900 mb-1.5">Targeted Follow-Up / Missing Evidence</div>
                      {latestRun.missing_evidence.length === 0 ? (
                        <div className="text-slate-500">All required material evidence gathered.</div>
                      ) : (
                        <ul className="list-disc pl-4 space-y-1 text-slate-700">
                          {latestRun.missing_evidence.map((m, i) => (
                            <li key={i}>{m}</li>
                          ))}
                        </ul>
                      )}

                      <div className="mt-3 pt-2 border-t border-slate-100">
                        <div className="font-semibold text-slate-900 mb-1">Consulted Sources &amp; Freshness</div>
                        <ul className="space-y-0.5 text-slate-500 font-mono text-[11px]">
                          {latestRun.sources_consulted.map((s, i) => (
                            <li key={i} className="flex items-center gap-1.5">
                              <FileCheck2 className="w-3 h-3 text-slate-400 shrink-0" />
                              <span className="truncate">{s.source} ({s.type})</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Case Conversation Thread & Follow-Up */}
              <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
                <h4 className="text-sm font-semibold text-slate-900">Case Conversation &amp; Evidence Thread</h4>
                <div className="space-y-3 max-h-72 overflow-y-auto">
                  {detail.messages.map((m) => (
                    <div
                      key={m.id}
                      className={`p-3 rounded-md border text-sm ${
                        m.sender_role.includes('lyra')
                          ? 'bg-slate-50 border-slate-200'
                          : 'bg-white border-slate-200'
                      }`}
                    >
                      <div className="flex items-center justify-between text-xs text-slate-500 mb-1">
                        <span className="font-medium text-slate-900">{m.sender_name}</span>
                        <span className="font-mono">
                          {m.evidence_tag ?? m.sender_role} · {new Date(m.created_at).toLocaleString()}
                        </span>
                      </div>
                      <p className="text-slate-700 whitespace-pre-wrap leading-relaxed">{m.body}</p>
                    </div>
                  ))}
                </div>

                <form onSubmit={(e) => handleSendMessage(e, true)} className="pt-3 border-t border-slate-100 space-y-2">
                  <textarea
                    rows={2}
                    placeholder="Add customer follow-up response or field observation (e.g., 'AC was left running all night' or 'We smell burning wire')..."
                    value={replyBody}
                    onChange={(e) => setReplyBody(e.target.value)}
                    className="w-full border border-slate-200 rounded-md p-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                  />
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={(e) => handleSendMessage(e, false)}
                      disabled={sendingReply || !replyBody.trim()}
                      className="px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-md hover:bg-slate-50"
                    >
                      Log Note Only
                    </button>
                    <button
                      type="submit"
                      disabled={sendingReply || !replyBody.trim()}
                      className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50"
                    >
                      <Send className="w-3.5 h-3.5" />
                      {sendingReply ? 'Submitting...' : 'Submit & Re-Run LYRA'}
                    </button>
                  </div>
                </form>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Modal: Create New Customer Support Case */}
      {showNewCase && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-lg w-full p-6">
            <h3 className="text-base font-semibold text-slate-900">Report Solar Issue for LYRA Diagnostics</h3>
            <p className="text-xs text-slate-500 mt-1">
              Runs deterministic Safety Screening first, then assembles digital twin, weather, and exact-model specs.
            </p>
            <form onSubmit={handleCreateCase} className="mt-4 space-y-3 text-sm">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Installation</label>
                  <select
                    value={newCaseInstId}
                    onChange={(e) => setNewCaseInstId(e.target.value)}
                    className="w-full border border-slate-200 rounded px-3 py-1.5 text-sm bg-white"
                  >
                    {installations.map((inst) => (
                      <option key={inst.id} value={inst.id}>
                        {inst.site_name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Intake Channel</label>
                  <select
                    value={newCaseChannel}
                    onChange={(e) => setNewCaseChannel(e.target.value as 'web' | 'whatsapp')}
                    className="w-full border border-slate-200 rounded px-3 py-1.5 text-sm bg-white"
                  >
                    <option value="web">Web Portal</option>
                    <option value="whatsapp">WhatsApp Support</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs text-slate-600 mb-1">Complaint Summary</label>
                <input
                  type="text"
                  required
                  placeholder="e.g., Inverter tripping at 2pm or Burning smell near battery"
                  value={newCaseTitle}
                  onChange={(e) => setNewCaseTitle(e.target.value)}
                  className="w-full border border-slate-200 rounded px-3 py-1.5 text-sm"
                />
              </div>

              <div>
                <label className="block text-xs text-slate-600 mb-1">Observed Symptoms &amp; Context</label>
                <textarea
                  rows={3}
                  required
                  placeholder="Describe display codes, time of day, weather, or any recent appliances added..."
                  value={newCaseSymptom}
                  onChange={(e) => setNewCaseSymptom(e.target.value)}
                  className="w-full border border-slate-200 rounded px-3 py-1.5 text-sm"
                />
              </div>

              <div>
                <label className="block text-xs text-slate-600 mb-1">
                  Field Evidence Photos / Logs (optional, up to {MAX_DRAFT_ATTACHMENTS} files, stored in IndexedDB if offline)
                </label>
                <label className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded cursor-pointer hover:bg-slate-50">
                  <Paperclip className="w-3.5 h-3.5" />
                  <span>Attach Photo or Log</span>
                  <input
                    type="file"
                    multiple
                    accept="image/*,.pdf,.txt,.csv"
                    className="hidden"
                    onChange={(e) => void handleAttachmentFiles(e.target.files)}
                  />
                </label>
                {newCaseAttachments.length > 0 && (
                  <div className="mt-2 space-y-1">
                    {newCaseAttachments.map((att) => (
                      <div key={att.id} className="flex items-center justify-between text-xs bg-slate-50 border border-slate-200 rounded px-2 py-1">
                        <span className="truncate font-mono text-[11px]">
                          {att.name} ({Math.max(1, Math.round(att.size / 1024))} KB)
                        </span>
                        <button
                          type="button"
                          onClick={() => setNewCaseAttachments((prev) => prev.filter((a) => a.id !== att.id))}
                          className="text-slate-500 hover:text-red-700 ml-2"
                        >
                          Remove
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setShowNewCase(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-600"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creatingCase}
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800"
                >
                  {creatingCase ? 'Running Triage & LYRA...' : 'Submit & Run LYRA'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
