// Supabase Edge Function: admin-delete-user
// Used by the Admin panel (Password Reset Requests tab).
// Verifies the caller is an admin, checks the pending request matches a real account
// (Employee ID + email), deletes that account (profile is removed by ON DELETE CASCADE),
// and marks the request as completed. The employee can then register again.
//
// Deploy (Dashboard: Edge Functions -> Deploy a new function -> name: admin-delete-user)
// IMPORTANT: turn "Verify JWT" OFF for this function. The caller is verified inside the code.
//   or CLI: supabase functions deploy admin-delete-user --no-verify-jwt

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    const adminClient = createClient(supabaseUrl, serviceRoleKey);

    // 1. Who is calling? Must be a signed-in admin.
    const jwt = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!jwt) return json({ error: 'Please sign in again.' }, 401);

    const { data: userData, error: userErr } = await adminClient.auth.getUser(jwt);
    if (userErr || !userData?.user) return json({ error: 'Please sign in again.' }, 401);

    const { data: caller } = await adminClient
      .from('profiles')
      .select('role')
      .eq('id', userData.user.id)
      .maybeSingle();
    if (caller?.role !== 'admin') return json({ error: 'Admins only.' }, 403);

    // 2. Load the pending request
    const body = await req.json().catch(() => ({}));
    const requestId = Number(body?.request_id);
    if (!Number.isInteger(requestId) || requestId <= 0) {
      return json({ error: 'Invalid request.' }, 400);
    }

    const { data: request } = await adminClient
      .from('password_reset_requests')
      .select('id, employee_id, personal_email, status')
      .eq('id', requestId)
      .maybeSingle();
    if (!request) return json({ error: 'Request not found.' }, 404);
    if (request.status !== 'pending') return json({ error: 'This request is already processed.' }, 409);

    // 3. Employee ID and email must belong to the same real account
    const { data: profile } = await adminClient
      .from('profiles')
      .select('id, role, personal_email')
      .eq('employee_id', request.employee_id)
      .maybeSingle();

    if (!profile || (profile.personal_email ?? '').toLowerCase() !== String(request.personal_email).toLowerCase()) {
      return json({ error: 'Employee ID and email do not match any account.' }, 404);
    }
    if (profile.role === 'admin') {
      return json({ error: 'Admin accounts cannot be removed this way.' }, 403);
    }

    // 4. Delete the auth user (profiles row is removed by ON DELETE CASCADE)
    const { error: delErr } = await adminClient.auth.admin.deleteUser(profile.id);
    if (delErr) return json({ error: `Could not delete account: ${delErr.message}` }, 500);

    // 5. Mark request completed
    await adminClient
      .from('password_reset_requests')
      .update({ status: 'completed', completed_at: new Date().toISOString() })
      .eq('id', requestId);

    return json({ ok: true });
  } catch {
    return json({ error: 'Unable to process request.' }, 500);
  }
});
