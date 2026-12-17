# QA report 0.1.1 (2026-12-17)

Focus: do the collections that sign their requests with scripts run in the checker?

## Script patterns in the 108 collection files in the sample folder

Only 6 distinct patterns exist (105 files have scripts). No file uses `require`, `pm.sendRequest` or external script packages.

| Pattern | Collections | Runs in Newman 6.2.3 as shipped | Runs with the engine pinned in 0.1.1 |
|---|---|---|---|
| CryptoJS HMAC signing (with or without variable chaining) | about 64 | Yes | Yes |
| Web Crypto (`crypto.subtle`, ECDSA, JWK keys, top-level `await`) | 39 | **No**: the script does not even parse | Yes, scripts execute |
| Variable chaining only | 2 | Yes | Yes |
| CryptoJS + `setNextRequest` + `setTimeout` | 1 | Yes (no error, 3 of 10 requests sent) | Yes (same) |

Cause: Newman 6.2.3 (the latest release) bundles script engine 4.7.1, which has no `crypto.subtle`, no `TextEncoder` and no top-level `await`. Version 0.1.1 pins `postman-runtime` 7.57.0 and `postman-collection` 5.3.1 (`overrides` in `package.json`), which brings script engine 6.9.0.

## What was tested

- Script feature scan of all collection files (names of features only).
- 10 real collections run offline against a local mock server, every request URL rewritten to the mock, with a guard that aborts if any URL is not the mock. Nothing was sent to your real apps.
  - Old engine: the 2 Web Crypto collections fail with parse errors; the other 8 run.
  - New engine: all 10 run. The two Web Crypto collections now stop at an application-level message ("No enrolled device. Run 0a Challenge then 0b Enroll test device first."), which needs the real server. The PlayIntegrity collection stops at "Run 1. Attest first", which needs a real device.
- HMAC check: `AI_Grammar_Check_AGC00323` run with test key values; the `Authorization: HMAC-SHA256 keyId:timestamp:nonce:signature` header from the script was recomputed with Node's own crypto. 6 of 6 requests matched, on both engines.
- Engine probes (tiny scripts): top-level `await`, `crypto.subtle`, `TextEncoder`, `atob`/`btoa`, CryptoJS.
- Regression test added: a script that uses `TextEncoder`, `crypto.subtle.digest` with `await`, and CryptoJS HMAC runs through the whole portal; the header values are compared with Node's crypto. The old engine fails this kind of script (shown by the probe above; the new test itself was not run on the old engine).
- Full test suite on the new engine: 15 tests, 14 pass, 1 skipped when no sample folder is set (all pass with it set).
- Docker image rebuilt; engine versions checked inside it.

## Production check of three CryptoJS-signed collections (approved by the user)

Run through the portal on the real server, GET requests only (every other request switched off), using the keys stored in the collections:

| Collection | Requests run | Result |
|---|---|---|
| Ringtones & Wallpapers (RWF00463) | 10 GETs: categories, assets lists, asset detail, 2 negative tests (400, 404) | 10 passed, all with the collection's own checks. Variable chaining worked (asset detail used an id set by an earlier request). |
| Invitation Card Maker (Endpoints) | 2 GETs: categories, cards | 2 passed (status check only; the cards reply is 30 characters, probably an empty list, so this check proves little) |
| Test AI OpenAI Proxy | 1 GET: list models | 1 passed |

13 requests, 13 passed, 0.13 to 1.4 seconds each. So the servers accept the HMAC signatures that Newman produces, and the portal's default checks and masking work on real responses.

## Not tested

- **Only 3 of about 64 CryptoJS collections were sent to the real server, and only their GETs.** The rest, and all POST requests, were not run.
- **ECDSA/JWK signatures are not verified.** The scripts execute, but no one has checked the signatures they produce. They need the real server's enrollment step (challenge, then enroll a test device), which creates data on that server, so it needs your decision first.
- **Device attestation** (Play Integrity, Firebase, Turnstile) cannot be done from a server.
- The pinned runtime and collection library are newer than what Newman 6.2.3 was released with. The checker's own tests pass on it, but this combination is not an officially supported one by Postman. Re-run `npm test` and the offline script test before changing these versions.
- The CryptoJS global prints a deprecation notice in the newer engine ("Use global crypto object instead"). It still works today; Postman may remove it later, and then about 64 collections would need the script changed.

## Open decisions

- Which collections to try against production with their real keys (the simple CryptoJS ones whose first requests are free GETs are the safest start).
- Whether to run the enrollment step of the Web Crypto collections on the real servers, knowing it creates a test device record.
