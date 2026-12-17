# Changelog

## 0.1.1 (2026-12-17)

- Script engine upgraded: `postman-runtime` 7.57.0 and `postman-collection` 5.3.1 are forced in `package.json` (`overrides`). Newman 6.2.3 alone could not run the 39 collections whose scripts use Web Crypto (`crypto.subtle`, top-level `await`). CryptoJS signing collections work on both.
- New regression test for Web Crypto and CryptoJS signing through the whole portal.
- Offline compatibility check of 10 real signed collections and HMAC signature check (see `qa/QA-0.1.1.md`).

## 0.1.0 (2026-12-17)

First version.

- Import Postman collections (v2.x JSON) from a folder or one file at a time. Same name again = replace the collection, keep the settings.
- Per-app settings: base URL, production-only switch, User-Agent, request timeout, variable overrides, per-request on/off and expected status, "ready" flag.
- Safe defaults: DELETE/PUT/PATCH, requests that look paid or single-use, device-token requests and localhost requests are off until turned on.
- Run all ready, selected or one app, one after another. Cancel. Hard time limit per app (the app's process is killed).
- Results per request in collection order with reason, probable cause, assertions and a masked response. App statuses: Working, Partly working, Not working, Not checked.
- Shared-server banner when several apps fail on the same host.
- Collections and settings encrypted at rest. Secret values masked in screens, URLs and stored responses.
- Local-only server with host, origin and header checks. Docker image and compose file (port published on 127.0.0.1, non-root user, data volume).
