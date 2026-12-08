# Price Catalog PWA

Static PWA (no build step) for fast item price lookup. Supabase Auth + Postgres + Storage + Realtime. UI in English, Bahasa Indonesia, 日本語, Deutsch, Español.

## Files

| File | Purpose |
|---|---|
| `index.html`, `styles.css` | UI shell and dark theme |
| `config.js` | Supabase URL, anon key, currency, image settings (only file you edit) |
| `i18n.js` | All UI text and the price formatter |
| `app.js` | Auth, item CRUD, realtime, photo compression |
| `sw.js` | Service worker (static shell only) |
| `manifest.webmanifest`, `icons/` | Install metadata and icons |
| `supabase/setup.sql` | Table, RLS, realtime, private photo bucket |

## Setup

1. **Create a Supabase project** at supabase.com.
2. **Run the SQL.** Dashboard > SQL Editor > New query > paste `supabase/setup.sql` > Run. Safe to re-run.
3. **Create your login.** Dashboard > Authentication > Users > Add user (email + password, tick auto-confirm).
4. **Disable sign-ups.** Authentication > Providers > Email > turn off "Allow new users to sign up". RLS already blocks anonymous access; this stops strangers creating accounts.
5. **Add keys to `config.js`.** Dashboard > Project Settings > API: copy Project URL into `SUPABASE_URL` and the anon/publishable key into `SUPABASE_ANON_KEY`. Never use the `service_role` key.
6. **Run it.**
   - Local: `python3 -m http.server 8080` in this folder, open `http://localhost:8080`. (Camera and service worker need `localhost` or HTTPS.)
   - GitHub Pages: push the folder to a repo, Settings > Pages > deploy from branch (root). Open the `https://<user>.github.io/<repo>/` URL. All paths are relative, so sub-path hosting works.
7. **Add to Home Screen.**
   - Android/Chrome: use the install button in the app bar, or menu > Install app.
   - iOS/Safari: Share > Add to Home Screen.
   - Desktop Chrome/Edge: install icon in the address bar.

## GitHub Pages (sub-path) notes

- Every URL is relative (`./`, `icons/...`, `sw.js`, manifest `start_url`/`scope` = `./`), so `https://<user>.github.io/Price_Catalog/` works with no config.
- Service worker: network-first with revalidation (`cache: "no-cache"`), so GitHub's 10-minute HTTP cache cannot pin an old build. `updateViaCache: "none"` + `reg.update()` on load/focus finds new `sw.js` fast; users get a "New version ready" toast.
- **Every deploy:** bump `CACHE_VERSION` in `sw.js` (`pc-shell-v2` -> `v3`). Old caches are deleted on activate.
- **Shared origin warning:** all repos under `<user>.github.io` share one `localStorage` origin. Another page of yours on that origin can read the Supabase session token. Use a dedicated GitHub account/org for this app, or a custom domain.
- Stuck on an old build while testing: DevTools > Application > Service Workers > Unregister, then Storage > Clear site data.

## Security notes

- `config.js` may hold only the `anon` / `sb_publishable_...` key. At boot the app refuses to run if the key is a `service_role` JWT or `sb_secret_...`. If one was ever committed, rotate it in Supabase and rewrite git history.
- RLS: only `authenticated` can read/write `items` and the `item-photos` bucket. Any signed-in user can edit every row (single-tenant). Keep "Allow new users to sign up" OFF, or use the optional allowlist block in `supabase/setup.sql`.
- No `innerHTML` anywhere. User/CSV/DB text goes through `textContent`. CSP (meta tag) blocks inline script and inline style attributes.
- Inputs: control/bidi characters stripped; CSV limited to 2 MB, 5000 rows, 500 imported; images limited to 25 MB / 50 megapixels; SVG uploads refused.
- Pin the Supabase library (recommended): pick an exact version from jsdelivr, e.g. `@supabase/supabase-js@2.x.y`, change it in BOTH `index.html` and `SUPABASE_LIB` in `sw.js`, and add an SRI hash: `curl -s https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.x.y/dist/umd/supabase.js | openssl dgst -sha384 -binary | openssl base64 -A` -> `integrity="sha384-<hash>"` on the `<script>` tag (keep `crossorigin="anonymous"`).

