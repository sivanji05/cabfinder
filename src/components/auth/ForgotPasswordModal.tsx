import React, { useEffect, useState } from 'react';
import { X, Mail, User, KeyRound, CheckCircle2, Loader2, AlertTriangle } from 'lucide-react';
import { submitPasswordResetRequest } from '../../services/supabase';

interface ForgotPasswordModalProps {
  onClose: () => void;
  onShowToast: (message: string, type?: 'success' | 'error' | 'info') => void;
  /** Called when the employee is not found and taps "Register now". */
  onGoToRegister?: () => void;
}

export const ForgotPasswordModal: React.FC<ForgotPasswordModalProps> = ({ onClose, onShowToast, onGoToRegister }) => {
  const [employeeId, setEmployeeId] = useState('');
  const [email, setEmail] = useState('');
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState<'submitted' | 'already_pending' | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotFound(false);

    const cleanEmail = email.trim().toLowerCase();
    if (!/^\d{8}$/.test(employeeId)) {
      setError('Employee ID must be exactly 8 digits.');
      return;
    }
    if (!/^[a-zA-Z0-9._%+-]+@gmail\.com$/i.test(cleanEmail)) {
      setError('Enter your registered personal email (must end with @gmail.com).');
      return;
    }

    setLoading(true);
    const { status, error: err } = await submitPasswordResetRequest(employeeId, cleanEmail);
    setLoading(false);

    if (err) {
      setError(err);
      onShowToast(err, 'error');
      return;
    }
    if (status === 'not_found') {
      setNotFound(true);
      return;
    }
    setDone(status === 'already_pending' ? 'already_pending' : 'submitted');
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Forgot password"
    >
      <div
        className="w-full max-w-sm bg-white rounded-2xl shadow-xl border border-slate-200 p-5 sm:p-6"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 mb-4">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-emerald-50 flex items-center justify-center">
              <KeyRound className="w-4.5 h-4.5 text-emerald-600" />
            </div>
            <h2 className="text-base font-bold text-slate-900">Forgot password?</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="min-h-[40px] min-w-[40px] -mr-2 -mt-2 flex items-center justify-center rounded-xl text-slate-400 hover:text-slate-600 hover:bg-slate-50"
          >
            <X className="w-4.5 h-4.5" />
          </button>
        </div>

        {done ? (
          <div className="text-center py-2">
            <CheckCircle2 className="w-10 h-10 text-emerald-600 mx-auto mb-3" />
            <p className="text-sm font-semibold text-slate-900">
              {done === 'already_pending' ? 'Request already sent' : 'Request submitted'}
            </p>
            <p className="text-xs text-slate-600 mt-2 leading-relaxed">
              {done === 'already_pending' ? 'Your earlier request is still waiting for the admin. ' : 'Your admin will verify it. '}
              Once the admin has completed your request, clear your browser&apos;s cookies (site data) and register
              again with the same Employee ID and email.
            </p>
            <button
              type="button"
              onClick={onClose}
              className="mt-5 w-full min-h-[46px] text-sm font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl transition-colors"
            >
              Back to Sign In
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <p className="text-xs text-slate-500">
              Enter your Employee ID and registered email. The admin will verify and reset your account.
            </p>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                Employee ID <span className="text-rose-500">*</span>
              </label>
              <div className="relative">
                <User className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={8}
                  required
                  placeholder="8-digit Employee ID"
                  value={employeeId}
                  onChange={e => {
                    setEmployeeId(e.target.value.replace(/\D/g, '').slice(0, 8));
                    setError('');
                    setNotFound(false);
                  }}
                  className="w-full min-h-[46px] pl-10 pr-3 py-2.5 text-base sm:text-sm font-mono rounded-xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                Registered email <span className="text-rose-500">*</span>
              </label>
              <div className="relative">
                <Mail className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                <input
                  type="email"
                  inputMode="email"
                  autoComplete="email"
                  required
                  placeholder="name@gmail.com"
                  value={email}
                  onChange={e => {
                    setEmail(e.target.value);
                    setError('');
                    setNotFound(false);
                  }}
                  className="w-full min-h-[46px] pl-10 pr-3 py-2.5 text-base sm:text-sm rounded-xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600"
                />
              </div>
            </div>

            {notFound && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-3">
                <p className="flex items-center gap-1.5 text-xs font-semibold text-amber-800">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" /> Employee not found
                </p>
                <p className="text-xs text-amber-800/90 mt-1 leading-relaxed">
                  No account matches this Employee ID and email. Check the details, or register first.
                </p>
                {onGoToRegister && (
                  <button
                    type="button"
                    onClick={onGoToRegister}
                    className="mt-2 text-xs font-semibold text-emerald-700 hover:text-emerald-800 hover:underline underline-offset-2"
                  >
                    Register now
                  </button>
                )}
              </div>
            )}

            {error && (
              <p className="text-xs text-rose-600 bg-rose-50 border border-rose-100 rounded-lg px-3 py-2">{error}</p>
            )}

            <button
              type="submit"
              disabled={loading}
              className="w-full min-h-[46px] flex items-center justify-center gap-2 text-sm font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-xl transition-colors"
            >
              {loading && <Loader2 className="w-4 h-4 animate-spin" />}
              {loading ? 'Sending...' : 'Submit request'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
};
