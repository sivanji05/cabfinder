import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { UserProfile, FinalCab, UnapprovedCab, CabRequestType, RouteArea } from '../types';

// ==========================================
// SUPABASE CLIENT INITIALIZATION
// ==========================================

const getStoredConfig = () => {
  const url = localStorage.getItem('cabfinder_supabase_url') || import.meta.env.VITE_SUPABASE_URL || '';
  const key = localStorage.getItem('cabfinder_supabase_anon_key') || import.meta.env.VITE_SUPABASE_ANON_KEY || '';
  return { url: url.trim(), key: key.trim() };
};

let { url: supabaseUrl, key: supabaseAnonKey } = getStoredConfig();

// ------------------------------------------------------------------
// Email links (verify email / reset password) open the app with tokens in the URL.
// Read what kind of link it was BEFORE the Supabase client processes (and clears) the URL.
// ------------------------------------------------------------------
export interface AuthLinkInfo {
  type: string | null; // 'signup' | 'recovery' | ... (null when the link format has no type, e.g. ?code=...)
  error: string | null; // human readable error, e.g. expired link
  hasAuthParams: boolean; // the page was opened from an email link (tokens or ?code in the URL)
}

const readAuthLink = (): AuthLinkInfo => {
  if (typeof window === 'undefined') return { type: null, error: null, hasAuthParams: false };
  const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const query = new URLSearchParams(window.location.search);
  const type = params.get('type') || query.get('type');
  const rawError = params.get('error_description') || query.get('error_description');
  const errorCode = params.get('error_code') || query.get('error_code');
  let error: string | null = null;
  if (rawError || errorCode) {
    error =
      errorCode === 'otp_expired' || /expired|invalid/i.test(rawError || '')
        ? 'This email link is invalid or has expired.'
        : (rawError || 'This email link could not be used.').replace(/\+/g, ' ');
  }
  const allParams = window.location.search.replace(/^\?/, '') + '&' + window.location.hash.replace(/^#/, '');
  const hasAuthParams = /(^|&)(access_token|refresh_token|code|token_hash)=/.test(allParams);
  return { type, error, hasAuthParams };
};

export const AUTH_LINK: AuthLinkInfo = readAuthLink();
if (typeof window !== 'undefined' && (AUTH_LINK.type || AUTH_LINK.hasAuthParams || AUTH_LINK.error)) {
  // helps to debug email links (no tokens are logged)
  console.info('[CabFinder] opened from an email link:', {
    type: AUTH_LINK.type,
    hasAuthParams: AUTH_LINK.hasAuthParams,
    error: AUTH_LINK.error
  });
}

export let supabase: SupabaseClient | null = null;
if (supabaseUrl && supabaseAnonKey && supabaseUrl.startsWith('http')) {
  try {
    // 'implicit' flow: email links also work when opened in a different browser/app than the one used to request them
    supabase = createClient(supabaseUrl, supabaseAnonKey, {
      auth: { flowType: 'implicit', detectSessionInUrl: true, persistSession: true, autoRefreshToken: true }
    });
  } catch (err) {
    console.warn('Invalid Supabase configuration provided:', err);
    supabase = null;
  }
}

// Clean up any legacy browser local-storage test data
if (typeof window !== 'undefined') {
  [
    'profiles',
    'final_cabs',
    'unapproved_cabs',
    'user_passwords',
    'active_user',
    'recent_searches',
    'last_keepalive'
  ].forEach(key => {
    try {
      localStorage.removeItem('cabfinder_' + key);
    } catch {
      // Ignore storage access errors
    }
  });
}

export const isRealSupabaseConnected = (): boolean => {
  return !!supabase;
};

export const updateSupabaseCredentials = (url: string, key: string) => {
  localStorage.setItem('cabfinder_supabase_url', url.trim());
  localStorage.setItem('cabfinder_supabase_anon_key', key.trim());
  window.location.reload();
};

export const clearSupabaseCredentials = () => {
  localStorage.removeItem('cabfinder_supabase_url');
  localStorage.removeItem('cabfinder_supabase_anon_key');
  window.location.reload();
};

/**
 * Lightweight Keep-Alive ping to Supabase REST endpoint.
 * Calling this resets the 7-day inactivity pause counter on Supabase Free Tier.
 */
export async function pingSupabaseKeepAlive(): Promise<boolean> {
  if (!supabase) return false;
  try {
    const { error } = await supabase.from('final_cabs').select('id').limit(1);
    if (!error) {
      return true;
    }
  } catch (err) {
    console.debug('Keep-alive ping notice:', err);
  }
  return false;
}

// ==========================================
// LIVE SUPABASE SESSION & PROFILE LOOKUP
// ==========================================

export async function fetchCurrentUser(): Promise<UserProfile | null> {
  if (!supabase) return null;
  try {
    const { data: { session }, error } = await supabase.auth.getSession();
    if (error || !session?.user) return null;

    const { data: profileData } = await supabase
      .from('profiles')
      .select('*')
      .eq('id', session.user.id)
      .maybeSingle();

    return {
      id: session.user.id,
      personal_email: profileData?.personal_email || session.user.email || '',
      employee_id: profileData?.employee_id || session.user.user_metadata?.employee_id || null,
      role: profileData?.role === 'admin' ? 'admin' : 'employee',
      full_name: profileData?.full_name || session.user.user_metadata?.full_name,
      phone_number: profileData?.phone_number
    };
  } catch {
    return null;
  }
}

// ==========================================
// AUTHENTICATION SERVICES (STRICT & SECURE)
// ==========================================

export const EMAIL_NOT_VERIFIED_MESSAGE =
  'Please verify your email first. Open the verification link we sent to your Gmail (check Spam too).';

/**
 * Sign In with Email or Employee ID and Password.
 * Queries Supabase Auth and validates role directly from public.profiles table.
 * NO client-side role hardcoding or email substring backdoors.
 */
export async function signInDirect(
  identifier: string,
  password: string
): Promise<{ profile: UserProfile | null; error: string | null }> {
  const cleanInput = identifier.trim();
  const cleanLower = cleanInput.toLowerCase();
  const isEmail = cleanInput.includes('@');

  if (!supabase) {
    return {
      profile: null,
      error: 'Database is not connected. Please configure your Supabase URL and Anon Key first.'
    };
  }

  try {
    // If user signed in with Employee ID, authenticate server-side via Edge Function (no email enumeration)
    if (!isEmail) {
      if (!/^\d{8}$/.test(cleanInput)) {
        return {
          profile: null,
          error: 'Please enter a valid 8-digit Employee ID or your registered email address.'
        };
      }

      try {
        const { data: fnData, error: fnErr } = await supabase.functions.invoke('employee-login', {
          body: { employee_id: cleanInput, password }
        });

        if (!fnErr && fnData?.session && fnData?.profile) {
          await supabase.auth.setSession({
            access_token: fnData.session.access_token,
            refresh_token: fnData.session.refresh_token
          });
          return { profile: fnData.profile, error: null };
        }

        // Email not verified yet
        if (fnErr && (fnErr as any)?.context?.status === 403) {
          return { profile: null, error: EMAIL_NOT_VERIFIED_MESSAGE };
        }

        // If Edge Function explicitly returned 400/401 invalid credentials
        if (fnErr && (fnErr as any)?.context?.status === 401) {
          return {
            profile: null,
            error: 'Invalid Employee ID or password. Please check your credentials.'
          };
        }
      } catch {
        // Edge function may not be deployed yet; fall through to synthetic login attempt
      }

      return {
        profile: null,
        error: 'Employee ID login is not available right now (the "employee-login" Edge Function is not deployed). Please sign in with your registered email instead.'
      };
    }

    // Direct Email + Password Sign In
    const { data, error } = await supabase.auth.signInWithPassword({
      email: cleanLower,
      password
    });

    if (error) {
      if (/email not confirmed/i.test(error.message)) {
        return { profile: null, error: EMAIL_NOT_VERIFIED_MESSAGE };
      }
      return { profile: null, error: error.message };
    }

    if (!data.user) {
      return { profile: null, error: 'Authentication failed. Please try again.' };
    }

    // Fetch authenticated profile from database - ROLE COMES EXCLUSIVELY FROM DATABASE
    const { data: profileData, error: profileErr } = await supabase
      .from('profiles')
      .select('*')
      .eq('id', data.user.id)
      .single();

    if (profileErr || !profileData) {
      const fallbackProfile: UserProfile = {
        id: data.user.id,
        personal_email: data.user.email || cleanLower,
        employee_id: data.user.user_metadata?.employee_id || null,
        role: 'employee'
      };
      return { profile: fallbackProfile, error: null };
    }

    const userProfile: UserProfile = {
      id: profileData.id,
      personal_email: profileData.personal_email,
      employee_id: profileData.employee_id,
      role: profileData.role === 'admin' ? 'admin' : 'employee',
      full_name: profileData.full_name,
      phone_number: profileData.phone_number
    };

    return { profile: userProfile, error: null };
  } catch (e: any) {
    return { profile: null, error: e.message || 'Database connection error during sign in.' };
  }
}


/**
 * Direct Sign Up with Email, 8-Digit Employee ID, and Password.
 * Role defaults strictly to 'employee'. No role parameter accepted.
 */
// While signing up we must NOT auto-login the new user (Supabase returns a session when "Confirm email" is OFF).
let registrationInProgress = false;
export const isRegistrationInProgress = () => registrationInProgress;

export async function signUpDirect(
  email: string,
  employeeId: string,
  password: string
): Promise<{ profile: UserProfile | null; error: string | null; emailConfirmationRequired?: boolean }> {
  const cleanEmail = email.trim().toLowerCase();
  const cleanEmpId = employeeId.trim();

  if (!cleanEmail || !cleanEmpId || !password) {
    return { profile: null, error: 'Please enter all required fields.' };
  }

  // 1. Personal Email format check: must end with @gmail.com
  const gmailRegex = /^[a-zA-Z0-9._%+-]+@gmail\.com$/i;
  if (!gmailRegex.test(cleanEmail)) {
    return {
      profile: null,
      error: 'Invalid email format: Personal email must end with @gmail.com (e.g., name@gmail.com).'
    };
  }

  // 2. Employee ID format check: exactly 8 digits
  if (!/^\d{8}$/.test(cleanEmpId)) {
    return {
      profile: null,
      error: 'Invalid Employee ID: Must be exactly 8 numeric digits (e.g., 20400678).'
    };
  }

  // 3. Password length check: at least 8 characters
  if (password.length < 8) {
    return {
      profile: null,
      error: 'Password too short: Must be at least 8 characters.'
    };
  }

  if (!supabase) {
    return {
      profile: null,
      error: 'Database is not connected. Please configure your Supabase URL and Anon Key first.'
    };
  }

  // The same email registered a moment ago and is still unverified: do not send another mail yet
  const wait = await getEmailCooldown(cleanEmail, 'verify');
  if (wait > 0) {
    return { profile: null, error: verificationCooldownMessage(cleanEmail, wait) };
  }

  registrationInProgress = true;
  try {
    const { data, error } = await supabase.auth.signUp({
      email: cleanEmail,
      password,
      options: {
        emailRedirectTo: window.location.origin,
        data: {
          employee_id: cleanEmpId,
          role: 'employee'
        }
      }
    });

    if (error) {
      const errMsg = error.message || '';
      if (/database error saving new user/i.test(errMsg)) {
        const { error: schemaCheckErr } = await supabase.from('profiles').select('id').limit(1);
        if (schemaCheckErr) {
          return {
            profile: null,
            error: `Supabase database schema error (${schemaCheckErr.message}). Please run the latest SQL schema in Supabase SQL Editor.`
          };
        }
        return {
          profile: null,
          error:
            'This Employee ID is already registered (or the Supabase signup trigger failed — check Authentication Logs & run the latest SQL schema).'
        };
      }
      if (/employee_id|duplicate key/i.test(errMsg)) {
        return {
          profile: null,
          error: 'This Employee ID is already registered. Please sign in or use a different Employee ID.'
        };
      }
      if (/already registered|already exists/i.test(errMsg)) {
        return {
          profile: null,
          error: 'An account with this email is already registered. Please sign in.'
        };
      }
      return { profile: null, error: errMsg };
    }

    // With "Confirm email" ON, Supabase does not return an error for an existing email;
    // it returns a user with no identities instead.
    if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
      return {
        profile: null,
        error: 'An account with this email is already registered. Please sign in (or use "Forgot password?").'
      };
    }

    if (data.user) {
      const newProfile: UserProfile = {
        id: data.user.id,
        personal_email: cleanEmail,
        employee_id: cleanEmpId,
        role: 'employee'
      };

      // The on_auth_user_created trigger already created the profile row (SECURITY DEFINER).
      const isEmailConfirmPending =
        !data.session && (!data.user.confirmed_at && !data.user.email_confirmed_at);

      // Do not keep the user logged in after registering: sign out so they go to the Sign In screen.
      if (data.session) {
        await supabase.auth.signOut();
      }

      return {
        profile: newProfile,
        error: null,
        emailConfirmationRequired: isEmailConfirmPending
      };
    }

    return { profile: null, error: 'Registration failed. Please try again.' };
  } catch (e: any) {
    const msg = e?.message || 'Database error during sign up.';
    if (/database error saving new user|employee_id|duplicate/i.test(msg)) {
      return {
        profile: null,
        error: 'This Employee ID is already registered. Please sign in or use a different Employee ID.'
      };
    }
    return { profile: null, error: msg };
  } finally {
    registrationInProgress = false;
  }
}

