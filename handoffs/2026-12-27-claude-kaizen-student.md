# Student page, three improvement rounds (2026-12-27, Claude)

Branch `claude/kaizen-student`, based on the payment release `0dcb6e5` with `claude/unsure-payment` (`82ec048`) merged in. It ships on top of that release, never before. This branch's own changes are in `index.html`, `tests/kaizen-student.test.mjs` and this file. The merge also brings the release's test files. Nothing is pushed or deployed.

## What changed
- **Menus:** a truck never shows another truck's menu. Failed and empty menus say so.
- **Checkout:** price changes and sold-out items show before Stripe's page. Pay turns off while the truck is closed or on a break. One Pay at a time.
- **Coming back from Stripe:** the cart returns, and Pay stays off until the server's order list has answered. The checkout key is dropped only once a payment is confirmed.
- **"Already paid":** the page asks "pay for another one?" only when the order list confirms the payment. Otherwise it sends nothing, keeps the cart and key, and says it is not sure.
- **One paid check:** the release's, by checkout key and truck (`paidCheckout`, `unsureCheckout`, and the truck id as the third part of `bb_checkout_order`). Trucks share a key, so a payment at one truck no longer confirms an unclear one at another. This covers Back from Stripe and messages from other tabs too.
- **Paying again from an old tab:** never deletes a newer checkout key saved by another tab.
- **My Orders:** "No orders yet" only after a good load. The pickup code is marked not ready until it is. Cancelling shows progress and ignores a second tap. It waits 20 seconds for an answer (up to 15 more for the list to refresh), then says the cancellation is not confirmed yet. One stuck cancellation does not block another order.
- **Messages:** confirmed, ready and cancelled also show inside the app, for phones without notifications. They carry the pickup code, or the first item. Messages stay longer and are marked up for screen readers.
- **Shared phones, full storage, iPhones before iOS 16:** handled.
- **Look:** menu, checkout and My Orders use the homepage's Classic style. The Checkout button stays in view on long menus.
- **Daily Dough:** its menu page is unchanged. The options sheet it shares got the round 1 fixes: it keeps your place, works by keyboard and has tighter rows.

## Verified
- `npm test`: 103 of 103: 41 from this branch, 16 from the release's `tests/unsure-payment.test.mjs`, unchanged.
- Chrome with fake data at 320, 390, 1100, landscape phone sizes and half-width screens standing in for 200% zoom. Lowest text contrast 4.81 to 1, no sideways scrolling. Chrome's real Back cache was used for the return from Stripe.
- Cancel follow-up in Chrome with fake data and the real 20 second wait: the second order cancelled while the first was stuck, then the first showed "not confirmed yet" and its button came back.
- Back from Stripe in Chrome's real Back cache with fake data: another truck's payment left the cart and Pay in place, and Pay then gave "not sure", no prompt and the same key. A payment at the same truck went to My Orders.
- Daily Dough's menu page (checked before the last follow-ups, which do not touch it): same style and position for every element as `0dcb6e5`, at three widths.
- `checkoutKey()` and the cancel request are unchanged. Tests compare the payment request.

## Not verified
- Real phones, Safari, a real screen reader, real browser zoom, real map tiles, real push alerts.
- Real Stripe, the practice project, and `npm run test:db` (no Postgres on this machine).

## Known limits
- **Lost link:** the server's "already paid" answer does not name the order, and `my_orders` returns no truck id. If the saved link is lost, the page says "not sure, contact us" even when the list shows a paid order. The full fix is for the server to return the order id with `already_paid`.
- **Two trucks, one key:** once a payment at truck B is confirmed, the shared key is dropped from storage. After a reload the student gets a new key, so an unclear payment at truck A no longer stops a second payment there. The release has the same rule. Shown with fake data, not fixed. Keeping one key per truck would close it.

## Next
1. Independent review of the four follow-up commits and the merge (`73db1dc..HEAD`).
2. Repeat the checkout rehearsal on this version, because `index.html` changed.

## Needs Quest
- Should Daily Dough's menu page get the always-visible Checkout button and the navy header and bottom bar? Its maroon menu would stay as it is.
- The homepage opens on On Campus, so the only truck taking orders is one tap away under In Town. Kept, because campus first was Quest's choice.
- A cancelled order whose payment is still under review can block paying at that truck until it is settled. Some cases need a person to settle them.
