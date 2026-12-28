# New orders show on every vendor tab (2026-12-27, Claude)

**Changed:** `vendor_app.html` checked for orders only while the Orders tab was open, so a truck on Menu or My Truck saw no badge. It now checks every 8 seconds on every tab, at once when Orders is opened, and at once when the page returns to view.

**Verified:** `npm test` 46 of 46, 15 of them new. In Chrome with fake orders held in the browser: before, no badge in 20 seconds on Menu. After, a badge in about 8 seconds on Menu and My Truck, and half-typed text on My Truck was kept.

**After Codex's review:** a slow older reply can no longer replace a newer list, and nothing loads during a password reset. The three tests for this fail without the guards.

**After the rehearsal (C32):** when orders can't load, the page no longer says "Nothing here" under the warning.

**Not verified:** real phones, Safari, Firefox, or a real order on the live site.

**Base:** `claude/checkout-retry` at `e625358`. It has to ship with the payment release, not before it.

**Next:** Codex review, then include it in the rehearsal build.
