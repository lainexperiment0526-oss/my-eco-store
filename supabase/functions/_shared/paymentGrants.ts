// Server-side price lookup and access grants for verified payments.
// Clients never choose prices, developers, or grant status.
// deno-lint-ignore-file no-explicit-any
export const LISTING_FEE = 25;

export type PaymentMeta = {
  type?: string;
  app_id?: string;
  draft_id?: string;
  service_id?: string;
  purchase_id?: string;
  purchase_type?: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isId = (v: unknown): v is string => typeof v === "string" && UUID.test(v);

/** Returns the authoritative price for this payment, or throws if invalid for this user. */
export async function resolvePrice(supabase: any, userId: string, meta: PaymentMeta): Promise<number> {
  if (meta?.type === "app_listing") {
    if (!isId(meta.draft_id)) throw new Error("Invalid draft");
    const { data: draft } = await supabase.from("app_drafts").select("id,user_id").eq("id", meta.draft_id).maybeSingle();
    if (!draft || draft.user_id !== userId) throw new Error("Draft not found");
    return LISTING_FEE;
  }
  if (meta?.type === "app_purchase" || meta?.type === "app_subscription_renewal") {
    if (!isId(meta.app_id)) throw new Error("Invalid app");
    if (meta.service_id) {
      if (!isId(meta.service_id)) throw new Error("Invalid plan");
      const { data: svc } = await supabase.from("subscription_services")
        .select("price,app_id,is_active").eq("id", meta.service_id).maybeSingle();
      if (!svc || svc.app_id !== meta.app_id || !svc.is_active) throw new Error("Plan not found");
      return Number(svc.price);
    }
    const { data: app } = await supabase.from("apps")
      .select("price_amount,pricing_model,status").eq("id", meta.app_id).maybeSingle();
    if (!app || app.status !== "approved" || !(Number(app.price_amount) > 0)) throw new Error("App not purchasable");
    return Number(app.price_amount);
  }
  throw new Error("Unsupported payment type");
}

/** Applies the effect of a verified, completed payment. paidAmount must come from the payment provider. */
export async function grantForPayment(
  supabase: any, userId: string, meta: PaymentMeta, paidAmount: number,
  paymentRecordId: string | null, provider: string, paymentRef: string,
) {
  const price = await resolvePrice(supabase, userId, meta);
  if (!(paidAmount + 1e-9 >= price)) throw new Error("Paid amount is below the price");

  if (meta.type === "app_listing") {
    await supabase.from("app_drafts").update({ payment_status: "paid", payment_id: paymentRef })
      .eq("id", meta.draft_id).eq("user_id", userId);
    return;
  }

  const { data: app } = await supabase.from("apps").select("user_id").eq("id", meta.app_id).maybeSingle();
  const developerId = app?.user_id;
  if (!developerId) throw new Error("App developer missing");

  if (meta.service_id) {
    const { data: svc } = await supabase.from("subscription_services").select("*").eq("id", meta.service_id).single();
    const now = Date.now();
    const end = new Date(now + Number(svc.period_secs) * 1000).toISOString();
    await supabase.from("service_subscriptions").insert({
      service_id: svc.id, subscriber_id: userId, developer_id: developerId, app_id: meta.app_id,
      price_snapshot: svc.price, period_secs: svc.period_secs, trial_period_secs: 0,
      approve_periods: svc.approve_periods, service_end_ts: end, next_charge_ts: end,
      auto_renew: true, status: "active", used_trial: false, access_url: svc.access_url ?? null,
      last_payment_id: provider === "pi" ? paymentRecordId : null,
    });
  } else {
    const monthly = meta.purchase_type === "monthly";
    let expiresAt: string | null = null;
    if (monthly) {
      const { data: existing } = await supabase.from("app_purchases").select("expires_at")
        .eq("user_id", userId).eq("app_id", meta.app_id).maybeSingle();
      const base = existing?.expires_at && new Date(existing.expires_at).getTime() > Date.now()
        ? new Date(existing.expires_at) : new Date();
      base.setMonth(base.getMonth() + 1);
      expiresAt = base.toISOString();
    }
    await supabase.from("app_purchases").upsert({
      user_id: userId, app_id: meta.app_id, purchase_type: monthly ? "monthly" : "onetime",
      status: "active", paid_at: new Date().toISOString(), expires_at: expiresAt,
      provider, proof_status: "verified", proof_txid: paymentRef,
      last_payment_id: provider === "pi" ? paymentRecordId : null,
    }, { onConflict: "user_id,app_id" });
  }

  await supabase.from("developer_earnings").insert({
    developer_id: developerId, app_id: meta.app_id, payment_id: paymentRecordId,
    total_amount: paidAmount, developer_share: paidAmount * 0.7, platform_fee: paidAmount * 0.3,
  });
}

export async function getUserId(req: Request, supabaseUrl: string, anonKey: string, createClient: any) {
  const h = req.headers.get("Authorization");
  if (!h?.startsWith("Bearer ")) return null;
  const c = createClient(supabaseUrl, anonKey, { global: { headers: { Authorization: h } } });
  const { data } = await c.auth.getUser();
  return data?.user ?? null;
}
