import React, { useEffect, useState } from 'react';
import { Lock, Eye, EyeOff, Loader2, AlertTriangle } from 'lucide-react';
import { supabase, updatePasswordAfterRecovery, signOutUser } from '../../services/supabase';
import { CabFinderLogo } from '../common/CabFinderLogo';

interface ResetPasswordPageProps {
  /** Password changed. The user is signed out and sent to the Sign In screen. */
  onFinished: (notice: { title: string; text: string }) => void;
  /** The link had no valid session (expired / already used). */
  onBack: (errorText: string) => void;
}

export const ResetPasswordPage: React.FC<ResetPasswordPageProps> = ({ onFinished, onBack }) => {
  const [checking, setChecking] = useState(true);
  const [hasSession, setHasSession] = useState(false);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [show, setShow] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!supabase) {
      setChecking(false);
      return;
    }
    // getSession waits until the Supabase client has processed the link in the URL
    supabase.auth.getSession().then(({ data }) => {
      setHasSession(!!data.session);
      setChecking(false);
    });
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (password.length < 8) {
      setError('Password must be at least 8 characters long.');
      return;
    }
    if (password !== confirm) {
      setError('Passwords do not match.');
      return;
    }

    setLoading(true);
    const { error: err } = await updatePasswordAfterRecovery(password);
    if (err) {
      setLoading(false);
      setError(err);
      return;
    }
    await signOutUser();
    setLoading(false);
    onFinished({
      title: 'Password updated',
      text: 'Your password was changed successfully. Please sign in with your new password.'
    });
  };

  return (
    <div className="flex-1 bg-slate-50 flex flex-col justify-center py-6 sm:py-12 px-4 sm:px-6 lg:px-8">
      <div className="mx-auto w-full max-w-md text-center">
        <div className="inline-flex items-center justify-center w-12 h-12 rounded-2xl bg-emerald-600 text-white shadow-sm mb-3">
          <CabFinderLogo className="w-7 h-7" />
        </div>
        <h1 className="text-2xl sm:text-3xl font-extrabold text-slate-900 tracking-tight">CabFinder</h1>
      </div>

      <div className="mt-5 sm:mt-8 mx-auto w-full max-w-md">
        <div className="bg-white py-6 px-4 sm:py-8 sm:px-10 rounded-2xl border border-slate-200 shadow-sm">
          {checking ? (
            <div className="py-10 flex justify-center">
              <Loader2 className="w-6 h-6 text-emerald-600 animate-spin" />
            </div>
          ) : !hasSession ? (
            <div className="text-center space-y-4">
              <AlertTriangle className="w-10 h-10 text-amber-500 mx-auto" />
              <p className="text-sm font-semibold text-slate-900">This reset link is invalid or has expired</p>
              <p className="text-xs text-slate-500">Go back and use &quot;Forgot password?&quot; to get a new link.</p>
              <button
                type="button"
                onClick={() => onBack('This reset link is invalid or has expired. Use "Forgot password?" to get a new one.')}
                className="w-full min-h-[46px] text-sm font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl"
              >
                Back to Sign In
              </button>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="text-center">
                <h2 className="text-lg sm:text-xl font-bold text-slate-900">Set a new password</h2>
                <p className="mt-1 text-xs sm:text-sm text-slate-500">Choose a password you have not used here before.</p>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                  New password <span className="text-rose-500">*</span>
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                  <input
                    type={show ? 'text' : 'password'}
                    autoComplete="new-password"
                    required
                    minLength={8}
                    value={password}
                    onChange={e => {
                      setPassword(e.target.value);
                      setError('');
                    }}
                    placeholder="At least 8 characters"
                    className="w-full min-h-[46px] pl-10 pr-11 py-2.5 text-base sm:text-sm rounded-xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600"
                  />
                  <button
                    type="button"
                    onClick={() => setShow(s => !s)}
                    aria-label={show ? 'Hide password' : 'Show password'}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 min-h-[40px] min-w-[40px] flex items-center justify-center text-slate-400 hover:text-slate-600"
                  >
                    {show ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Confirm new password <span className="text-rose-500">*</span>
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                  <input
                    type={show ? 'text' : 'password'}
                    autoComplete="new-password"
                    required
                    value={confirm}
                    onChange={e => {
                      setConfirm(e.target.value);
                      setError('');
                    }}
                    placeholder="Re-enter the password"
                    className="w-full min-h-[46px] pl-10 pr-3 py-2.5 text-base sm:text-sm rounded-xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600"
                  />
                </div>
              </div>

              {error && (
                <p className="text-xs text-rose-600 bg-rose-50 border border-rose-100 rounded-lg px-3 py-2">{error}</p>
              )}

              <button
                type="submit"
                disabled={loading}
                className="w-full min-h-[46px] flex items-center justify-center gap-2 text-sm font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-xl transition-colors"
              >
                {loading && <Loader2 className="w-4 h-4 animate-spin" />}
                {loading ? 'Saving...' : 'Save new password'}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
