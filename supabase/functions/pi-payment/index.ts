import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { grantForPayment, resolvePrice, getUserId } from "../_shared/paymentGrants.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const PI_API_BASE = "https://api.minepi.com";
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const piApiKey = Deno.env.get("PI_API_KEY");
  if (!piApiKey) return json({ error: "Payments are not configured" }, 500);
  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
  const supabase = createClient(supabaseUrl, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  const user = await getUserId(req, supabaseUrl, anonKey, createClient);
  if (!user) return json({ error: "Unauthorized" }, 401);
  const userId = user.id;
  const piUid = (user.email ?? "").toLowerCase().endsWith("@pi.user") ? user.email!.split("@")[0] : null;

  const piHeaders = { Authorization: `Key ${piApiKey}`, "Content-Type": "application/json" };

  try {
    const body = await req.json().catch(() => ({}));
    const { action, paymentId, txid } = body ?? {};
    if (typeof paymentId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(paymentId)) {
      return json({ error: "Invalid paymentId" }, 400);
    }

    // Authoritative payment details from Pi (amount, metadata, payer)
    const pRes = await fetch(`${PI_API_BASE}/v2/payments/${paymentId}`, { headers: piHeaders });
    if (!pRes.ok) return json({ error: "Payment not found" }, 404);
    const payment = await pRes.json();
    if (!piUid || String(payment.user_uid) !== piUid) return json({ error: "Forbidden" }, 403);
    const meta = (payment.metadata ?? {}) as Record<string, any>;
    const paidAmount = Number(payment.amount);

    if (action === "approve") {
      const price = await resolvePrice(supabase, userId, meta).catch(() => null);
      if (price === null || !(paidAmount + 1e-9 >= price)) return json({ error: "Invalid payment" }, 400);

      const res = await fetch(`${PI_API_BASE}/v2/payments/${paymentId}/approve`, { method: "POST", headers: piHeaders });
      if (!res.ok) return json({ error: "Approval failed" }, 502);

      const { data: existing } = await supabase.from("pi_payments").select("id").eq("payment_id", paymentId).maybeSingle();
      if (!existing) {
        await supabase.from("pi_payments").insert({
          user_id: userId, payment_id: paymentId, amount: paidAmount,
          memo: String(payment.memo ?? ""), status: "approved", metadata: meta,
        });
      }
      return json({ success: true });
    }

    if (action === "complete") {
      if (typeof txid !== "string" || txid.length < 4 || txid.length > 256) return json({ error: "Invalid txid" }, 400);

      const { data: existing } = await supabase.from("pi_payments")
        .select("id,status,user_id").eq("payment_id", paymentId).maybeSingle();
      if (existing && existing.user_id !== userId) return json({ error: "Forbidden" }, 403);
      if (existing?.status === "completed") return json({ success: true });

      const res = await fetch(`${PI_API_BASE}/v2/payments/${paymentId}/complete`, {
        method: "POST", headers: piHeaders, body: JSON.stringify({ txid }),
      });
      const done = await res.json().catch(() => ({}));
      if (!res.ok || !done?.status?.developer_completed) return json({ error: "Completion failed" }, 502);

      let recordId = existing?.id ?? null;
      if (recordId) {
        await supabase.from("pi_payments").update({ status: "completed", txid, amount: paidAmount }).eq("id", recordId);
      } else {
        const { data: ins } = await supabase.from("pi_payments").insert({
          user_id: userId, payment_id: paymentId, txid, amount: paidAmount,
          memo: String(payment.memo ?? ""), status: "completed", metadata: meta,
        }).select("id").single();
        recordId = ins?.id ?? null;
      }

      await grantForPayment(supabase, userId, meta, paidAmount, recordId, "pi", paymentId);
      return json({ success: true });
    }

    if (action === "cancel") {
      await supabase.from("pi_payments").update({ status: "cancelled" })
        .eq("payment_id", paymentId).eq("user_id", userId).neq("status", "completed");
      return json({ success: true });
    }

    return json({ error: "Invalid action" }, 400);
  } catch (err) {
    console.error("Pi payment error:", err instanceof Error ? err.message : err);
    return json({ error: "Payment processing failed" }, 500);
  }
});
