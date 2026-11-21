// Razorpay webhook for VAGH 2027. Safety net: issues the ticket even if the buyer closed the tab before verification.
// Razorpay dashboard → Settings → Webhooks → URL: https://<project>.supabase.co/functions/v1/vagh2027-razorpay-webhook
// Events: order.paid, payment.captured, refund.processed.  Secret: RAZORPAY_WEBHOOK_SECRET
// Deploy with verify_jwt = false (Razorpay can't send a Supabase JWT; we verify Razorpay's signature instead).
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const WEBHOOK_SECRET = Deno.env.get("RAZORPAY_WEBHOOK_SECRET") ?? "";

async function hmacHex(secret: string, message: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function markPaid(orderId: string, paymentId: string, amount: number, currency: string, userId?: string) {
  let { data: reg } = await admin.from("vagh2027_registrations").select("id,status,razorpay_order_id").eq("razorpay_order_id", orderId).maybeSingle();
  if (!reg && userId) {
    // The user started a newer order after paying this one: re-point their unpaid row at the paid order.
    const { data: byUser } = await admin.from("vagh2027_registrations").select("id,status,razorpay_order_id").eq("user_id", userId).maybeSingle();
    if (byUser && byUser.status !== "paid") {
      await admin.from("vagh2027_registrations").update({ razorpay_order_id: orderId }).eq("id", byUser.id);
      reg = { ...byUser, razorpay_order_id: orderId };
    } else if (byUser?.status === "paid") {
      console.warn("DUPLICATE PAYMENT — refund manually", { userId, orderId, paymentId });
      return;
    }
  }
  if (!reg) { console.warn("webhook: no registration for order", orderId); return; }
  const { error } = await admin.rpc("vagh2027_mark_paid", { p_order_id: orderId, p_payment_id: paymentId, p_amount_minor: amount, p_currency: currency });
  if (error) console.error("webhook mark_paid", orderId, error);
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const raw = await req.text();
  const sig = req.headers.get("x-razorpay-signature") ?? "";
  if (!WEBHOOK_SECRET || !safeEqual(await hmacHex(WEBHOOK_SECRET, raw), sig)) return new Response("Invalid signature", { status: 401 });

  let evt: any;
  try { evt = JSON.parse(raw); } catch { return new Response("Bad JSON", { status: 400 }); }
  const notes = evt.payload?.order?.entity?.notes ?? evt.payload?.payment?.entity?.notes ?? {};
  if (notes.event && notes.event !== "VAGH 2027") return new Response("ignored", { status: 200 });

  try {
    if (evt.event === "order.paid" || evt.event === "payment.captured") {
      const p = evt.payload?.payment?.entity;
      if (p?.order_id && p.status === "captured") await markPaid(p.order_id, p.id, p.amount, p.currency, notes.user_id);
    } else if (evt.event === "refund.processed") {
      const r = evt.payload?.refund?.entity;
      if (r?.payment_id) {
        await admin.from("vagh2027_registrations")
          .update({ status: "refunded", staff_notes: `Refund ${r.id} processed (${r.amount} ${r.currency})` })
          .eq("razorpay_payment_id", r.payment_id);
      }
    }
  } catch (e) {
    console.error("webhook handler", e);
    return new Response("error", { status: 500 }); // Razorpay will retry
  }
  return new Response("ok", { status: 200 });
});
