import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

type PiAuthBody = {
  piUid?: string;
  username?: string;
  accessToken?: string;
};

function randomPassword() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function verifyPiAccessToken(accessToken: string) {
  const res = await fetch("https://api.minepi.com/v2/me", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Pi /v2/me failed (${res.status}): ${text}`);
  }
  const data = await res.json();
  const uid = data?.uid ?? data?.user?.uid;
  const username = data?.username ?? data?.user?.username;
  if (!uid || !username) throw new Error("Pi /v2/me returned incomplete user");
  return { uid: String(uid), username: String(username) };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: "Supabase env is not configured" }, 500);
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  try {
    const body = (await req.json()) as PiAuthBody;
    const token = body.accessToken?.trim();
    if (!token || token.length > 4096) {
      return jsonResponse({ error: "Missing Pi access token" }, 401);
    }

    // Identity always comes from Pi's server, never from the request body.
    let piUid: string;
    let username: string;
    try {
      const verified = await verifyPiAccessToken(token);
      piUid = verified.uid;
      username = verified.username;
    } catch (_e) {
      return jsonResponse({ error: "Invalid Pi access token" }, 401);
    }

    const email = `${piUid}@pi.user`;
    const password = randomPassword(); // rotated on every verified sign-in

    let page = 1;
    let existingUser: any = null;

    while (!existingUser) {
      const { data, error } = await supabase.auth.admin.listUsers({
        page,
        perPage: 200,
      });

      if (error) {
        throw error;
      }

      const users = data.users ?? [];
      existingUser = users.find((user) => (user.email ?? "").toLowerCase() === email.toLowerCase()) ?? null;

      if (users.length < 200) break;
      page += 1;
      if (page > 50) break;
    }

    let targetUserId: string;

    if (existingUser) {
      targetUserId = existingUser.id;
      const userMetadata = {
        ...(existingUser.user_metadata ?? {}),
        pi_uid: piUid,
        pi_username: username,
      };

      const { error: updateError } = await supabase.auth.admin.updateUserById(existingUser.id, {
        password,
        email_confirm: true,
        user_metadata: userMetadata,
      });

      if (updateError) {
        throw updateError;
      }
    } else {
      const { data: createdUser, error: createError } = await supabase.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: {
          pi_uid: piUid,
          pi_username: username,
        },
      });

      if (createError) {
        throw createError;
      }

      if (!createdUser?.user?.id) {
        throw new Error("User creation succeeded but user id is missing");
      }
      targetUserId = createdUser.user.id;
    }

    return jsonResponse({
      success: true,
      email,
      password,
      piUid,
      username,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    console.error("pi-auth error:", message);
    return jsonResponse({ error: "Pi sign-in failed" }, 500);
  }
});
