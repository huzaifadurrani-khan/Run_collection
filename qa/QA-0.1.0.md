# QA report 0.1.0 (2026-12-17)

## What was tested

| Area | How | Result |
|---|---|---|
| Logic (expected status rules, failure kinds, app statuses, masking, encryption, request keys, risk flags, run-collection building) | 9 unit tests | Pass |
| All 107 top-level collections in the sample folder | Unit test parses and inventories each one | Pass |
| Full flow against a local mock server: import, bad files, production-only default, risky defaults, run, verdicts, masking, no plain-text secret in the database file, re-import keeps settings, per-request toggles and expected status | Integration test | Pass |
| Hard time limit: a script with an endless loop is killed, the unreached requests are reported as failed (not hidden) | Integration test, limit 5 s | Pass |
| Cancel stops the run and nothing is reported as success | Integration test | Pass |
| Rejects wrong Host header, missing `X-Requested-With`, cross-site Origin, bad id (400), unknown id (404) | Integration test | Pass |
| Real collections against production, through the UI: `Veriphone_API` and `Invitation_Card_Maker_Video_Templates_AICM00318` | Run by hand in the browser pane | Works, see below |
| Real Veriphone key not stored in plain text | Searched the database and WAL files for the key (the same search finds it in the original file) | Not found in either |
| Docker image build, `docker run`, `docker compose up` on a spare port (port bound to 127.0.0.1, non-root user, health check starting), a real collection run inside the container | By hand | Works |
| Screens: main page, app Results, Configure, Requests | Looked at in the browser pane, checked for stray text and console errors | No errors after the fixes below |

Total: 14 automated tests, all passing.

## Bugs found and fixed while testing

1. Unresolved `{{variable}}` in a URL was reported as a wrong status instead of "variable has no value" (Newman percent-encodes it). Fixed in `server/worker.js`.
2. The page printed the word "null" (empty values passed to the browser's replace function). Fixed with a `mount` helper in `public/app.js`.
3. "Mark selected ready" stayed disabled after selecting apps. Fixed.
4. A bad-input test (name says "invalid" or "too_short") passed on 401, which actually meant a rejected API key. Now 401/403 does not satisfy such a test.
5. Requests named "1 credit" / "10 credits" (Veriphone, paid) were on by default. They are now off by default.
6. My own test fixtures used `url: {raw}` only, which Postman cannot run. Real exported collections have `host` and `path`, so this was a test problem, not a product bug. Fixtures now use string URLs.
7. One request ran by mistake in the earlier spike: the 10-credit Veriphone request (got 401, so probably no charge). Not part of the product.

## What the two real collections showed

- **Veriphone**: 1 passed, 3 failed, 2 skipped (the two paid ones). The stored API key is rejected ("Invalid API key"). The collection's "missing API key" test names 401 but the API answers 400.
- **Video Templates (production)**: 0 passed, 1 failed, 1 skipped (the localhost one). The request returns 401 because the HMAC key fields in the collection are empty. The server resets connections from the default Newman User-Agent, so the checker adds its own User-Agent to requests that have none.

## Known issues and not tested

- **Collections whose scripts sign requests (HMAC, JWK, Web Crypto, challenge/nonce) have not been run.** Neither real collection tried has any script. About 82 of 107 collections have pre-request scripts, so this is the biggest open risk. Next step: run 10 to 15 such collections and compare with Postman.
- Only 2 of 107 collections were run for real. The other 105 were only parsed.
- Requests that need a device token (Firebase, Turnstile, Play Integrity) cannot be tested from here. They are skipped, and an app with only those shows "Not checked".
- The default "off" list is a guess from names and methods. A paid request with an ordinary name would run.
- Hints about who is at fault are guesses.
- Keyboard-only use, a screen reader and small screens were not tested. Touch targets use 44 px minimum height, contrast was not measured.
- The "Replace with a fixed file", "Download collection file", "Delete app", folder import and the Requests-tab buttons were exercised through the API or by looking at the screen, not clicked through in the browser.
- Folder import skips paths that start with `old` or `archive`; folders such as `new collection` and `final collection` are not skipped, so choose the folder you want.
- Runs are one app at a time. 100+ apps with several requests each can take many minutes. A single app is stopped after 120 s by default.
- The built-in SQLite module of Node 22/23 is marked experimental by Node. It works, but a future Node release may change it.
- No scheduler, no notifications, no raw JSON editor, no login (local only), by design.
- Response bodies are stored for the last 30 runs and can contain personal data.

## Open decisions

- Whether to add parallel runs (for example 3 apps at once, limited per host).
- Whether to add a "safe set per app" approval step that must be accepted before an app runs.
- Whether the backend team can add one allowed monitoring User-Agent, or a test token for device-only endpoints.
