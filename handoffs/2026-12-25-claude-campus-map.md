# Campus food map (claude/campus-map)

## What changed
- `map.html`: new page. Leaflet 1.9.4 (unpkg, SRI) with OpenStreetMap tiles, Campus/Merced views, filter, legend, list/bottom sheet, Find me.
- `data/map-locations.json`: the places. Edit this file to add or move pins.
- `index.html`: one "Food map" button on the trucks screen.
- `sw.js`: skips `tile.openstreetmap.org`, so tiles do not fill the offline cache.
- `_headers`: revalidate rules for `/map.html`, `/map` and the JSON.
- `.assetsignore`: `handoffs/` is not published.

## State to know about
Three places have pins, taken from OpenStreetMap and confirmed by Quest on 2026-12-25:
- Daily Dough Pizza: OSM address 1997 West Olive Avenue (way 1337631974)
- Yablokoff-Wallace Dining Center: center of OSM "Wallace Dining Center" (way 311712106)
- Scholars Lane food trucks: a point on Scholars Lane between the dining center and Little Lake, from Quest's description

**Placeholders, not facts:**
- "Bobcat Truck 1", "2" and "3" are filler names for the small UCM trucks. Quest gave the coordinates for 1 and 2 on 2026-12-25. Truck 3 has no pin and may not exist.
- Every place shows "10 AM–3 PM (hours may vary)", a stand-in from Quest. For Daily Dough this conflicts with the menu, which says slices are served 11:30 AM–8:00 PM.

## Verified (local http server, headless Chrome, 2026-12-25)
50 of 50 scripted checks passed, and screenshots were reviewed. 390px phone and 1280px desktop: tiles, attribution, zero-pin state, filters, popups, cards. Phone only: sheet tap and drag, Find me granted, far from campus, denied and unavailable, broken JSON with retry, Leaflet blocked, the index.html button and the back link. Also layout at 320px and in landscape.
- Pins and popups were tested with temporary fixture data that is not committed.
- With the service worker active, no tiles were cached and an edited JSON file showed on the next load.
- "Unavailable" location used a stubbed browser error.
- Supabase calls were blocked during the tests, so the student app was checked without trucks loaded.

## Not verified
- The live domain: only possible after merge. Check https://bobcat-bites.com/map, the cache headers, and that `/handoffs/` returns 404.
- A real phone, Safari/iOS and Firefox.

## Needed from Quest
1. Real hours for every place, Daily Dough first.
2. The small UCM trucks: each one's name and hours, and whether there is a third (if not, remove Bobcat Truck 3).

To add a pin, set `lat` and `lng` as plain numbers (longitude is negative here) and `status` to `"confirmed"`. A pin with coordinates but still `"needs_confirmation"` shows faded and dashed. Coordinates outside the Merced area are ignored with a console warning.

## Next step
Review and merge the PR, then check the live page on a phone.