## Notes

- Photos are compressed in the browser (max width 800 px, JPEG quality 0.75; change in `config.js`) and stored in a private bucket, shown through signed URLs.
- Price input accepts `15000`, `15.000`, `15,50`, `1.234,56`. A single separator followed by exactly 3 digits is read as a thousands separator.
- The service worker only caches same-origin shell files plus the Supabase library copy. Supabase auth, API, storage and realtime requests are never cached.
- Camera search needs HTTPS or `localhost`. If permission is denied or no camera exists, the dialog says why and "Choose photo" still works.

## Pre-push test checklist

Phone (real device or DevTools 320, 390, 430 wide; portrait + landscape)
- [ ] No sideways scroll; no blank strip above the item count or grid.
- [ ] Menu button opens a drawer with a dim backdrop; tap backdrop, X, or Escape closes it; Add item / Import CSV close it.
- [ ] Sort, language, theme, category menus stay fully on screen (open each near both edges; rotate while open).
- [ ] Cards: name never squeezed to one letter per line; price + edit sit on their own row.
- [ ] Add/Edit sheet scrolls, Save button reachable above the home bar; notch/side insets respected in landscape.
- [ ] Camera button: permission denied shows a friendly message; "Choose photo" works; camera light turns off after closing or switching apps.
- [ ] Inputs do not zoom the page on focus (iOS).

Tablet (768x1024, 1024x768, both orientations)
- [ ] 768 portrait: drawer sidebar, 2+ card columns. 1024 landscape: inline sidebar, grid refills when it opens/closes.
- [ ] Install to Home Screen: rotates freely.

Desktop (1366, 1920, 2560)
- [ ] Content centered, max ~1560 px, extra columns instead of stretched cards.
- [ ] Sidebar auto-closes on mouse leave; menus flip above the trigger near the window bottom.
- [ ] Keyboard: Tab never enters the closed sidebar; Esc closes menu, then drawer, then modal.

Data / security
- [ ] Item name `<img src=x onerror=alert(1)>` shows as text. CSV with `=cmd|...` cell imports as text.
- [ ] CSV with duplicates opens the duplicate dialog; Skip / Update both work; a `.png` renamed or chosen is rejected.
- [ ] Signed-out `GET /rest/v1/items` with only the anon key returns nothing.
- [ ] `config.js` and git history contain no `service_role` / `sb_secret_` key.

PWA / Pages
- [ ] `https://<user>.github.io/<repo>/` loads; DevTools > Application: manifest valid, SW scope = `/<repo>/`.
- [ ] Deploy a visible change, bump `CACHE_VERSION`, reload twice: new build shows, old cache gone.
- [ ] Airplane mode after one visit: app shell still opens (login/cached UI).

## Original verification checklist


- [ ] With placeholder keys, the app shows the config error instead of a blank page.
- [ ] Wrong password shows the sign-in error; correct password opens the catalog.
- [ ] Reload keeps you signed in; Sign out returns to the login screen.
- [ ] Empty catalog shows the empty state; add an item and it appears with formatted price.
- [ ] Add a photo: thumbnail appears; Network tab shows the uploaded file is well under 200 KB and 800 px wide.
- [ ] Edit changes name, price and photo; Delete asks to confirm and removes the row and photo.
- [ ] Save and Delete buttons disable while the request runs (throttle the network to see it).
- [ ] Search, category filter and sort work; "no matches" state shows with a clear button.
- [ ] Open the app on two devices: add, edit and delete on one shows up on the other; sync dot is "Live".
- [ ] Switch language on login and in the app; text and price format update.
- [ ] Type `<img src=x onerror=alert(1)>` as an item name: it shows as plain text, no alert.
- [ ] While signed out, `https://<project>.supabase.co/rest/v1/items` with only the anon key returns no rows.
- [ ] DevTools > Application: manifest valid, service worker active, cache lists only shell files.
- [ ] Install to Home Screen; app opens standalone with the dark theme.