export async function updateEmployeeId(userId: string, employeeId: string): Promise<boolean> {
  if (!supabase) return false;
  const cleanEmpId = employeeId.trim();
  const { error } = await supabase
    .from('profiles')
    .update({ employee_id: cleanEmpId })
    .eq('id', userId);

  if (error) {
    const { data: authData } = await supabase.auth.getUser();
    if (authData?.user) {
      const { error: upsertErr } = await supabase.from('profiles').upsert({
        id: userId,
        personal_email: authData.user.email || '',
        employee_id: cleanEmpId,
        role: 'employee'
      });
      return !upsertErr;
    }
    return false;
  }
  return true;
}

export async function signOutUser(): Promise<void> {
  if (supabase) {
    try {
      await supabase.auth.signOut();
    } catch (e) {
      console.warn('Sign out warning:', e);
    }
  }
}

// ==========================================
// CAB SEARCH & FLEET MANAGEMENT (DIRECT TO SUPABASE)
// ==========================================

/**
 * Search active production cabs by 4-digit cab number.
 * Live Supabase query directly without caching or local storage.
 */
export async function searchFinalCabs(cabNumber: string): Promise<FinalCab[]> {
  const clean = cabNumber.replace(/\D/g, '').slice(0, 4);
  if (!clean) return [];
  if (!supabase) {
    throw new Error('Database not connected.');
  }

  const { data, error } = await supabase
    .from('final_cabs')
    .select('*')
    .eq('cab_number', clean);

  if (error) {
    throw new Error(error.message);
  }
  return ((data || []) as any[]).map(row => ({
    ...row,
    route_area: row.route_area && String(row.route_area).toUpperCase().includes('3') ? 'SAR 3' : 'SAR 2'
  })) as FinalCab[];
}

/**
 * Submit cab addition or update requests to unapproved_cabs staging table.
 * Live Supabase write with strict route_area ('SAR 2' or 'SAR 3').
 * Propagates actual database errors. Does NOT swallow failures.
 */
