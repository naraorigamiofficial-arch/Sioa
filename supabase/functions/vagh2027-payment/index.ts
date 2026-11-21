// VAGH 2027 registration payments (Razorpay Checkout).
// POST { action: "create_order", ...form }  -> creates/updates the user's pending registration and a Razorpay order
// POST { action: "verify", razorpay_order_id, razorpay_payment_id, razorpay_signature } -> verifies and issues the ticket
//
// Secrets (Supabase dashboard → Edge Functions → Secrets): RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET
// Auto-provided: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const ALLOWED_ORIGINS = ["https://sioa.art", "https://www.sioa.art"];
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RZP_KEY_ID = Deno.env.get("RAZORPAY_KEY_ID") ?? "";
const RZP_KEY_SECRET = Deno.env.get("RAZORPAY_KEY_SECRET") ?? "";

const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

function cors(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") ?? "";
  const ok = ALLOWED_ORIGINS.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}
function json(req: Request, status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors(req), "Content-Type": "application/json" } });
}
class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }

const str = (v: unknown, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const opt = (v: unknown, max = 200) => str(v, max) || null;

async function razorpay(path: string, init: RequestInit = {}) {
  if (!RZP_KEY_ID || !RZP_KEY_SECRET) throw new HttpError(503, "Payments are not configured yet. Please try again later.");
  const res = await fetch(`https://api.razorpay.com/v1${path}`, {
    ...init,
    headers: { "Authorization": "Basic " + btoa(`${RZP_KEY_ID}:${RZP_KEY_SECRET}`), "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error("razorpay error", path, res.status, JSON.stringify(data));
    throw new HttpError(502, "Payment provider error. Please try again.");
  }
  return data;
}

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

// Confirm a Razorpay payment is captured (capturing it if only authorized) and issue the ticket.
async function settlePayment(orderId: string, paymentId: string) {
  let payment = await razorpay(`/payments/${encodeURIComponent(paymentId)}`);
  if (payment.order_id !== orderId) throw new HttpError(400, "Payment does not belong to this order.");
  if (payment.status === "authorized") {
    payment = await razorpay(`/payments/${encodeURIComponent(paymentId)}/capture`, {
      method: "POST", body: JSON.stringify({ amount: payment.amount, currency: payment.currency }),
    });
  }
  if (payment.status !== "captured") throw new HttpError(402, "Payment not completed.");
  const { data, error } = await admin.rpc("vagh2027_mark_paid", {
    p_order_id: orderId, p_payment_id: paymentId, p_amount_minor: payment.amount, p_currency: payment.currency,
  });
  if (error) { console.error("mark_paid", error); throw new HttpError(500, "Could not confirm your ticket. Contact sioa.paper@gmail.com with your payment ID."); }
  return data;
}

function publicView(r: Record<string, unknown>) {
  return {
    status: r.status, ticket_code: r.ticket_code, categories: r.categories, plan: r.plan,
    residence: r.residence, currency: r.currency, amount_minor: r.amount_minor, paid_at: r.paid_at,
    paper_packs: r.paper_packs, shipping_status: r.shipping_status, courier: r.courier, tracking_number: r.tracking_number,
  };
}

async function createOrder(userId: string, userEmail: string, body: Record<string, unknown>) {
  // 1. registration window
  const { data: cfg } = await admin.from("vagh2027_config").select("*").eq("id", 1).single();
  const now = Date.now();
  if (!cfg || now < Date.parse(cfg.registration_opens_at)) throw new HttpError(403, "Registrations have not opened yet.");
  if (cfg.registration_closes_at && now >= Date.parse(cfg.registration_closes_at)) throw new HttpError(403, "Registrations are closed.");

  // 2. validate form
  const categories = Array.isArray(body.categories) ? [...new Set(body.categories.filter((c) => c === "folding" || c === "designing"))] as string[] : [];
  if (categories.length === 0) throw new HttpError(400, "Choose at least one category.");
  categories.sort(); // designing, folding
  const residence = body.residence === "abroad" ? "abroad" : body.residence === "india" ? "india" : "";
  if (!residence) throw new HttpError(400, "Tell us where you live.");
  const plan = categories.length === 2 ? "combo" : "single";

  const full_name = str(body.full_name, 120);
  const phone = str(body.phone, 25).replace(/[^\d+]/g, "");
  if (full_name.length < 2) throw new HttpError(400, "Enter your full name.");
  if (!/^\+?\d{8,15}$/.test(phone)) throw new HttpError(400, "Enter a valid phone number.");
  const ageNum = body.age === "" || body.age == null ? null : Number(body.age);
  if (ageNum !== null && (!Number.isInteger(ageNum) || ageNum < 5 || ageNum > 120)) throw new HttpError(400, "Enter a valid age.");

  const originAllowed = residence === "india" ? ["indian_resident"] : ["indian_citizen_abroad", "oci", "pio"];
  const origin_basis = str(body.origin_basis, 40);
  if (!originAllowed.includes(origin_basis)) throw new HttpError(400, "Select how you are of Indian origin.");
  if (body.origin_declared !== true) throw new HttpError(400, "Please confirm the eligibility declaration.");

  let country = str(body.country, 80);
  const addr = { address_line1: opt(body.address_line1), address_line2: opt(body.address_line2), city: opt(body.city, 80), state: opt(body.state, 80), pincode: opt(body.pincode, 10) };
  if (residence === "india") {
    country = "India";
    if (!addr.address_line1 || !addr.city || !addr.state) throw new HttpError(400, "Enter your full shipping address for the paper pack.");
    if (!/^[1-9]\d{5}$/.test(addr.pincode ?? "")) throw new HttpError(400, "Enter a valid 6-digit PIN code.");
  } else {
    if (!country || /^india$/i.test(country)) throw new HttpError(400, "Enter the country you live in.");
    Object.assign(addr, { address_line1: null, address_line2: null, pincode: null, city: opt(body.city, 80), state: opt(body.state, 80) });
  }

  // 3. price (server-side, never trust the client)
  const { data: price } = await admin.from("vagh2027_pricing").select("*").eq("residence", residence).eq("plan", plan).single();
  if (!price) throw new HttpError(500, "Pricing unavailable.");

  // 4. existing registration?
  const { data: existing } = await admin.from("vagh2027_registrations").select("*").eq("user_id", userId).maybeSingle();
  if (existing?.status === "paid") return { already_paid: true, registration: publicView(existing) };
  if (existing?.razorpay_order_id) {
    // If the earlier order was actually paid (e.g. tab closed before verify), settle it instead of charging again.
    const prev = await razorpay(`/orders/${encodeURIComponent(existing.razorpay_order_id)}`);
    if (prev.status === "paid") {
      const pays = await razorpay(`/orders/${encodeURIComponent(existing.razorpay_order_id)}/payments`);
      const cap = (pays.items ?? []).find((p: { status: string }) => p.status === "captured" || p.status === "authorized");
      if (cap) return { already_paid: true, registration: publicView(await settlePayment(existing.razorpay_order_id, cap.id)) };
    }
  }

  // 5. Razorpay order
  const order = await razorpay("/orders", {
    method: "POST",
    body: JSON.stringify({
      amount: price.amount_minor, currency: price.currency,
      receipt: `v27_${userId.slice(0, 8)}_${Date.now().toString(36)}`,
      notes: { user_id: userId, event: "VAGH 2027", categories: categories.join("+"), residence },
    }),
  });

  const row = {
    user_id: userId, status: "pending",
    full_name, artist_name: opt(body.artist_name, 120), email: userEmail, phone, age: ageNum,
    instagram: opt(body.instagram, 80), categories, plan, residence, country,
    origin_basis, origin_declared: true, ...addr,
    currency: price.currency, amount_minor: price.amount_minor, razorpay_order_id: order.id,
  };
  const q = existing
    ? admin.from("vagh2027_registrations").update(row).eq("id", existing.id).neq("status", "paid")
    : admin.from("vagh2027_registrations").insert(row);
  const { error } = await q;
  if (error) { console.error("save registration", error); throw new HttpError(500, "Could not save your registration. Please try again."); }

  return {
    key_id: RZP_KEY_ID, order_id: order.id, amount: price.amount_minor, currency: price.currency,
    prefill: { name: full_name, email: userEmail, contact: phone },
  };
}

async function verify(userId: string, body: Record<string, unknown>) {
  const orderId = str(body.razorpay_order_id, 64), paymentId = str(body.razorpay_payment_id, 64), signature = str(body.razorpay_signature, 128);
  if (!orderId || !paymentId || !signature) throw new HttpError(400, "Missing payment details.");
  const { data: reg } = await admin.from("vagh2027_registrations").select("*").eq("user_id", userId).maybeSingle();
  if (!reg || reg.razorpay_order_id !== orderId) {
    if (reg?.status === "paid") return { registration: publicView(reg) };
    throw new HttpError(404, "Registration not found for this payment.");
  }
  if (reg.status === "paid") return { registration: publicView(reg) };
  if (!RZP_KEY_SECRET) throw new HttpError(503, "Payments are not configured yet.");
  const expected = await hmacHex(RZP_KEY_SECRET, `${orderId}|${paymentId}`);
  if (!safeEqual(expected, signature)) throw new HttpError(400, "Payment signature invalid.");
  return { registration: publicView(await settlePayment(orderId, paymentId)) };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(req) });
  if (req.method !== "POST") return json(req, 405, { error: "Method not allowed" });
  try {
    const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: { user } } = token ? await admin.auth.getUser(token) : { data: { user: null } };
    if (!user) throw new HttpError(401, "Please sign in first.");
    if (!user.email) throw new HttpError(400, "Your account has no email address.");
    const body = await req.json().catch(() => ({}));
    if (body.action === "create_order") return json(req, 200, await createOrder(user.id, user.email, body));
    if (body.action === "verify") return json(req, 200, await verify(user.id, body));
    throw new HttpError(400, "Unknown action.");
  } catch (e) {
    if (e instanceof HttpError) return json(req, e.status, { error: e.message });
    console.error(e);
    return json(req, 500, { error: "Something went wrong. Please try again." });
  }
});
