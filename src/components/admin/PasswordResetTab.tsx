import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw, KeyRound, Trash2, X, ShieldAlert, Loader2 } from 'lucide-react';
import { getResetRequests, completeResetRequest, dismissResetRequest } from '../../services/supabase';
import type { PasswordResetRequest } from '../../services/supabase';

interface PasswordResetTabProps {
  onShowToast: (message: string, type?: 'success' | 'error' | 'info') => void;
  onCountChange?: (pending: number) => void;
}

const STATUS_STYLE: Record<PasswordResetRequest['status'], string> = {
  pending: 'bg-amber-100 text-amber-800',
  completed: 'bg-emerald-100 text-emerald-800',
  dismissed: 'bg-slate-100 text-slate-600'
};

const fmt = (iso: string) =>
  new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

export const PasswordResetTab: React.FC<PasswordResetTabProps> = ({ onShowToast, onCountChange }) => {
  const [requests, setRequests] = useState<PasswordResetRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [confirmReq, setConfirmReq] = useState<PasswordResetRequest | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const res = await getResetRequests();
    if (res.error) onShowToast(res.error, 'error');
    setRequests(res.data);
    onCountChange?.(res.data.filter(r => r.status === 'pending').length);
    setLoading(false);
  }, [onShowToast, onCountChange]);

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleDelete = async () => {
    if (!confirmReq) return;
    setBusy(true);
    const { error } = await completeResetRequest(confirmReq.id);
    setBusy(false);
    if (error) {
      onShowToast(error, 'error');
      return;
    }
    onShowToast(`Account ${confirmReq.employee_id} deleted. The employee can register again.`, 'success');
    setConfirmReq(null);
    load();
  };

  const handleDismiss = async (req: PasswordResetRequest) => {
    const { error } = await dismissResetRequest(req.id);
    if (error) {
      onShowToast(error, 'error');
      return;
    }
    onShowToast('Request dismissed.', 'info');
    load();
  };

  const pending = requests.filter(r => r.status === 'pending');

  return (
    <div className="bg-white rounded-2xl sm:rounded-3xl border border-slate-200 shadow-xs overflow-hidden">
      <div className="p-3.5 sm:p-5 border-b border-slate-100 flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-emerald-600" /> Password reset requests
          </h3>
          <p className="text-xs text-slate-500 mt-1">
            Verify the person first (call, WhatsApp or in person). Deleting the account lets them register again with the
            same Employee ID and email.
          </p>
        </div>
        <button
          type="button"
          onClick={load}
          aria-label="Refresh requests"
          className="min-h-[44px] min-w-[44px] shrink-0 flex items-center justify-center rounded-xl border border-slate-200 bg-white hover:bg-slate-50"
        >
          <RefreshCw className={`w-4 h-4 text-slate-600 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {loading && requests.length === 0 ? (
        <div className="py-14 text-center text-sm text-slate-500">Loading requests...</div>
      ) : requests.length === 0 ? (
        <div className="py-14 text-center text-sm text-slate-500">No password reset requests yet.</div>
      ) : (
        <>
          <div className="px-3.5 sm:px-5 py-2.5 text-xs text-slate-500 bg-slate-50/60 border-b border-slate-100">
            {pending.length} pending · showing the latest {requests.length}
          </div>
          <ul className="divide-y divide-slate-100">
            {requests.map(r => (
              <li key={r.id} className="p-3.5 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-semibold text-slate-900">{r.employee_id}</span>
                    <span className={`px-2 py-0.5 rounded-md text-[11px] font-semibold ${STATUS_STYLE[r.status]}`}>
                      {r.status === 'pending' ? 'Pending' : r.status === 'completed' ? 'Completed' : 'Dismissed'}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-md text-[11px] font-semibold ${
                        r.matched ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'
                      }`}
                    >
                      {r.matched ? 'ID + email match' : 'No match'}
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 break-all mt-1">{r.personal_email}</p>
                  <p className="text-[11px] text-slate-400 mt-0.5">Requested {fmt(r.created_at)}</p>
                </div>

                {r.status === 'pending' && (
                  <div className="flex items-center gap-2 shrink-0">
                    {r.matched && (
                      <button
                        type="button"
                        onClick={() => setConfirmReq(r)}
                        className="min-h-[40px] px-3 flex items-center gap-1.5 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-xl transition-colors"
                      >
                        <Trash2 className="w-3.5 h-3.5" /> Delete account
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleDismiss(r)}
                      className="min-h-[40px] px-3 flex items-center gap-1.5 text-xs font-semibold text-slate-600 border border-slate-200 bg-white hover:bg-slate-50 rounded-xl transition-colors"
                    >
                      <X className="w-3.5 h-3.5" /> Dismiss
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </>
      )}

      {confirmReq && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50"
          onClick={() => !busy && setConfirmReq(null)}
          role="dialog"
          aria-modal="true"
        >
          <div
            className="w-full max-w-sm bg-white rounded-2xl shadow-xl border border-slate-200 p-5"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 text-rose-700 mb-2">
              <ShieldAlert className="w-5 h-5" />
              <h4 className="text-sm font-bold">Delete this account?</h4>
            </div>
            <p className="text-xs text-slate-600 leading-relaxed">
              Employee ID <span className="font-mono font-semibold">{confirmReq.employee_id}</span>
              <br />
              <span className="break-all">{confirmReq.personal_email}</span>
            </p>
            <p className="text-xs text-slate-600 leading-relaxed mt-3">
              Make sure this request really came from that employee. Their login and profile will be removed, and they can
              register again with the same details.
            </p>
            <div className="flex gap-2.5 mt-5">
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmReq(null)}
                className="flex-1 min-h-[44px] text-sm font-semibold text-slate-700 border border-slate-200 rounded-xl hover:bg-slate-50 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleDelete}
                className="flex-1 min-h-[44px] flex items-center justify-center gap-2 text-sm font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-xl disabled:opacity-50"
              >
                {busy && <Loader2 className="w-4 h-4 animate-spin" />}
                Delete account
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