export async function submitCabRequests(
  requests: Array<{
    cab_number: string;
    driver_name?: string | null;
    driver_number: string;
    old_driver_number?: string | null;
    request_type?: CabRequestType;
    vehicle_model?: string;
    route_area?: RouteArea | string;
    notes?: string | null;
  }>,
  requestedByUserId: string,
  requestedByUserEmail?: string
): Promise<{ count: number; skippedCount?: number; error: string | null }> {
  if (!requests.length) return { count: 0, skippedCount: 0, error: 'No cab details provided' };

  const hasNotes = requests.some(req => Boolean(req.notes?.trim()));

  const dbRows = requests.map(req => {
    const rawRoute = (req.route_area || '').trim().toUpperCase();
    const route: RouteArea = rawRoute.includes('2') ? 'SAR 2' : 'SAR 3';
    const trimmedNotes = req.notes?.trim().slice(0, 200) || null;
    return {
      cab_number: req.cab_number.replace(/\D/g, '').slice(0, 4),
      driver_name: req.driver_name?.trim() || null,
      driver_number: req.driver_number.replace(/\D/g, '').slice(0, 10),
      old_driver_number: req.old_driver_number ? req.old_driver_number.replace(/\D/g, '').slice(0, 10) : null,
      request_type: req.request_type || 'ADD',
      requested_by: requestedByUserId,
      route_area: route,
      ...(hasNotes ? { notes: trimmedNotes } : {})
    };
  });

  // Deduplicate within the incoming batch before hitting DB
  const seenKeys = new Set<string>();
  const uniqueBatchRows: typeof dbRows = [];
  for (const row of dbRows) {
    const k = `${row.cab_number}_${row.driver_number}_${row.request_type}`;
    if (!seenKeys.has(k)) {
      seenKeys.add(k);
      uniqueBatchRows.push(row);
    }
  }

  if (!supabase) {
    return { count: 0, skippedCount: 0, error: 'Database not connected. Please configure Supabase credentials.' };
  }

  try {
    // Use upsert with ignoreDuplicates so duplicate rows in a batch are skipped instead of aborting the whole batch
    const { data: insertedRows, error } = await supabase
      .from('unapproved_cabs')
      .upsert(uniqueBatchRows, {
        onConflict: 'cab_number,driver_number,request_type',
        ignoreDuplicates: true
      })
      .select();

    if (error) {
      return { count: 0, skippedCount: 0, error: `Database submission error: ${error.message}` };
    }

    const insertedCount = insertedRows?.length || 0;
    const skippedCount = dbRows.length - insertedCount;

    if (insertedCount === 0) {
      return {
        count: 0,
        skippedCount,
        error: 'Duplicate request: Pending review(s) for these cab & contact details are already in the approval queue.'
      };
    }

    return { count: insertedCount, skippedCount, error: null };
  } catch (e: any) {
    return { count: 0, skippedCount: 0, error: e.message || 'Network failure submitting requests to database.' };
  }
}

/**
 * Query pending requests for Admin approval table with pagination and server-side counts.
 */
export async function getPendingRequests(
  page: number = 1,
  pageSize: number = 10
): Promise<{ data: UnapprovedCab[]; totalCount: number; error: string | null }> {
  if (!supabase) {
    return { data: [], totalCount: 0, error: 'Database not connected. Please configure Supabase credentials.' };
  }

  try {
    const from = (page - 1) * pageSize;
    const to = page * pageSize - 1;
    const { data, count, error } = await supabase
      .from('unapproved_cabs')
      .select('*', { count: 'exact' })
      .order('created_at', { ascending: false })
      .range(from, to);

    if (error) {
      return { data: [], totalCount: 0, error: error.message };
    }
    const mapped = ((data || []) as any[]).map(row => ({
      ...row,
      route_area: row.route_area && String(row.route_area).toUpperCase().includes('3') ? 'SAR 3' : 'SAR 2'
    })) as UnapprovedCab[];
    return { data: mapped, totalCount: count || 0, error: null };
  } catch (e: any) {
    return { data: [], totalCount: 0, error: e.message || 'Database query error.' };
  }
}

/**
 * Atomic batch approval of cab requests (runs inside one database transaction).
 * Uses the admin-only SQL function public.approve_cab_requests(ids).
 */
export async function approveBatchRequests(
  ids: Array<number | string>
): Promise<{ approvedCount: number; error: string | null }> {
  if (!ids.length) return { approvedCount: 0, error: null };
  if (!supabase) {
    return { approvedCount: 0, error: 'Database not connected. Please configure Supabase credentials.' };
  }

  try {
    const { data, error } = await supabase.rpc('approve_cab_requests', { p_ids: ids });
    if (error) {
      return { approvedCount: 0, error: `Approval failed: ${error.message}` };
    }
    return { approvedCount: (data as number) ?? 0, error: null };
  } catch (e: any) {
    return { approvedCount: 0, error: e.message || 'Unexpected error during batch approval.' };
  }
}

/**
 * Batch rejection of cab requests via the admin-only SQL function public.reject_cab_requests(ids).
 */
export async function rejectBatchRequests(
  ids: Array<number | string>
): Promise<{ rejectedCount: number; error: string | null }> {
  if (!ids.length) return { rejectedCount: 0, error: null };
  if (!supabase) {
    return { rejectedCount: 0, error: 'Database not connected. Please configure Supabase credentials.' };
  }

  try {
    const { data, error } = await supabase.rpc('reject_cab_requests', { p_ids: ids });
    if (error) {
      return { rejectedCount: 0, error: `Failed to reject requests: ${error.message}` };
    }
    return { rejectedCount: (data as number) ?? 0, error: null };
  } catch (e: any) {
    return { rejectedCount: 0, error: e.message || 'Database error during rejection.' };
  }
}

/**
 * Query active production fleet directly from Supabase final_cabs table with search and pagination.
 */
export async function getAllFinalCabs(
  page: number = 1,
  pageSize: number = 10,
  searchQuery: string = ''
): Promise<{ data: FinalCab[]; totalCount: number; error: string | null }> {
  if (!supabase) {
    return { data: [], totalCount: 0, error: 'Database not connected. Please configure Supabase credentials.' };
  }

  try {
    const from = (page - 1) * pageSize;
    const to = page * pageSize - 1;

    let q = supabase
      .from('final_cabs')
      .select('*', { count: 'exact' })
      .order('updated_at', { ascending: false });

    if (searchQuery.trim()) {
      const clean = searchQuery.trim();
      q = q.or(`cab_number.ilike.%${clean}%,driver_number.ilike.%${clean}%,route_area.ilike.%${clean}%`);
    }

    const { data, count, error } = await q.range(from, to);
    if (error) {
      return { data: [], totalCount: 0, error: error.message };
    }
    const mapped = ((data || []) as any[]).map(row => ({
      ...row,
      route_area: row.route_area && String(row.route_area).toUpperCase().includes('3') ? 'SAR 3' : 'SAR 2'
    })) as FinalCab[];
    return { data: mapped, totalCount: count || 0, error: null };
  } catch (e: any) {
    return { data: [], totalCount: 0, error: e.message || 'Database query error.' };
  }
}

/**
 * Delete a cab directly from final_cabs in Supabase.
 */
export async function deleteFinalCab(id: string): Promise<{ success: boolean; error: string | null }> {
  if (!supabase) {
    return { success: false, error: 'Database not connected. Please configure Supabase credentials.' };
  }

  try {
    const { error } = await supabase.from('final_cabs').delete().eq('id', id);
    if (error) {
      return { success: false, error: error.message };
    }
    return { success: true, error: null };
  } catch (e: any) {
    return { success: false, error: e.message || 'Delete operation failed.' };
  }
}

/**
 * Direct Add a cab to final_cabs (Admin only).
 * Payload strictly includes route_area with 'SAR 2' or 'SAR 3'.
 */
