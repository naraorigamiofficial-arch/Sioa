# VAGH 2027: registration and payments setup

## What's built

| Piece | Where |
|---|---|
| Landing page | `Vagh2027/index.html` → https://sioa.art/Vagh2027/ |
| Registration + Razorpay checkout | `Vagh2027/register.html` |
| Organiser desk (paid list, shipping, CSV) | `Vagh2027/admin.html` (only accounts in `sioa_staff`) |
| Database | `supabase/migrations/*vagh2027*` (already applied) |
| Payment API | edge function `vagh2027-payment` (deployed) |
| Razorpay webhook | edge function `vagh2027-razorpay-webhook` (deployed) |

## Before registration opens (25 Nov 2026)

1. **Razorpay**: Dashboard → Account & Settings → API Keys → generate keys (Test mode first, then Live).
   For USD (abroad entrants): Settings → International payments → enable, and make sure USD is allowed.
2. **Supabase secrets** (Dashboard → Edge Functions → Secrets). Add:
   - `RAZORPAY_KEY_ID`
   - `RAZORPAY_KEY_SECRET`
   - `RAZORPAY_WEBHOOK_SECRET` (any long random string; use the same one in step 3)
3. **Razorpay webhook**: Settings → Webhooks → Add
   - URL: `https://zbgvgzzaejaxrgcjjovc.supabase.co/functions/v1/vagh2027-razorpay-webhook`
   - Secret: same as `RAZORPAY_WEBHOOK_SECRET`
   - Events: `order.paid`, `payment.captured`, `refund.processed`
4. **Supabase Auth → URL configuration → Redirect URLs**: make sure `https://sioa.art/**` is allowed
   (Google sign-in now returns people to the page they came from).
5. **Confirm combo prices** (currently placeholders ₹549 / $9):
   ```sql
   update vagh2027_pricing set amount_minor = 54900 where residence='india'  and plan='combo'; -- paise
   update vagh2027_pricing set amount_minor = 900   where residence='abroad' and plan='combo'; -- cents
   ```
6. **Test end to end with Test-mode keys**. To test before 25 Nov, temporarily open registration:
   ```sql
   update vagh2027_config set registration_opens_at = now() - interval '1 minute';
   ```
   Then reset it, and delete test rows:
   ```sql
   update vagh2027_config set registration_opens_at = '2026-11-25 00:00:00+05:30';
   delete from vagh2027_registrations; -- ONLY while every row is a test row, before going live
   select setval('vagh2027_ticket_seq', 1, false); -- so the first real ticket is VAGH27-0001
   ```
   Swap to Live keys after testing.

## Day-to-day

- Close registration: `update vagh2027_config set registration_closes_at = '2027-05-31 23:59:59+05:30';`
- Add an organiser: `insert into sioa_staff (user_id, note) select id, 'name' from auth.users where email = '...';`
- Refunds: issue them in Razorpay. The webhook marks the registration `refunded` automatically.

## How payment is trusted

The browser never decides the price or marks anything paid. `vagh2027-payment` reads the price from
`vagh2027_pricing`, creates the Razorpay order, then verifies Razorpay's signature and re-fetches the
payment from Razorpay before calling `vagh2027_mark_paid` (service role only). This step checks the amount and
is safe to repeat. The webhook covers buyers who close the tab right after paying.
