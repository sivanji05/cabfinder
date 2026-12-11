import React, { useState, useEffect, useRef } from 'react';
import { UserProfile, FinalCab, ToastMessage } from './types';
import { fetchCurrentUser, signOutUser, supabase, pingSupabaseKeepAlive, isRealSupabaseConnected, isRegistrationInProgress, AUTH_LINK } from './services/supabase';
import { Navbar, MobileBottomNav } from './components/common/Navbar';
import { Footer } from './components/common/Footer';
import { ToastContainer } from './components/common/Toast';
import { SupabaseConfigModal } from './components/common/SupabaseConfigModal';
import { AuthPage } from './components/auth/AuthPage';
import { ResetPasswordPage } from './components/auth/ResetPasswordPage';
import { SearchDashboard } from './components/employee/SearchDashboard';
import { CabRequestModal } from './components/employee/CabRequestModal';
import { ReportWrongModal } from './components/employee/ReportWrongModal';
import { AdminPanel } from './components/admin/AdminPanel';

export default function App() {
  const [currentUser, setCurrentUser] = useState<UserProfile | null>(null);
  const [authChecking, setAuthChecking] = useState<boolean>(() => isRealSupabaseConnected());
  const [currentView, setCurrentView] = useState<'search' | 'admin'>('search');

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  // Email links: 'recovery' = reset-password link, 'verified' = verify-email link,
  // 'checking' = opened from an email link whose type is not in the URL (e.g. ?code=...); decided a moment later.
  type LinkFlow = 'recovery' | 'verified' | 'checking' | null;
  const initialFlow: LinkFlow =
    AUTH_LINK.type === 'recovery'
      ? 'recovery'
      : AUTH_LINK.type === 'signup'
        ? 'verified'
        : AUTH_LINK.hasAuthParams
          ? 'checking'
          : null;
  const verifiedHandledRef = useRef(false);
  const [linkFlow, setLinkFlow] = useState<LinkFlow>(initialFlow);
  const linkFlowRef = useRef<LinkFlow>(initialFlow);
  const [authNotice, setAuthNotice] = useState<{ title: string; text: string } | null>(null);
  const [authLinkError, setAuthLinkError] = useState<string | null>(
    AUTH_LINK.error ? `${AUTH_LINK.error} Use "Forgot password?" or "Resend verification email" to get a new link.` : null
  );

  const finishLinkFlow = () => {
    linkFlowRef.current = null;
    setLinkFlow(null);
  };

  // Modals
  const [isRequestModalOpen, setIsRequestModalOpen] = useState(false);
  const [isDbConfigOpen, setIsDbConfigOpen] = useState(false);
  const [reportingCab, setReportingCab] = useState<FinalCab | null>(null);

  // Toasts
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const showToast = (message: string, type: 'success' | 'error' | 'info' = 'info') => {
    const id = Date.now().toString() + Math.random().toString(36).substring(2, 6);
    setToasts(prev => [...prev, { id, message, type }]);
  };

  const dismissToast = (id: string) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  };

  // Auth Success Handler (Role-based auto routing)
  const handleAuthSuccess = (profile: UserProfile) => {
    setAuthNotice(null);
    setAuthLinkError(null);
    setCurrentUser(profile);
    if (profile.role === 'admin') {
      setCurrentView('admin');
    } else {
      setCurrentView('search');
    }
  };

  // Listen for live Supabase session changes directly from DB
  useEffect(() => {
    const client = supabase;
    if (!client) {
      setAuthChecking(false);
      return;
    }

    const startFlow = linkFlowRef.current;

    fetchCurrentUser()
      .then(async profile => {
        let flow = startFlow;

        if (flow === 'checking') {
          // Link type unknown: give a PASSWORD_RECOVERY event a moment to arrive.
          // If it does not, this was an email-verification link.
          await new Promise(resolve => setTimeout(resolve, 900));
          flow = linkFlowRef.current === 'recovery' ? 'recovery' : 'verified';
        }

        if (flow === 'verified') {
          // Email verified: do not keep the session, send the user to Sign In
          if (!verifiedHandledRef.current) {
            verifiedHandledRef.current = true;
            await signOutUser();
            setAuthNotice({ title: 'Email verified', text: 'Your email is verified. Please sign in to continue.' });
          }
          if (linkFlowRef.current !== 'recovery') finishLinkFlow();
          return;
        }
        if (flow === 'recovery') return; // the "set new password" screen takes over

        if (profile) {
          handleAuthSuccess(profile);
        }
      })
      .finally(() => {
        setAuthChecking(false);
      });

    const { data: authListener } = client.auth.onAuthStateChange(async (event, session) => {
      if (event === 'PASSWORD_RECOVERY') {
        // Reset-password link opened (works for every link format): show the "set new password" screen
        linkFlowRef.current = 'recovery';
        setLinkFlow('recovery');
        return;
      }
      if (isRegistrationInProgress()) return; // don't auto-login right after registering
      if ((event === 'SIGNED_IN' || event === 'USER_UPDATED') && session?.user) {
        if (linkFlowRef.current) return; // an email link is being handled separately
        const { data: profileData } = await client
          .from('profiles')
          .select('*')
          .eq('id', session.user.id)
          .maybeSingle();

        const profile: UserProfile = {
          id: session.user.id,
          personal_email: profileData?.personal_email || session.user.email || '',
          employee_id: profileData?.employee_id || session.user.user_metadata?.employee_id || null,
          role: profileData?.role === 'admin' ? 'admin' : 'employee',
          full_name: profileData?.full_name || session.user.user_metadata?.full_name,
          phone_number: profileData?.phone_number
        };

        handleAuthSuccess(profile);
      } else if (event === 'SIGNED_OUT') {
        setCurrentUser(null);
        setCurrentView('search');
      }
    });

    return () => {
      authListener.subscription.unsubscribe();
    };
  }, []);

  // Supabase Free-Tier Keep-Alive Ping (prevents 7-day inactivity pause)
  useEffect(() => {
    pingSupabaseKeepAlive();
    const interval = setInterval(() => {
      pingSupabaseKeepAlive();
    }, 6 * 60 * 60 * 1000);

    return () => clearInterval(interval);
  }, []);

  // Sign out
  const handleSignOut = async () => {
    await signOutUser();
    setCurrentUser(null);
    setCurrentView('search');
    showToast('Signed out of CabFinder', 'info');
  };

  // Quick view toggle between Admin Approvals and Employee Directory (for admin users)
  const handleQuickToggleRole = () => {
    if (!currentUser || currentUser.role !== 'admin') return;
    const nextView = currentView === 'admin' ? 'search' : 'admin';
    setCurrentView(nextView);
    scrollContainerRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
    showToast(`Switched view to ${nextView === 'admin' ? 'Admin Approvals' : 'Employee Directory'}`, 'info');
  };

  const handleNavigateView = (view: 'search' | 'admin') => {
    setCurrentView(view);
    scrollContainerRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  if (authChecking) {
    return (
      <div className="min-h-[100dvh] bg-slate-50 text-slate-600 flex items-center justify-center p-4">
        <div className="text-center space-y-2">
          <div className="w-8 h-8 border-2 border-emerald-600 border-t-transparent rounded-full animate-spin mx-auto" />
          <p className="text-xs font-medium text-slate-500">Connecting to database...</p>
        </div>
      </div>
    );
  }

  // Reset-password link opened: show the "set new password" screen
  if (linkFlow === 'recovery') {
    return (
      <div className="min-h-[100dvh] bg-slate-50 text-slate-900 flex flex-col justify-between">
        <ResetPasswordPage
          onFinished={notice => {
            setAuthNotice(notice);
            setAuthLinkError(null);
            setCurrentUser(null);
            finishLinkFlow();
          }}
          onBack={errorText => {
            setAuthNotice(null);
            setAuthLinkError(errorText);
            setCurrentUser(null);
            finishLinkFlow();
          }}
        />
        <Footer />
        <ToastContainer toasts={toasts} onDismiss={dismissToast} />
      </div>
    );
  }

  // If user is not authenticated, show Auth Page
  if (!currentUser) {
    return (
      <div className="min-h-[100dvh] bg-slate-50 text-slate-900 flex flex-col justify-between">
        <AuthPage
          onAuthSuccess={handleAuthSuccess}
          onShowToast={showToast}
          initialNotice={authNotice ?? undefined}
          initialError={authLinkError ?? undefined}
          onNoticeDismissed={() => {
            setAuthNotice(null);
            setAuthLinkError(null);
          }}
        />
        <Footer />
        <ToastContainer toasts={toasts} onDismiss={dismissToast} />
      </div>
    );
  }

  return (
    <div className="h-[100dvh] overflow-hidden md:h-auto md:min-h-[100dvh] md:overflow-visible bg-slate-50 text-slate-900 flex flex-col selection:bg-emerald-500/20 selection:text-emerald-900">
      {/* Pinned Top Bar */}
      <Navbar
        user={currentUser}
        currentView={currentView}
        onChangeView={handleNavigateView}
        onRequestCab={() => setIsRequestModalOpen(true)}
        onOpenDbConfig={() => setIsDbConfigOpen(true)}
        onSignOut={handleSignOut}
        onQuickToggleRole={handleQuickToggleRole}
      />

      {/* Middle Scrollable Content Region on Mobile */}
      <div
        ref={scrollContainerRef}
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-y-contain md:overflow-visible flex flex-col"
      >
        <main className="flex-1 pb-4 sm:pb-8">
          {currentView === 'admin' && currentUser.role === 'admin' ? (
            <AdminPanel onShowToast={showToast} />
          ) : (
            <SearchDashboard
              onOpenRequestModal={() => setIsRequestModalOpen(true)}
              onReportWrongNumber={cab => setReportingCab(cab)}
              onShowToast={showToast}
            />
          )}
        </main>

        {/* Small Clean Footer */}
        <Footer />
      </div>

      {/* Permanently Pinned Bottom Thumb Bar on Mobile */}
      <MobileBottomNav
        user={currentUser}
        currentView={currentView}
        onSelectSearch={() => handleNavigateView('search')}
        onRequestCab={() => setIsRequestModalOpen(true)}
        onSelectAdmin={() => handleNavigateView('admin')}
        onOpenDbConfig={() => setIsDbConfigOpen(true)}
      />

      {/* Dual-Option Cab Request Modal (Dynamic rows + Bulk CSV) */}
      <CabRequestModal
        isOpen={isRequestModalOpen}
        userId={currentUser.id}
        userEmail={currentUser.personal_email}
        onClose={() => setIsRequestModalOpen(false)}
        onSuccess={() => {}}
        onShowToast={showToast}
      />

      {/* Report Wrong / Driver Outdated Modal */}
      <ReportWrongModal
        cab={reportingCab}
        userId={currentUser.id}
        userEmail={currentUser.personal_email}
        onClose={() => setReportingCab(null)}
        onSuccess={() => {}}
        onShowToast={showToast}
      />

      {/* Supabase Database Schema & Setup Modal (Admin only) */}
      {currentUser.role === 'admin' && (
        <SupabaseConfigModal
          isOpen={isDbConfigOpen}
          onClose={() => setIsDbConfigOpen(false)}
          onShowToast={showToast}
        />
      )}

      {/* Toast Notification Container */}
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