export async function addDirectFinalCab(cab: {
  cab_number: string;
  driver_name?: string | null;
  driver_number: string;
  route_area?: RouteArea | string;
}): Promise<{ data: FinalCab | null; error: string | null }> {
  if (!supabase) {
    return { data: null, error: 'Database not connected. Please configure Supabase credentials.' };
  }

  const rawRoute = (cab.route_area || '').trim().toUpperCase();
  const route: RouteArea = rawRoute.includes('3') ? 'SAR 3' : 'SAR 2';
  const now = new Date().toISOString();

  try {
    const { data, error } = await supabase
      .from('final_cabs')
      .insert([
        {
          cab_number: cab.cab_number.replace(/\D/g, '').slice(0, 4),
          driver_name: cab.driver_name?.trim() || null,
          driver_number: cab.driver_number.replace(/\D/g, '').slice(0, 10),
          route_area: route,
          updated_at: now
        }
      ])
      .select()
      .single();

    if (error) {
      return { data: null, error: error.message };
    }
    return {
      data: {
        ...data,
        route_area: data.route_area && String(data.route_area).toUpperCase().includes('3') ? 'SAR 3' : 'SAR 2'
      } as FinalCab,
      error: null
    };
  } catch (e: any) {
    return { data: null, error: e.message || 'Failed to insert cab directly.' };
  }
}

// ==========================================
// ADMIN: REGISTERED USERS (read-only)
// ==========================================

export interface RegisteredUser {
  id: string;
  personal_email: string;
  employee_id: string | null;
  role: 'employee' | 'admin';
  created_at: string;
  email_verified: boolean;
}

/**
 * Admin-only list of registered users with search + pagination and the email-verified flag.
 * Uses the admin-only SQL function public.admin_list_users (checks is_admin() inside).
 */
export async function getRegisteredUsers(
  page: number = 1,
  pageSize: number = 10,
  searchQuery: string = ''
): Promise<{ data: RegisteredUser[]; totalCount: number; error: string | null }> {
  if (!supabase) {
    return { data: [], totalCount: 0, error: 'Database not connected. Please configure Supabase credentials.' };
  }

  try {
    const { data, error } = await supabase.rpc('admin_list_users', {
      p_page: page,
      p_page_size: pageSize,
      p_search: searchQuery.trim()
    });
    if (error) {
      return { data: [], totalCount: 0, error: error.message };
    }
    const rows = (data || []) as Array<RegisteredUser & { total_count: number }>;
    return {
      data: rows.map(({ total_count: _total, ...user }) => user as RegisteredUser),
      totalCount: rows.length ? Number(rows[0].total_count) : 0,
      error: null
    };
  } catch (e: any) {
    return { data: [], totalCount: 0, error: e.message || 'Database query error.' };
  }
}

/**
 * Summary numbers for the Registered Users tab.
 */
export async function getUserStats(): Promise<{ total: number; admins: number; newThisWeek: number; unverified: number }> {
  const empty = { total: 0, admins: 0, newThisWeek: 0, unverified: 0 };
  if (!supabase) return empty;

  const { data, error } = await supabase.rpc('admin_user_stats');
  if (error || !data || !data[0]) return empty;
  const row = data[0];
  return {
    total: Number(row.total_users) || 0,
    admins: Number(row.admins) || 0,
    newThisWeek: Number(row.new_this_week) || 0,
    unverified: Number(row.unverified) || 0
  };
}

/** Admin: manually verify a user's email (for people whose verification mail never arrives). */
export async function verifyUserEmailAsAdmin(userId: string): Promise<{ error: string | null }> {
  if (!supabase) return { error: 'Database not connected. Please configure Supabase credentials.' };
  const { error } = await supabase.rpc('admin_verify_user_email', { p_user_id: userId });
  return { error: error ? error.message : null };
}

// ==========================================
// EMAIL VERIFICATION + PASSWORD RESET BY EMAIL LINK
// ==========================================

/** Seconds the user still has to wait before another email of this kind ('verify' = 1 hour, 'reset' = 10 minutes). */
async function getEmailCooldown(email: string, kind: 'verify' | 'reset'): Promise<number> {
  if (!supabase) return 0;
  try {
    const { data, error } = await supabase.rpc('email_send_cooldown', {
      p_email: email.trim().toLowerCase(),
      p_kind: kind
    });
    if (error) return 0; // if the SQL patch is not installed yet, do not block users
    return Number(data) || 0;
  } catch {
    return 0;
  }
}

const waitText = (seconds: number): string => {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return minutes >= 60 ? '1 hour' : `${minutes} min`;
};

const verificationCooldownMessage = (email: string, seconds: number): string =>
  `A verification email was already sent to ${email}. Please check your Inbox and Spam folder. ` +
  `You can request a new one in ${waitText(seconds)}. Still nothing? Ask your admin to verify your account.`;

const friendlyEmailError = (message: string): string => {
  if (/rate limit|seconds|too many/i.test(message)) {
    return 'Please wait a minute before requesting another email.';
  }
  return message;
};

/** Sends the "verify your email" link again (new registrations only). */
export async function resendVerificationEmail(email: string): Promise<{ error: string | null }> {
  if (!supabase) return { error: 'Database not connected. Please configure Supabase credentials.' };
  try {
    const wait = await getEmailCooldown(email, 'verify');
    if (wait > 0) return { error: verificationCooldownMessage(email.trim().toLowerCase(), wait) };

    const { error } = await supabase.auth.resend({
      type: 'signup',
      email: email.trim().toLowerCase(),
      options: { emailRedirectTo: window.location.origin }
    });
    if (error) return { error: friendlyEmailError(error.message) };
    return { error: null };
  } catch (e: any) {
    return { error: e.message || 'Could not send the email. Please try again.' };
  }
}

export type PasswordResetEmailStatus = 'sent' | 'not_found' | 'unverified' | 'cooldown';

/**
 * "Forgot password?" step 1.
 * The reset email is sent ONLY when Employee ID + email match a verified account in our database,
 * and only if no reset email was sent in the last 10 minutes ('cooldown').
 * 'not_found'  -> no such account (user should register first)
 * 'unverified' -> account exists but the email was never verified
 */
export async function requestPasswordResetEmail(
  employeeId: string,
  email: string
): Promise<{ status: PasswordResetEmailStatus | null; error: string | null; waitSeconds?: number }> {
  if (!supabase) {
    return { status: null, error: 'Database not connected. Please configure Supabase credentials.' };
  }
  const cleanEmail = email.trim().toLowerCase();
  try {
    const { data, error } = await supabase.rpc('check_password_reset_eligibility', {
      p_employee_id: employeeId.trim(),
      p_email: cleanEmail
    });
    if (error) return { status: null, error: error.message };

    const check = String(data);
    if (check === 'not_found') return { status: 'not_found', error: null };
    if (check === 'unverified') return { status: 'unverified', error: null };
    if (check !== 'ok') {
      return {
        status: null,
        error: 'Unexpected response. Please run the latest SQL (email_verification_patch.sql) in Supabase.'
      };
    }

    // a reset email was sent a few minutes ago: do not send another one yet
    const wait = await getEmailCooldown(cleanEmail, 'reset');
    if (wait > 0) return { status: 'cooldown', error: null, waitSeconds: wait };

    const { error: mailErr } = await supabase.auth.resetPasswordForEmail(cleanEmail, {
      redirectTo: window.location.origin
    });
    if (mailErr) return { status: null, error: friendlyEmailError(mailErr.message) };
    return { status: 'sent', error: null };
  } catch (e: any) {
    return { status: null, error: e.message || 'Could not send the email. Please try again.' };
  }
}

