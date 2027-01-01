# Truck and admin pages, three kaizen rounds (claude/kaizen-truck)

Built on the payment release candidate `0dcb6e5`, so it must go out after that release, never before.
Files: `vendor_app.html`, `admin_app.html`, `tests/kaizen-truck.test.mjs`. Nothing under `supabase/` changed. Not pushed, merged or deployed.

## What changed
**Truck page**
- Lost signal keeps the last known truck and orders. It no longer shows the sign-up form. Only an expired or badly signed login goes to sign-in.
- Log out hides orders at once. If it fails, the page says "Not logged out yet" with Try again and Go back to orders.
- New orders: a red bar on every tab until answered, and one ring per order when it arrives (Quest's decision, no reminders). Orders arriving together share a ring, and so do two tabs. A reload does not ring again. If sound was blocked, it rings once when sound returns and the order still waits.
- Logging out ends push alerts on that phone only: the server row is deleted first (3 seconds at most), then the browser unsubscribes. A refused or expired login and a change of account do the browser part. Losing signal keeps alerts. A logout that failed puts the server row back; if it can't, the page says alerts are off, with a button to turn them on. If the browser won't unsubscribe, the removal stays pending on the phone and is tried again on opening, when signal returns and every minute, and the sign-in page says alerts may still arrive and how to stop them. A new login or turning alerts on ends an older removal. If the phone still has a removal noted at sign-in, or a browser answers late, the page compares the browser with the server row and puts the row back, or says alerts are off. My Truck checks the server before saying ON.
- Decline names the order and amount and asks first, like Cancel. "Decline again" does not ask twice.
- The screen stays on while the truck is open, has orders, or closed less than 35 minutes ago.
- One tap sends one request. While a request may still land, only the same one can be sent again. A request with no answer stops counting after 7 minutes (edge functions stop after 400 seconds at most).
- Order cards: 30 px pickup code, "Checkout started" time, and due or late text from the truck's own promise. Buttons are at least 44 px.
- A wrong phone clock is corrected from the `Date` header of database replies, if the browser can read it. The break timer uses it too.
- Sold out says when it could not be confirmed. Closing or pausing warns about late orders.
- Password reset links: a used or expired link says so. Commit `379b161` on this branch broke reset links; `2992086` fixes it. Do not ship one without the other.
- A break that can't end says so. Approval and changes from another phone show within a minute.
- Classic look, matching the student page.

**Admin page**
- Wrong PIN and lock messages stay on screen, with the unlock time. Approving uses one request instead of two.
- Each refund problem has a next step that starts with checking past refunds in Stripe.

## Verified
- `npm test`: 94 of 94.
- Headless Chrome with fake data and the real Supabase browser library: sign-up, approval, empty menu, ten orders, accept to pickup, decline, cancel, late answers, refunds, break timer, sold out, close, lost signal, log out, account switch, password reset, every payout card state, alerts on and off (fake push service), rings, admin PIN, approval, refund list and empty admin.
- 320, 390 and 1100 px, and 195 px in place of 200% zoom: no sideways scrolling on Orders, Menu, My Truck and admin. Lowest text contrast 4.61 to 1.

## Not verified
- Real phones: sound, silent switch, screen lock, reading the code at arm's length.
- Safari, Firefox, screen readers.
- Push alerts with a real push service, real phone and the live table rules.
- Opening the page with an old login and no signal shows sign-in, although the login is still saved. Alerts stay on then.
- The student page shares the phone's one alert subscription. A truck logging out also ends student alerts there until the student page is opened again.
- Real Supabase and Stripe. That includes whether the live database lets the browser read `Date` (PostgREST's source says it does), and a real reset email.
- While the page is closed nothing can retry a pending alert removal. `sw.js` could: it runs when an alert arrives, so it could unsubscribe then. It can't read this page's `localStorage`, so it needs a flag in IndexedDB, and browsers may still show that one alert.

## Backend follow-ups (not started)
1. `cancel_order` should name the status it expects. Today a late cancel can still cancel and refund an order that was accepted meanwhile, for example from a second phone.
2. The admin limit in the `api` function should count only wrong PINs. Today every request counts, so normal work can lock the owner out for 30 minutes.
3. A `paid_at` time on orders. `created_at` is when checkout started, which can be up to about 35 minutes before the truck gets the order.
4. The server should end breaks. Today only the open truck page reopens orders, so a closed page leaves the truck paused.

## Needs Quest
- Does the admin PIN contain letters? The PIN box asks phones for a number keypad.

## Next step
1. The other agent reviews `1055046` to `00c714e` (round 3), then `577ae18` to `714b17e` (Quest's decisions and the break clock).
2. After the payment release is out and Quest says yes, merge, then check the live pages by hand on a real phone.
3. Next small page fix: a truck can open with nothing on its menu and is not told that students have nothing to order.
