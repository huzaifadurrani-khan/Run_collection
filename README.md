# API Checker

A small tool you run on your own computer. You import your Postman collections (one per app), set each app's production address once, and press **Run**. It runs the collections one after another and shows which apps are working, which are partly working and which are not, with the response of every request.

Each person runs their own copy. There is no shared server and no login: the tool only listens on your own computer (`127.0.0.1`).

## Start it

You need either Node.js 22.13 or newer, or Docker.

**With Node.js**

```powershell
npm install
npm start
```

Then open http://localhost:3000.

**With Docker**

```powershell
docker compose up -d --build
```

Then open http://localhost:3000. Your data is kept in a Docker volume called `api-checker-data`. To use another port, copy `example.env` to `.env`, change `PORT`, and keep the same number in your browser address.

## How to use it

1. **Import.** Press **Import folder** and choose the folder with your `*.postman_collection.json` files, or **Import files** for one new app. Importing a file with the same collection name again replaces the collection but keeps your settings.
2. **Configure each app** (open it, then the **Configure** tab):
   - Set the **Base URL** if the collection has one (it replaces the collection variable that holds it).
   - Leave **Production only** on to skip requests that point at localhost.
   - Fill in any empty variables (tokens, keys). Secret values are never shown again after saving.
   - Press **Save and mark ready**. Or select several apps on the main page and press **Mark selected ready**.
3. **Run.** **Run all ready** runs every ready app, **Run selected** runs the ones you ticked, **Run this app** runs one. Apps run one after another. **Cancel run** stops it.
4. **Read the results.** The main page shows each app as Working, Partly working, Not working or Not checked. Open an app to see every request in collection order, why it failed, and the response.
5. **Fix problems.** Turn requests off in the **Requests** tab (outdated ones, for example), set an expected status for a request, change variables, download the collection file, fix it and use **Replace with a fixed file**, or delete the app and import a good file.

## What gets run by default

Some requests are **off by default**. You can turn any of them on in the Requests tab.

| Off by default | Why |
|---|---|
| DELETE, PUT, PATCH | They change or delete data |
| Names or paths containing generate, redeem, purchase, payment, checkout, billing, delete, remove, cancel, unsubscribe, withdraw, or "N credits" | They may cost money, use a single-use code or change data |
| Requests with an `x-firebase-token`, `x-turnstile-token`, integrity or attestation header | They need a token only a real device or browser can create |
| Requests pointing at localhost while **Production only** is on | They cannot work from here |

This is a guess from names and methods, not proof. Read the list for each app before you press Run.

## How a request is judged

- If the request has its own test scripts, those decide.
- Otherwise the status must be 2xx or 3xx. If the request name says it is a negative test (for example it contains a code like `(401)`, or "invalid" or "error"), the status must match that instead. A bad-input test answered with 401/403 counts as failed, because that usually means broken credentials.
- You can set an expected status for any request (`200`, `201,204`, `4xx`).
- Failures are labelled with what was seen (network, timeout, 5xx, rejected credentials, wrong status, failed check, script error, missing variable) and a guess of who is at fault. It is only a guess.

An app is **Working** when everything that ran passed, **Partly working** when some failed, **Not working** when everything that ran failed, and **Not checked** when nothing ran. An app is never shown as working if no request was checked.

If several apps fail on the same server in one run, a banner on the main page says so.

## Settings

Copy `example.env` to `.env` to change them. Every line is optional.

| Name | Default | Meaning |
|---|---|---|
| `HOST` | `127.0.0.1` | Address to listen on. Keep it. Docker sets `0.0.0.0` inside the container only and publishes the port on `127.0.0.1` |
| `PORT` | `3000` | Port |
| `DATA_DIR` | `./data` | Database and generated encryption key |
| `PORTAL_SECRET_KEY` | empty | 64 hex characters. Empty means a key is generated into `DATA_DIR/secret.key` on first start |
| `RUN_APP_DEADLINE_MS` | `120000` | Hard limit for one app's whole run. After that its process is killed |
| `KEEP_RUNS` | `30` | Past runs kept; older ones are deleted when a run ends |

Every outgoing request also has its own timeout (15 seconds by default, set per app in Configure).

## Safety notes

- **Collections run code.** Postman collections contain scripts, and they run on your computer (or in the container) with their stored secrets. Only import collections you trust. Docker keeps them away from the rest of your files.
- **Secrets.** Imported collections and your settings are stored encrypted (AES-256-GCM). Secret-looking variables are masked in the screen, in stored URLs and in stored responses. Masking is based on names and values, so it is good but not perfect: do not share the `data` folder or its key.
- **Responses are stored** (up to 16 KB each) so you can read them. They can contain personal data. Only the last `KEEP_RUNS` runs are kept.
- **Only your own browser tab can drive it.** The server rejects other host names, other websites and requests without its header.
- The checker sends real requests to your real apps. Check the default list above before running.

## Tests

```powershell
npm test
```

This runs unit tests and an end-to-end test against a small local mock server (nothing leaves your computer). To also check that every file in a folder of collections parses, set `SAMPLE_COLLECTIONS_DIR` to that folder first. That test is skipped when the variable is not set.

## Known limits

See `qa/QA-0.1.0.md` and `qa/QA-0.1.1.md` for what was tested and what was not. In short:

- Signing scripts (CryptoJS HMAC and Web Crypto) run in the checker, but no signed request has been sent to a real server yet, so it is not known whether the servers accept them.
- Requests that need a device token cannot be tested from here.
- Runs are one app at a time.
- The script engine versions in `package.json` (`overrides`) are deliberate: Newman 6.2.3 alone cannot run Web Crypto scripts. Run `npm test` after changing them.