/** "Forgot password?" step 2: the user opened the email link and chose a new password. */
export async function updatePasswordAfterRecovery(newPassword: string): Promise<{ error: string | null }> {
  if (!supabase) return { error: 'Database not connected. Please configure Supabase credentials.' };
  try {
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    if (error) return { error: error.message };
    return { error: null };
  } catch (e: any) {
    return { error: e.message || 'Could not update the password. Please try again.' };
  }
}

// ==========================================
// PASSWORD RESET REQUESTS (temporary flow)
// Employee submits Employee ID + email -> admin verifies -> admin deletes the account
// -> employee registers again with the same details.
// ==========================================

export interface PasswordResetRequest {
  id: number;
  employee_id: string;
  personal_email: string;
  matched: boolean;
  status: 'pending' | 'completed' | 'dismissed';
  created_at: string;
  completed_at: string | null;
}

export type PasswordResetSubmitStatus = 'submitted' | 'already_pending' | 'not_found';

/**
 * Employee side (works before login).
 * 'not_found'       -> no account with this Employee ID + email (the user must register first)
 * 'already_pending' -> the same request is already waiting for the admin
 * 'submitted'       -> new request created for the admin
 */
export async function submitPasswordResetRequest(
  employeeId: string,
  email: string
): Promise<{ status: PasswordResetSubmitStatus | null; error: string | null }> {
  if (!supabase) {
    return { status: null, error: 'Database not connected. Please configure Supabase credentials.' };
  }
  try {
    const { data, error } = await supabase.rpc('request_password_reset', {
      p_employee_id: employeeId.trim(),
      p_email: email.trim().toLowerCase()
    });
    if (error) return { status: null, error: error.message };
    const status = String(data) as PasswordResetSubmitStatus;
    if (status !== 'submitted' && status !== 'already_pending' && status !== 'not_found') {
      return {
        status: null,
        error: 'Unexpected response. Please run the latest SQL (forgot_password_patch.sql) in Supabase.'
      };
    }
    return { status, error: null };
  } catch (e: any) {
    return { status: null, error: e.message || 'Could not send the request. Please try again.' };
  }
}

/** Admin side: latest requests (pending first in the UI). */
export async function getResetRequests(): Promise<{ data: PasswordResetRequest[]; error: string | null }> {
  if (!supabase) return { data: [], error: 'Database not connected. Please configure Supabase credentials.' };
  try {
    const { data, error } = await supabase
      .from('password_reset_requests')
      .select('id, employee_id, personal_email, matched, status, created_at, completed_at')
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) return { data: [], error: error.message };
    return { data: (data || []) as PasswordResetRequest[], error: null };
  } catch (e: any) {
    return { data: [], error: e.message || 'Database query error.' };
  }
}

export async function getResetPendingCount(): Promise<number> {
  if (!supabase) return 0;
  const { count } = await supabase
    .from('password_reset_requests')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'pending');
  return count || 0;
}

/** Admin side: deletes the matching account (via Edge Function) and completes the request. */
export async function completeResetRequest(id: number): Promise<{ error: string | null }> {
  if (!supabase) return { error: 'Database not connected. Please configure Supabase credentials.' };
  try {
    const { data, error } = await supabase.functions.invoke('admin-delete-user', { body: { request_id: id } });
    if (error) {
      let msg = error.message || 'Could not complete the request.';
      try {
        const body = await (error as any).context.json();
        if (body?.error) msg = body.error;
      } catch {
        // keep generic message
      }
      return { error: msg };
    }
    if (data?.error) return { error: data.error };
    return { error: null };
  } catch (e: any) {
    return { error: e.message || 'Could not complete the request.' };
  }
}

/** Admin side: close a request without deleting anything. */
export async function dismissResetRequest(id: number): Promise<{ error: string | null }> {
  if (!supabase) return { error: 'Database not connected. Please configure Supabase credentials.' };
  const { error } = await supabase
    .from('password_reset_requests')
    .update({ status: 'dismissed', completed_at: new Date().toISOString() })
    .eq('id', id)
    .eq('status', 'pending');
  return { error: error ? error.message : null };
}

// ==========================================
// SUPABASE SECURE SQL SCHEMA & RLS DEFINITIONS
// ==========================================

