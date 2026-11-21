import React, { useEffect, useMemo, useState } from 'react';
import { Search, Upload, CheckCircle2, XCircle, ShieldAlert } from 'lucide-react';
import { apiFetch } from '../api';
import type { EquipmentDocument, EquipmentModel, TenantUser } from '../types';

interface Props {
  activeUser: TenantUser | null;
}

export const KnowledgeRepositoryView: React.FC<Props> = ({ activeUser }) => {
  const [models, setModels] = useState<EquipmentModel[]>([]);
  const [documents, setDocuments] = useState<EquipmentDocument[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedModelFilter, setSelectedModelFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Upload Document Modal
  const [showUpload, setShowUpload] = useState(false);
  const [upModelId, setUpModelId] = useState('');
  const [upTitle, setUpTitle] = useState('');
  const [upDocType, setUpDocType] = useState<'manual' | 'datasheet' | 'fault_codes' | 'compatibility_bulletin' | 'sop'>('manual');
  const [upVersion, setUpVersion] = useState('v1.0');
  const [upVisibility, setUpVisibility] = useState<'shared' | 'private'>('shared');
  const [upSource, setUpSource] = useState('');
  const [upSection, setUpSection] = useState('Electrical Specifications');
  const [upPassage, setUpPassage] = useState('');
  const [upRightsConfirmed, setUpRightsConfirmed] = useState(false);
  const [submittingDoc, setSubmittingDoc] = useState(false);

  // Curator Review Rationale
  const [reviewReasons, setReviewReasons] = useState<Record<string, string>>({});

  const loadKnowledge = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<{ models: EquipmentModel[]; documents: EquipmentDocument[] }>(
        '/api/equipment/knowledge'
      );
      setModels(res.models);
      setDocuments(res.documents);
      if (!upModelId && res.models[0]) setUpModelId(res.models[0].id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load equipment repository.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadKnowledge();
  }, [activeUser?.id, activeUser?.tenant_id]);

  // EKR-006: Exact-model filter applied BEFORE text search
  const filteredDocs = useMemo(() => {
    return documents.filter((doc) => {
      if (selectedModelFilter !== 'all' && doc.equipment_model_id !== selectedModelFilter) return false;
      if (statusFilter !== 'all' && doc.status !== statusFilter) return false;
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const inTitle = doc.title.toLowerCase().includes(q) || doc.model_number.toLowerCase().includes(q);
        const inPassages = doc.passages.some((p) => p.text.toLowerCase().includes(q) || p.section.toLowerCase().includes(q));
        return inTitle || inPassages;
      }
      return true;
    });
  }, [documents, selectedModelFilter, statusFilter, searchQuery]);

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmittingDoc(true);
    setError(null);
    try {
      await apiFetch('/api/equipment/documents', {
        method: 'POST',
        body: JSON.stringify({
          equipment_model_id: upModelId,
          title: upTitle,
          document_type: upDocType,
          version: upVersion,
          effective_date: new Date().toISOString().slice(0, 10),
          visibility: upVisibility,
          source_attribution: upSource,
          rights_confirmed: upRightsConfirmed,
          section_name: upSection,
          passage_text: upPassage,
        }),
      });
      setShowUpload(false);
      setUpTitle('');
      setUpPassage('');
      setUpRightsConfirmed(false);
      await loadKnowledge();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Document submission failed.');
    } finally {
      setSubmittingDoc(false);
    }
  };

  const handleCuratorReview = async (
    docId: string,
    decision: 'approved' | 'rejected' | 'quarantined'
  ) => {
    const reason = reviewReasons[docId]?.trim() || '';
    if (!reason) {
      setError('Enter an explicit curator verification rationale before approving, rejecting, or quarantining.');
      return;
    }
    setError(null);
    try {
      await apiFetch(`/api/equipment/documents/${docId}/review`, {
        method: 'POST',
        body: JSON.stringify({ decision, reason }),
      });
      await loadKnowledge();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Curator review action failed.');
    }
  };

  const isCurator = activeUser?.role === 'knowledge_curator' || activeUser?.role === 'platform_admin';

  return (
    <div className="space-y-6">
      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-xs text-red-800 flex items-center justify-between">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} className="underline font-medium">
            Dismiss
          </button>
        </div>
      )}

      {/* Search & Governance Controls */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-3 flex-1">
          <div className="relative min-w-[220px] flex-1 max-w-sm">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
            <input
              type="text"
              placeholder="Search exact-model fault codes, limits, passages..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-9 pr-3 py-1.5 text-sm border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-amber-500"
            />
          </div>

          <select
            value={selectedModelFilter}
            onChange={(e) => setSelectedModelFilter(e.target.value)}
            className="text-xs font-medium border border-slate-200 rounded-md px-3 py-2 bg-slate-50"
          >
            <option value="all">All Canonical Models ({models.length})</option>
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.manufacturer} {m.model_number}
              </option>
            ))}
          </select>

          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md text-xs">
            {['all', 'approved', 'pending_review'].map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setStatusFilter(st)}
                className={`px-2.5 py-1 rounded font-medium whitespace-nowrap shrink-0 ${
                  statusFilter === st ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                }`}
              >
                {st === 'all' ? 'All Status' : st === 'approved' ? 'Approved' : 'Pending Review'}
              </button>
            ))}
          </div>
        </div>

        <button
          type="button"
          onClick={() => setShowUpload(true)}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 whitespace-nowrap shrink-0"
        >
          <Upload className="w-3.5 h-3.5" />
          Submit Datasheet / SOP
        </button>
      </div>

      {/* Canonical Equipment Catalogue (EKR-001) */}
      <div className="bg-white border border-slate-200 rounded-lg p-5">
        <h3 className="text-sm font-semibold text-slate-900 mb-3">Canonical Manufacturer &amp; Model Catalogue (EKR-001)</h3>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-slate-500">
                <th className="py-2 pr-4 font-medium">Manufacturer</th>
                <th className="py-2 pr-4 font-medium">Model &amp; Variant</th>
                <th className="py-2 pr-4 font-medium">Category</th>
                <th className="py-2 font-medium">Verified Electrical Parameters</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {models.map((m) => (
                <tr key={m.id} className="hover:bg-slate-50">
                  <td className="py-2.5 pr-4 font-medium text-slate-900">{m.manufacturer}</td>
                  <td className="py-2.5 pr-4 font-mono text-slate-800">
                    {m.model_number} <span className="text-slate-400">· {m.variant}</span>
                  </td>
                  <td className="py-2.5 pr-4 capitalize text-slate-600">{m.category.replace('_', ' ')}</td>
                  <td className="py-2.5 font-mono text-[11px] text-slate-600">
                    {Object.entries(m.specs)
                      .slice(0, 5)
                      .map(([k, v]) => `${k}=${v}`)
                      .join(' · ')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Equipment Documents & Curator Review Queue (EKR-004 / EKR-005) */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-900">
            Document Repository &amp; Provenance Ledger ({filteredDocs.length})
          </h3>
          <span className="text-xs text-slate-500">
            {isCurator
              ? 'Curator privileges active: you can approve, reject, or quarantine shared submissions.'
              : 'Switch role to Knowledge Curator in Workspace Governance to review pending shared documents.'}
          </span>
        </div>

        {loading ? (
          <div className="bg-white border border-slate-200 rounded-lg p-6 text-xs text-slate-500">Loading documents...</div>
        ) : filteredDocs.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-lg p-8 text-center text-xs text-slate-500">
            No matching documents found for this exact-model filter.
          </div>
        ) : (
          filteredDocs.map((doc) => (
            <div key={doc.id} className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="text-xs font-mono text-slate-500">
                    {doc.manufacturer} {doc.model_number} · {doc.document_type} · {doc.version} ·{' '}
                    <span className="font-semibold text-slate-700">
                      {doc.visibility === 'private' ? 'Tenant-Private SOP' : 'Shared Catalogue'}
                    </span>
                  </div>
                  <h4 className="text-base font-semibold text-slate-900 mt-0.5">{doc.title}</h4>
                </div>

                <div className="text-right text-xs font-mono">
                  <div
                    className={`font-semibold ${
                      doc.status === 'approved'
                        ? 'text-emerald-700'
                        : doc.status === 'pending_review'
                          ? 'text-amber-700'
                          : 'text-red-700'
                    }`}
                  >
                    {doc.status.replace('_', ' ').toUpperCase()}
                  </div>
                  <div className="text-[11px] text-slate-400">SHA-256: {doc.content_hash.slice(0, 12)}…</div>
                </div>
              </div>

              <div className="text-xs text-slate-600">
                Source: {doc.source_attribution} · Uploaded by {doc.uploaded_by_name || doc.owner_tenant_id} · Rights confirmed:{' '}
                <span className="font-mono">{doc.rights_confirmed ? 'YES' : 'NO'}</span>
              </div>

              {/* Extracted Citations */}
              <div className="space-y-2 pt-2 border-t border-slate-100">
                {doc.passages.map((p, idx) => (
                  <div key={idx} className="bg-slate-50 border border-slate-200 rounded p-3 text-xs">
                    <div className="font-mono text-[11px] text-slate-500 mb-1">
                      Page {p.page} · {p.section} · Extraction confidence {Math.round(p.confidence * 100)}%
                    </div>
                    <p className="text-slate-800 leading-relaxed">{p.text}</p>
                  </div>
                ))}
              </div>

              {doc.review_reason && (
                <div className="text-xs text-slate-500">
                  <span className="font-medium text-slate-700">Curator Review Note: </span>
                  {doc.review_reason}
                </div>
              )}

              {/* Real Curator Controls for pending_review docs */}
              {doc.status === 'pending_review' && (
                <div className="pt-3 border-t border-slate-100 space-y-2">
                  {isCurator ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        placeholder="Enter provenance & model verification rationale..."
                        value={reviewReasons[doc.id] || ''}
                        onChange={(e) => setReviewReasons({ ...reviewReasons, [doc.id]: e.target.value })}
                        className="flex-1 min-w-[240px] border border-slate-200 rounded px-3 py-1.5 text-xs"
                      />
                      <button
                        type="button"
                        onClick={() => handleCuratorReview(doc.id, 'approved')}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-white bg-emerald-700 rounded hover:bg-emerald-800"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        Approve Shared Publication
                      </button>
                      <button
                        type="button"
                        onClick={() => handleCuratorReview(doc.id, 'quarantined')}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded hover:bg-amber-100"
                      >
                        <ShieldAlert className="w-3.5 h-3.5" />
                        Quarantine
                      </button>
                      <button
                        type="button"
                        onClick={() => handleCuratorReview(doc.id, 'rejected')}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-red-700 bg-white border border-red-200 rounded hover:bg-red-50"
                      >
                        <XCircle className="w-3.5 h-3.5" />
                        Reject
                      </button>
                    </div>
                  ) : (
                    <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded px-3 py-2">
                      Held out of shared LYRA retrieval until reviewed by an authorised Knowledge Curator (EKR-004).
                    </div>
                  )}
                </div>
              )}
            </div>
          ))
        )}
      </div>

      {/* Modal: Submit Equipment Document */}
      {showUpload && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-lg w-full p-6">
            <h3 className="text-base font-semibold text-slate-900">Submit Equipment Document or Private SOP</h3>
            <p className="text-xs text-slate-500 mt-1">
              Shared submissions enter Curator Review (EKR-004). Private SOPs remain strictly isolated to your tenant (EKR-008).
            </p>
            <form onSubmit={handleUpload} className="mt-4 space-y-3 text-sm">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Target Canonical Model</label>
                  <select
                    value={upModelId}
                    onChange={(e) => setUpModelId(e.target.value)}
                    className="w-full border border-slate-200 rounded px-3 py-1.5 bg-white text-xs"
                  >
                    {models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.manufacturer} {m.model_number}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Scope / Visibility</label>
                  <select
                    value={upVisibility}
                    onChange={(e) => setUpVisibility(e.target.value as 'shared' | 'private')}
                    className="w-full border border-slate-200 rounded px-3 py-1.5 bg-white text-xs"
                  >
                    <option value="shared">Shared Repository (Requires Curator Approval)</option>
                    <option value="private">Tenant-Private Procedure (Isolated)</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2">
                  <label className="block text-xs text-slate-600 mb-1">Document Title</label>
                  <input
                    type="text"
                    required
                    value={upTitle}
                    onChange={(e) => setUpTitle(e.target.value)}
                    placeholder="e.g., Deye SUN-5K Firmware v3102 Fault Addendum"
                    className="w-full border border-slate-200 rounded px-3 py-1.5 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Version</label>
                  <input
                    type="text"
                    required
                    value={upVersion}
                    onChange={(e) => setUpVersion(e.target.value)}
                    className="w-full border border-slate-200 rounded px-3 py-1.5 text-xs font-mono"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Document Type</label>
                  <select
                    value={upDocType}
                    onChange={(e) => setUpDocType(e.target.value as typeof upDocType)}
                    className="w-full border border-slate-200 rounded px-3 py-1.5 bg-white text-xs"
                  >
                    <option value="manual">Manual</option>
                    <option value="datasheet">Datasheet</option>
                    <option value="fault_codes">Fault Code Bulletin</option>
                    <option value="compatibility_bulletin">Compatibility Bulletin</option>
                    <option value="sop">Installer SOP</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Source Attribution</label>
                  <input
                    type="text"
                    required
                    value={upSource}
                    onChange={(e) => setUpSource(e.target.value)}
                    placeholder="Manufacturer URL or Tech Bulletin ID"
                    className="w-full border border-slate-200 rounded px-3 py-1.5 text-xs"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs text-slate-600 mb-1">Section Title</label>
                <input
                  type="text"
                  required
                  value={upSection}
                  onChange={(e) => setUpSection(e.target.value)}
                  className="w-full border border-slate-200 rounded px-3 py-1.5 text-xs"
                />
              </div>

              <div>
                <label className="block text-xs text-slate-600 mb-1">Extracted Technical Passage / Limits</label>
                <textarea
                  rows={3}
                  required
                  value={upPassage}
                  onChange={(e) => setUpPassage(e.target.value)}
                  placeholder="Paste verified specifications, voltage limits, or fault code definitions..."
                  className="w-full border border-slate-200 rounded px-3 py-1.5 text-xs"
                />
              </div>

              <label className="flex items-start gap-2 text-xs text-slate-700 pt-1">
                <input
                  type="checkbox"
                  checked={upRightsConfirmed}
                  onChange={(e) => setUpRightsConfirmed(e.target.checked)}
                  className="mt-0.5 accent-slate-900"
                />
                <span>
                  I confirm I hold a permitted basis/licence to submit and share this technical documentation (EKR-011).
                </span>
              </label>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button type="button" onClick={() => setShowUpload(false)} className="px-4 py-2 text-xs text-slate-600">
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingDoc}
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800"
                >
                  {submittingDoc ? 'Hashing & Ingesting...' : 'Submit Document'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