export const SUPABASE_SQL_SCHEMA = `-- ==============================================================
-- CabFinder Production Database Schema, Hardened RLS & Triggers (FIXED)
-- Solves policy infinite recursion via SECURITY DEFINER is_admin()
-- Execute this script in your Supabase Project -> SQL Editor
-- ==============================================================

-- 1. Profiles Table (User role & corporate identity)
CREATE TABLE IF NOT EXISTS public.profiles (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  personal_email TEXT NOT NULL,
  employee_id TEXT UNIQUE,
  role TEXT DEFAULT 'employee' CHECK (role IN ('employee', 'admin')),
  full_name TEXT,
  phone_number TEXT,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- Enable RLS for profiles
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

-- CRITICAL FIX: is_admin() SECURITY DEFINER function
-- Bypasses RLS on public.profiles to prevent infinite recursion
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN AS $$
BEGIN
  RETURN EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = auth.uid() AND role = 'admin'
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public;

GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, anon, service_role;

-- Policy 1: Users can view ONLY their own profile row; verified Admins can view all profiles
DROP POLICY IF EXISTS "Public profiles are viewable by authenticated users" ON public.profiles;
DROP POLICY IF EXISTS "profiles_select_policy" ON public.profiles;
DROP POLICY IF EXISTS "Profiles viewable by owner or admin" ON public.profiles;
CREATE POLICY "Profiles viewable by owner or admin"
  ON public.profiles FOR SELECT
  TO authenticated
  USING (auth.uid() = id OR public.is_admin());

-- Policy 2: Users can insert their own initial profile record
DROP POLICY IF EXISTS "Users can insert their own profile" ON public.profiles;
CREATE POLICY "Users can insert their own profile"
  ON public.profiles FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = id);

-- Policy 3: Users can update their own personal details
DROP POLICY IF EXISTS "Users can update their own profile" ON public.profiles;
CREATE POLICY "Users can update their own profile"
  ON public.profiles FOR UPDATE
  TO authenticated
  USING (auth.uid() = id);

-- ==============================================================
-- SECURITY HARDENING: TRIGGER TO PREVENT PROFILE FIELD TAMPERING
-- ==============================================================

-- Block non-admins from changing role, employee_id, or personal_email
CREATE OR REPLACE FUNCTION public.protect_user_profile_fields()
RETURNS TRIGGER AS $$
BEGIN
  IF NOT public.is_admin() AND auth.uid() IS NOT NULL THEN
    IF NEW.role IS DISTINCT FROM OLD.role THEN
      RAISE EXCEPTION 'Security Violation: You do not have permission to modify user roles.';
    END IF;
    IF NEW.employee_id IS DISTINCT FROM OLD.employee_id THEN
      RAISE EXCEPTION 'Security Violation: You cannot alter your registered Employee ID.';
    END IF;
    IF NEW.personal_email IS DISTINCT FROM OLD.personal_email THEN
      RAISE EXCEPTION 'Security Violation: You cannot alter your registered corporate email.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS trg_protect_user_role ON public.profiles;
DROP TRIGGER IF EXISTS trg_protect_user_profile ON public.profiles;
CREATE TRIGGER trg_protect_user_profile
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.protect_user_profile_fields();

-- Force default role to 'employee' on new profile inserts
CREATE OR REPLACE FUNCTION public.set_default_employee_role()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.role IS DISTINCT FROM 'employee' THEN
    IF NOT public.is_admin() AND auth.uid() IS NOT NULL THEN
      NEW.role := 'employee';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS trg_set_default_employee_role ON public.profiles;
CREATE TRIGGER trg_set_default_employee_role
  BEFORE INSERT ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.set_default_employee_role();

-- ==============================================================
-- 2. Final Cabs Table (Active Approved Fleet)
-- ==============================================================
CREATE TABLE IF NOT EXISTS public.final_cabs (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  cab_number TEXT NOT NULL,
  driver_name TEXT DEFAULT NULL,
  driver_number TEXT NOT NULL,
  route_area TEXT NOT NULL DEFAULT 'SAR 3' CHECK (route_area IN ('SAR 2', 'SAR 3')),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
  CONSTRAINT unique_cab_driver UNIQUE (cab_number, driver_number)
);

DO $$
BEGIN
  ALTER TABLE public.final_cabs ALTER COLUMN driver_name DROP NOT NULL;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns 
    WHERE table_schema = 'public' AND table_name = 'final_cabs' AND column_name = 'route_area'
  ) THEN
    ALTER TABLE public.final_cabs 
      ADD COLUMN route_area TEXT NOT NULL DEFAULT 'SAR 3';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'check_final_cabs_route_area'
  ) THEN
    ALTER TABLE public.final_cabs 
      ADD CONSTRAINT check_final_cabs_route_area CHECK (route_area IN ('SAR 2', 'SAR 3'));
  END IF;
END $$;

-- Enable RLS for final_cabs
ALTER TABLE public.final_cabs ENABLE ROW LEVEL SECURITY;

-- Anyone authenticated can view active cabs
DROP POLICY IF EXISTS "Anyone authenticated can view final cabs" ON public.final_cabs;
CREATE POLICY "Anyone authenticated can view final cabs"
  ON public.final_cabs FOR SELECT
  TO authenticated
  USING (true);

-- Only verified admins can insert into active fleet
DROP POLICY IF EXISTS "Only admins can insert final cabs" ON public.final_cabs;
CREATE POLICY "Only admins can insert final cabs"
  ON public.final_cabs FOR INSERT
  TO authenticated
  WITH CHECK (public.is_admin());

-- Only verified admins can update active fleet
DROP POLICY IF EXISTS "Only admins can update final cabs" ON public.final_cabs;
CREATE POLICY "Only admins can update final cabs"
  ON public.final_cabs FOR UPDATE
  TO authenticated
  USING (public.is_admin());

-- Only verified admins can delete from active fleet
DROP POLICY IF EXISTS "Only admins can delete final cabs" ON public.final_cabs;
CREATE POLICY "Only admins can delete final cabs"
  ON public.final_cabs FOR DELETE
  TO authenticated
  USING (public.is_admin());

-- Fast Index for 4-digit search & driver numbers
CREATE INDEX IF NOT EXISTS idx_final_cabs_number ON public.final_cabs(cab_number);
CREATE INDEX IF NOT EXISTS idx_final_cabs_route ON public.final_cabs(route_area);

-- ==============================================================
-- 3. Unapproved Cabs Table (Staging for employee requests)
-- ==============================================================
CREATE TABLE IF NOT EXISTS public.unapproved_cabs (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  cab_number TEXT NOT NULL,
  driver_name TEXT DEFAULT NULL,
  driver_number TEXT NOT NULL,
  old_driver_number TEXT DEFAULT NULL,
  request_type TEXT DEFAULT 'ADD' CHECK (request_type IN ('ADD', 'UPDATE', 'REMOVE')),
  route_area TEXT NOT NULL DEFAULT 'SAR 3' CHECK (route_area IN ('SAR 2', 'SAR 3')),
  notes TEXT DEFAULT NULL,
  requested_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

DO $$
BEGIN
  ALTER TABLE public.unapproved_cabs ALTER COLUMN driver_name DROP NOT NULL;
  ALTER TABLE public.unapproved_cabs ADD COLUMN IF NOT EXISTS old_driver_number TEXT DEFAULT NULL;
  ALTER TABLE public.unapproved_cabs ADD COLUMN IF NOT EXISTS notes TEXT DEFAULT NULL;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns 
    WHERE table_schema = 'public' AND table_name = 'unapproved_cabs' AND column_name = 'route_area'
  ) THEN
    ALTER TABLE public.unapproved_cabs 
      ADD COLUMN route_area TEXT NOT NULL DEFAULT 'SAR 3';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'check_unapproved_cabs_route_area'
  ) THEN
    ALTER TABLE public.unapproved_cabs 
      ADD CONSTRAINT check_unapproved_cabs_route_area CHECK (route_area IN ('SAR 2', 'SAR 3'));
  END IF;
END $$;

-- Prevent duplicate pending requests for the same cab, phone, and request type
CREATE UNIQUE INDEX IF NOT EXISTS idx_unapproved_unique_req 
  ON public.unapproved_cabs(cab_number, driver_number, request_type);

-- Enable RLS for unapproved_cabs
ALTER TABLE public.unapproved_cabs ENABLE ROW LEVEL SECURITY;

-- Authenticated employees can submit cab requests strictly matching auth.uid()
DROP POLICY IF EXISTS "Authenticated users can insert cab requests" ON public.unapproved_cabs;
DROP POLICY IF EXISTS "Users can insert cab requests" ON public.unapproved_cabs;
DROP POLICY IF EXISTS "Employees insert requests" ON public.unapproved_cabs;
CREATE POLICY "Users can insert cab requests"
  ON public.unapproved_cabs FOR INSERT
  TO authenticated
  WITH CHECK (requested_by = auth.uid());

-- Submitters and Admins can view pending requests
DROP POLICY IF EXISTS "Admins and submitters can view pending requests" ON public.unapproved_cabs;
CREATE POLICY "Admins and submitters can view pending requests"
  ON public.unapproved_cabs FOR SELECT
  TO authenticated
  USING (requested_by = auth.uid() OR public.is_admin());

-- Only verified admins can delete/approve/reject pending requests
DROP POLICY IF EXISTS "Only admins can delete from unapproved cabs" ON public.unapproved_cabs;
CREATE POLICY "Only admins can delete from unapproved cabs"
  ON public.unapproved_cabs FOR DELETE
  TO authenticated
  USING (public.is_admin());

-- ==============================================================
-- 4. HARDENING: removed email lookup, format checks, atomic approve/reject
-- ==============================================================
-- 1) Remove email-lookup function (leaked personal emails; Edge Function handles Employee ID login)
DROP FUNCTION IF EXISTS public.get_email_by_employee_id(TEXT);

-- 2) Database-level format checks (NOT VALID = existing rows are not re-checked)
ALTER TABLE public.final_cabs
  DROP CONSTRAINT IF EXISTS final_cabs_cab_fmt,
  DROP CONSTRAINT IF EXISTS final_cabs_phone_fmt;
ALTER TABLE public.final_cabs
  ADD CONSTRAINT final_cabs_cab_fmt   CHECK (cab_number ~ '^[0-9]{4}$')     NOT VALID,
  ADD CONSTRAINT final_cabs_phone_fmt CHECK (driver_number ~ '^[0-9]{10}$') NOT VALID;

ALTER TABLE public.unapproved_cabs
  DROP CONSTRAINT IF EXISTS unapproved_cab_fmt,
  DROP CONSTRAINT IF EXISTS unapproved_phone_fmt;
ALTER TABLE public.unapproved_cabs
  ADD CONSTRAINT unapproved_cab_fmt   CHECK (cab_number ~ '^[0-9]{4}$')     NOT VALID,
  ADD CONSTRAINT unapproved_phone_fmt CHECK (driver_number ~ '^[0-9]{10}$') NOT VALID;

ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_emp_fmt;
ALTER TABLE public.profiles
  ADD CONSTRAINT profiles_emp_fmt CHECK (employee_id IS NULL OR employee_id ~ '^[0-9]{8}$') NOT VALID;

-- 3) Atomic approve: everything succeeds or nothing changes
CREATE OR REPLACE FUNCTION public.approve_cab_requests(p_ids BIGINT[])
RETURNS INT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_count INT;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Only admins can approve requests';
  END IF;

  -- REMOVE requests
  DELETE FROM public.final_cabs f
  USING public.unapproved_cabs u
  WHERE u.id = ANY(p_ids) AND u.request_type = 'REMOVE'
    AND f.cab_number = u.cab_number AND f.driver_number = u.driver_number;

  -- UPDATE requests: drop the old (wrong) driver number first
  DELETE FROM public.final_cabs f
  USING public.unapproved_cabs u
  WHERE u.id = ANY(p_ids) AND u.request_type = 'UPDATE'
    AND u.old_driver_number IS NOT NULL AND u.old_driver_number <> u.driver_number
    AND f.cab_number = u.cab_number AND f.driver_number = u.old_driver_number;

  -- ADD / UPDATE requests
  INSERT INTO public.final_cabs (cab_number, driver_name, driver_number, route_area, updated_at)
  SELECT DISTINCT ON (u.cab_number, u.driver_number)
         u.cab_number,
         NULLIF(TRIM(u.driver_name), ''),
         u.driver_number,
         CASE WHEN UPPER(COALESCE(u.route_area, '')) LIKE '%3%' THEN 'SAR 3' ELSE 'SAR 2' END,
         now()
  FROM public.unapproved_cabs u
  WHERE u.id = ANY(p_ids) AND u.request_type <> 'REMOVE'
  ORDER BY u.cab_number, u.driver_number, u.created_at DESC
  ON CONFLICT (cab_number, driver_number) DO UPDATE
    SET driver_name = EXCLUDED.driver_name,
        route_area  = EXCLUDED.route_area,
        updated_at  = EXCLUDED.updated_at;

  WITH d AS (DELETE FROM public.unapproved_cabs WHERE id = ANY(p_ids) RETURNING 1)
  SELECT count(*) INTO v_count FROM d;
  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.reject_cab_requests(p_ids BIGINT[])
RETURNS INT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_count INT;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Only admins can reject requests';
  END IF;
  WITH d AS (DELETE FROM public.unapproved_cabs WHERE id = ANY(p_ids) RETURNING 1)
  SELECT count(*) INTO v_count FROM d;
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.approve_cab_requests(BIGINT[]), public.reject_cab_requests(BIGINT[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.approve_cab_requests(BIGINT[]), public.reject_cab_requests(BIGINT[])
  TO authenticated;

-- ==============================================================
-- 5. TRIGGER FOR AUTOMATIC PROFILE ROW CREATION (EMAIL CONFIRMATION SAFE)
-- ==============================================================
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
DECLARE
  v_emp TEXT := NULLIF(TRIM(NEW.raw_user_meta_data->>'employee_id'), '');
BEGIN
  IF v_emp IS NOT NULL THEN
    BEGIN
      DELETE FROM auth.users u
       USING public.profiles p
       WHERE p.id = u.id
         AND p.employee_id = v_emp
         AND u.email_confirmed_at IS NULL
         AND u.id <> NEW.id;
    EXCEPTION WHEN OTHERS THEN
      NULL; -- never block a sign-up because of the cleanup
    END;
  END IF;

  INSERT INTO public.profiles (id, personal_email, employee_id, role, full_name)
  VALUES (
    NEW.id,
    NEW.email,
    v_emp,
    'employee',
    COALESCE(NEW.raw_user_meta_data->>'full_name', '')
  )
  ON CONFLICT (id) DO UPDATE SET
    personal_email = EXCLUDED.personal_email,
    employee_id = COALESCE(public.profiles.employee_id, EXCLUDED.employee_id);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- ==============================================================
-- 6. PASSWORD RESET REQUESTS (temporary flow, separate table)
-- Employee submits Employee ID + email; if an account matches, the admin verifies,
-- deletes it (Edge Function admin-delete-user) and the employee registers again.
-- If no account matches, the form tells the employee to register first.
-- ==============================================================
CREATE TABLE IF NOT EXISTS public.password_reset_requests (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id TEXT NOT NULL CHECK (employee_id ~ '^[0-9]{8}$'),
  personal_email TEXT NOT NULL,
  matched BOOLEAN NOT NULL DEFAULT false,   -- true when an account with this Employee ID + email exists
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'dismissed')),
  requester_ip TEXT,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
  completed_at TIMESTAMP WITH TIME ZONE
);

-- anti-spam log for the "Forgot password?" form (one row per attempt; no policies = not reachable from the API)
CREATE TABLE IF NOT EXISTS public.password_reset_attempts (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ip TEXT NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pwreset_attempts_ip_time
  ON public.password_reset_attempts (ip, created_at DESC);
ALTER TABLE public.password_reset_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.password_reset_attempts FROM anon, authenticated;

-- only one pending request per Employee ID + email
CREATE UNIQUE INDEX IF NOT EXISTS idx_pwreset_one_pending
  ON public.password_reset_requests (employee_id, lower(personal_email))
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_pwreset_status_created
  ON public.password_reset_requests (status, created_at DESC);

ALTER TABLE public.password_reset_requests ENABLE ROW LEVEL SECURITY;

-- Only admins can read / update. Nobody inserts directly: employees use request_password_reset().
DROP POLICY IF EXISTS "Admins view password reset requests" ON public.password_reset_requests;
CREATE POLICY "Admins view password reset requests"
  ON public.password_reset_requests FOR SELECT
  TO authenticated
  USING (public.is_admin());

DROP POLICY IF EXISTS "Admins update password reset requests" ON public.password_reset_requests;
CREATE POLICY "Admins update password reset requests"
  ON public.password_reset_requests FOR UPDATE
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

REVOKE ALL ON public.password_reset_requests FROM anon, authenticated;
GRANT SELECT, UPDATE ON public.password_reset_requests TO authenticated;

-- Public function used by the "Forgot password?" form (works before login).
-- Returns: 'not_found' (no account with this Employee ID + email -> user must register first),
--          'already_pending' (same request is already waiting for the admin),
--          'submitted' (new request created for the admin).
DROP FUNCTION IF EXISTS public.request_password_reset(TEXT, TEXT);
CREATE FUNCTION public.request_password_reset(p_employee_id TEXT, p_email TEXT)
RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_emp   TEXT := trim(coalesce(p_employee_id, ''));
  v_email TEXT := lower(trim(coalesce(p_email, '')));
  v_ip    TEXT := coalesce(current_setting('request.headers', true)::json->>'x-forwarded-for', 'unknown');
  v_count INT;
  v_rows  INT;
BEGIN
  IF v_emp !~ '^[0-9]{8}$' OR v_email !~ '^[^@[:space:]]+@[^@[:space:]]+$' THEN
    RAISE EXCEPTION 'Please enter a valid 8-digit Employee ID and email.';
  END IF;

  -- anti-spam: max 30 attempts per hour per IP (counts every attempt, found or not; many employees can share one office IP)
  SELECT count(*) INTO v_count FROM public.password_reset_attempts
   WHERE ip = v_ip AND created_at > now() - interval '1 hour';
  IF v_count >= 30 THEN
    RAISE EXCEPTION 'Too many attempts. Please try again later.';
  END IF;
  INSERT INTO public.password_reset_attempts (ip) VALUES (v_ip);
  IF random() < 0.02 THEN
    DELETE FROM public.password_reset_attempts WHERE created_at < now() - interval '1 day';
  END IF;

  -- no matching account -> nothing is sent to the admin
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
     WHERE employee_id = v_emp AND lower(personal_email) = v_email
  ) THEN
    RETURN 'not_found';
  END IF;

  INSERT INTO public.password_reset_requests (employee_id, personal_email, matched, requester_ip)
  VALUES (v_emp, v_email, true, v_ip)
  ON CONFLICT (employee_id, lower(personal_email)) WHERE status = 'pending' DO NOTHING;
  GET DIAGNOSTICS v_rows = ROW_COUNT;

  IF v_rows = 0 THEN
    RETURN 'already_pending';
  END IF;
  RETURN 'submitted';
END;
$$;

REVOKE ALL ON FUNCTION public.request_password_reset(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_password_reset(TEXT, TEXT) TO anon, authenticated;

-- ==============================================================
-- 7. EMAIL VERIFICATION + PASSWORD RESET BY EMAIL LINK
-- New sign-ups verify their email (Supabase "Confirm email" = ON). Before a reset email
-- is sent, Employee ID + email must match a VERIFIED account.
-- ==============================================================
-- "Forgot password?" pre-check (works before login).
--    Returns 'ok'         -> Employee ID + email match a verified account (the app then sends the reset email)
--            'unverified' -> account exists but its email was never verified
--            'not_found'  -> no account with this Employee ID + email
DROP FUNCTION IF EXISTS public.check_password_reset_eligibility(TEXT, TEXT);
CREATE FUNCTION public.check_password_reset_eligibility(p_employee_id TEXT, p_email TEXT)
RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_emp      TEXT := trim(coalesce(p_employee_id, ''));
  v_email    TEXT := lower(trim(coalesce(p_email, '')));
  v_ip       TEXT := coalesce(current_setting('request.headers', true)::json->>'x-forwarded-for', 'unknown');
  v_count    INT;
  v_verified BOOLEAN;
BEGIN
  IF v_emp !~ '^[0-9]{8}$' OR v_email !~ '^[^@[:space:]]+@[^@[:space:]]+$' THEN
    RAISE EXCEPTION 'Please enter a valid 8-digit Employee ID and email.';
  END IF;

  -- anti-spam: max 30 attempts per hour per IP (many employees can share one office IP)
  SELECT count(*) INTO v_count FROM public.password_reset_attempts
   WHERE ip = v_ip AND created_at > now() - interval '1 hour';
  IF v_count >= 30 THEN
    RAISE EXCEPTION 'Too many attempts. Please try again later.';
  END IF;
  INSERT INTO public.password_reset_attempts (ip) VALUES (v_ip);
  IF random() < 0.02 THEN
    DELETE FROM public.password_reset_attempts WHERE created_at < now() - interval '1 day';
  END IF;

  SELECT (u.email_confirmed_at IS NOT NULL) INTO v_verified
    FROM public.profiles p
    JOIN auth.users u ON u.id = p.id
   WHERE p.employee_id = v_emp AND lower(p.personal_email) = v_email;

  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF NOT v_verified THEN RETURN 'unverified'; END IF;
  RETURN 'ok';
END;
$$;

REVOKE ALL ON FUNCTION public.check_password_reset_eligibility(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_password_reset_eligibility(TEXT, TEXT) TO anon, authenticated;

-- ==============================================================
-- 8. EMAIL COOLDOWN + ADMIN USER TOOLS
-- ==============================================================
-- Seconds the user still has to wait before another email of this kind may be sent.
--   'verify' -> verification mail: 1 hour since the last one (only while the email is unverified)
--   'reset'  -> password reset mail: 10 minutes since the last one
-- Supabase stores the send times itself (auth.users.confirmation_sent_at / recovery_sent_at).
CREATE OR REPLACE FUNCTION public.email_send_cooldown(p_email TEXT, p_kind TEXT)
RETURNS INT
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public AS $$
DECLARE
  v_sent      TIMESTAMP WITH TIME ZONE;
  v_confirmed TIMESTAMP WITH TIME ZONE;
  v_window    INTERVAL;
  v_left      INT;
BEGIN
  IF p_kind = 'verify' THEN
    v_window := interval '1 hour';
    SELECT u.confirmation_sent_at, u.email_confirmed_at INTO v_sent, v_confirmed
      FROM auth.users u WHERE lower(u.email) = lower(trim(coalesce(p_email, ''))) LIMIT 1;
    IF NOT FOUND OR v_confirmed IS NOT NULL THEN RETURN 0; END IF;
  ELSIF p_kind = 'reset' THEN
    v_window := interval '10 minutes';
    SELECT u.recovery_sent_at INTO v_sent
      FROM auth.users u WHERE lower(u.email) = lower(trim(coalesce(p_email, ''))) LIMIT 1;
    IF NOT FOUND THEN RETURN 0; END IF;
  ELSE
    RETURN 0;
  END IF;

  IF v_sent IS NULL THEN RETURN 0; END IF;
  v_left := ceil(extract(epoch FROM (v_sent + v_window - now())))::INT;
  RETURN greatest(v_left, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.email_send_cooldown(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.email_send_cooldown(TEXT, TEXT) TO anon, authenticated;

-- Admin: user list with email-verified flag (search by Employee ID or email, paginated)
DROP FUNCTION IF EXISTS public.admin_list_users(INT, INT, TEXT);
CREATE FUNCTION public.admin_list_users(p_page INT, p_page_size INT, p_search TEXT)
RETURNS TABLE (
  id UUID, personal_email TEXT, employee_id TEXT, role TEXT,
  created_at TIMESTAMP WITH TIME ZONE, email_verified BOOLEAN, total_count BIGINT
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_search TEXT := lower(trim(coalesce(p_search, '')));
  v_size   INT  := greatest(coalesce(p_page_size, 10), 1);
  v_page   INT  := greatest(coalesce(p_page, 1), 1);
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Only admins can view users';
  END IF;
  RETURN QUERY
    SELECT p.id, p.personal_email, p.employee_id, p.role, p.created_at,
           (u.email_confirmed_at IS NOT NULL), count(*) OVER ()
      FROM public.profiles p
      LEFT JOIN auth.users u ON u.id = p.id
     WHERE v_search = ''
        OR position(v_search IN lower(coalesce(p.employee_id, ''))) > 0
        OR position(v_search IN lower(coalesce(p.personal_email, ''))) > 0
     ORDER BY p.created_at DESC
     LIMIT v_size OFFSET (v_page - 1) * v_size;
END;
$$;

DROP FUNCTION IF EXISTS public.admin_user_stats();
CREATE FUNCTION public.admin_user_stats()
RETURNS TABLE (total_users BIGINT, admins BIGINT, new_this_week BIGINT, unverified BIGINT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Only admins can view users';
  END IF;
  RETURN QUERY
    SELECT count(*),
           count(*) FILTER (WHERE p.role = 'admin'),
           count(*) FILTER (WHERE p.created_at > now() - interval '7 days'),
           count(*) FILTER (WHERE u.email_confirmed_at IS NULL)
      FROM public.profiles p
      LEFT JOIN auth.users u ON u.id = p.id;
END;
$$;

-- Admin: manually verify a user's email (for people whose verification mail never arrives)
CREATE OR REPLACE FUNCTION public.admin_verify_user_email(p_user_id UUID)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Only admins can verify users';
  END IF;
  UPDATE auth.users SET email_confirmed_at = now()
   WHERE id = p_user_id AND email_confirmed_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'User not found or already verified';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_list_users(INT, INT, TEXT), public.admin_user_stats(),
  public.admin_verify_user_email(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_list_users(INT, INT, TEXT), public.admin_user_stats(),
  public.admin_verify_user_email(UUID) TO authenticated;

-- ==============================================================
-- SUPABASE DASHBOARD CONFIGURATION RECOMMENDATIONS:
-- 1. Email verification for NEW sign-ups:
--    Authentication -> Sign In / Providers -> Email -> turn ON "Confirm email".
--    Existing users must be marked verified first: run email_verification_patch.sql (step 0).
--    Emails are sent through Resend SMTP (Authentication -> Emails -> SMTP Settings).
-- 2. To promote a user to Fleet Admin (use the UUID from Authentication -> Users, never employee_id):
--    UPDATE public.profiles SET role = 'admin' WHERE id = '<your-user-uuid>';
-- ==============================================================
`;
