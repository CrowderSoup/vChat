# vChat HTTP contract

> Addresses: old references to `vchat.crowdersoup.com` / `chat.crowdersoup.com` below are the reference
> deployment; the moved addresses and old/new host routing are in `ADDRESSES.md`.

Source of truth for this document is the Django code in `server/` (branch `blood`) and the clients in
`core/` and `app/`. Nothing in `server/` was changed. Routes and counts below were obtained by running
Django's own URL resolver (`django.urls.get_resolver().url_patterns`, recursively) with
`DJANGO_SETTINGS_MODULE=config.settings`:

```text
TOTAL 119
  26 /api/* routes (devices 4, push 3, mls 16, releases 1, blobs 2)
  28 non-admin page/alias routes: _local_blobs 1, healthz 1, / 1, login/ 1, logout/ 1,
                                 accounts/* 17, link 1, app 1, app/latest.apk 1,
                                 app/latest/<platform> 1, dl/<token>/ 1, dl/<token>/<filename> 1
  65 /admin/* routes
```

The full 119-pattern table is in [Appendix A](#appendix-a--django-url-resolver-output). Two patterns are
duplicates because earlier patterns shadow later ones: `accounts/login/` matches the `RedirectView` at
`server/config/urls.py:46` before allauth's own `accounts/login/` at `server/config/urls.py:47`; that
second `account_login` entry is reachable only by name reversal, not by URL. Counts in this document use
all 119 resolved patterns, so the appendix can be diffed against Django's resolver.

## Global behaviour

### Middleware and headers

Order (`server/config/settings.py:66-81`): `SecurityMiddleware`, `WebOriginMiddleware`,
`WhiteNoiseMiddleware`, `SessionMiddleware`, `CommonMiddleware`, `CsrfViewMiddleware`,
`AuthenticationMiddleware`, `observability.UserMiddleware`, `MessageMiddleware`,
`XFrameOptionsMiddleware`, allauth `AccountMiddleware`, `ProfileMiddleware` (last).

* `SecurityMiddleware` adds `X-Content-Type-Options: nosniff`, `Referrer-Policy:
  strict-origin-when-cross-origin`, `Cross-Origin-Opener-Policy: same-origin`, and in non-DEBUG
  `Strict-Transport-Security: max-age=31536000` (`server/config/settings.py:33-39`).
  Non-DEBUG also sets `SECURE_SSL_REDIRECT=True` (301/302 to HTTPS via `X-Forwarded-Proto`).
* `XFrameOptionsMiddleware` adds `X-Frame-Options: DENY`.
* `JsonResponse` responses have `Content-Type: application/json`, and Django's default JSON encoding
  uses spaces after `:` and `,` (e.g. `{"error": "unauthorized"}`). `StreamingHttpResponse` for
  `/api/events` has `Content-Type: text/event-stream`, `Cache-Control: no-cache`,
  `X-Accel-Buffering: no` (`server/apps/mls/views.py:610-621`). Error responses produced by
  `require_POST`/`require_GET`/`require_http_methods` have an `Allow` header and an HTML/empty Django
  default body. Unmatched routes return Django's HTML 404; exceptions return Django's HTML 500.
* ASGI special cases in production (`server/config/asgi.py:15-30`): exact path `/healthz` is answered
  before Django for **any HTTP method** with status 200, header `content-type: text/plain`, body `ok`,
  and **none** of the Django security headers. (`server/config/urls.py:8-9,43` has the same view as the
  Django route, which is what tests see through the test client; through that path the usual security
  headers apply.)
* Static files (`/static/...`) are served by WhiteNoise (`server/config/settings.py:170-178`). In DEBUG
  finders serve `server/static/`; in production `collectstatic` hashes filenames into `staticfiles/` and
  templates use `{% static %}` (`server/templates/base.html:7-11`). `favicon.ico` is not present.
* `ALLOWED_HOSTS` defaults to `localhost,127.0.0.1`; production env is
  `vchat.crowdersoup.com,localhost,127.0.0.1` (`server/config/deploy.yml:44`).

### CORS

Implemented by `WebOriginMiddleware` (`server/config/cors.py:10-34`) for paths starting with
`/api/` or `/_local_blobs/` only.

* `Origin` must be present and **exactly equal** to `WEB_ORIGIN` (production
  `https://chat.crowdersoup.com`, `server/config/deploy.yml:48`; DEBUG default
  `http://localhost:5175`, `server/config/settings.py:184`).
* For an allowed `OPTIONS` request that has `Access-Control-Request-Method`, the middleware returns
  **204** directly with `Access-Control-Allow-Methods: GET, POST, PUT`,
  `Access-Control-Allow-Headers: Authorization, Content-Type`, `Access-Control-Max-Age: 7200`,
  `Access-Control-Allow-Origin: <WEB_ORIGIN>`, `Vary: Origin`, and no `Access-Control-Allow-Credentials`.
  The 204 has `Content-Type: text/html; charset=utf-8` (empty `HttpResponse` default) and normal
  SecurityMiddleware/clickjacking headers.
* Every response on those paths gets `Vary: Origin` (appended to any existing `Vary` with `", "`).
* If allowed, every response (including 400/401/404/405) gets `Access-Control-Allow-Origin: <WEB_ORIGIN>`.
  No `Allow-Credentials` header is ever sent. Pages outside those prefixes get no CORS headers and no
  added `Vary`.
* Preflight for methods other than GET/POST/PUT gets no allow headers (the browser blocks it).

### Cookies, sessions and CSRF

`server/config/settings.py:24-43,128-168`:

* Session cookie production: `__Host-sessionid`, `Secure`, `HttpOnly`, `SameSite=Lax`, path `/`, no
  Domain; DEBUG uses `sessionid` (no Secure). `SESSION_COOKIE_AGE=30 days`; sessions are DB-backed
  (`django_session`) and are created by Pocket ID/admin login and by CSRF-independent `link`/`app`
  pages only after login. `logout` flushes the session; `login_required` redirects to
  `/login/?next=<path>` (302). Session cookie is not accepted by `/api/*` bearer routes.
* CSRF cookie production: `__Host-csrftoken`, `SameSite=Lax`, `Secure` (DEBUG `csrftoken`, not Secure;
  not HttpOnly). CSRF secret is signed with `SECRET_KEY`; templates with forms emit
  `{% csrf_token %}` (login, link, allauth logout/signup forms).
* All device API POST routes are `@csrf_exempt`; sessions never authenticate `/api/*`
  (`server/apps/devices/auth.py:39-52`, test `server/tests/test_device_login.py:90-91`). Web form
  POSTs (`/logout/`, `/link`, `/admin/*` mutations, allauth logout/signup/approve) require CSRF.
* Allauth OIDC uses the Django session for OIDC `state`/PKCE/id_token data; OIDC callback is a GET.
  Backchannel logout is `csrf_exempt` and `never_cache` (`allauth/socialaccount/providers/openid_connect/views.py:212-233`).

### Device authentication (`server/apps/devices/auth.py:13-53`)

Header `Authorization: Bearer <token>`. Scheme is compared case-insensitively; token must start with
`vct_` exactly. The server hashes the trimmed token with SHA-256 hex and looks up
`Device.token_hash` with `revoked_at IS NULL` and `user.is_active=1`. A missing/unknown/revoked/idle
device returns **401** `{"error": "unauthorized"}` (no `WWW-Authenticate`). If the device's
`idle_hours` is set and `now - (last_seen_at or created_at) > idle_hours`, `device_from_request`
calls `device.revoke()` (sets `revoked_at`, clears `fcm_token`, updates delivery waiting lists via
the signal) and returns 401. Otherwise it updates `last_seen_at` at most once per 5 minutes
(`SEEN_EVERY`). `device_required` sets `request.user = device.user`; the same token lookup happens for
`/api/events` via `sync_to_async`.

### Error shapes and method/job order

* `apps.mls.views.api` catches `BadRequest` and returns 400 `{"error": "<message>"}`
  (`server/apps/mls/views.py:56-103`).
* Other JSON errors are direct `JsonResponse({"error": "..."}, status=...)`; exact strings are in the
  route sections and in the appendix.
* Decorator order matters for 401 vs 405: `@csrf_exempt @require_POST @device_required` checks the
  method first, so e.g. `GET /api/devices/current/sign-out` returns 405 without auth, while
  `GET /api/me` (also `@require_http_methods(["GET"]) @device_required`) returns 405 on POST without auth.
  `GET /api/sync` and `GET /api/users/<handle>` return 405 for non-GET before auth. `key_packages` has no
  method decorator: it authenticates first, then returns manual 405 `{"error": "method not allowed"}`
  for methods other than GET/POST. `events` has no method check (clients use GET).

## 1. Device sign-in, accounts and operator sign-in

### `POST /api/login/start` — `apps.devices.views.login_start` (`server/apps/devices/views.py:45-91`)

* **Auth**: none, CSRF exempt. Called by the Android/desktop app (`app/src-tauri/src/api.rs:112-124`),
  the browser worker (`app/ui/src/web/worker.ts:135-151`), the CLI/test flow, and web tests.
* **Input**: JSON object; malformed JSON/array -> `{}` (`_json`, views.py:21-26).
  `name`: any value coerced with `str(... or "")`, stripped, truncated to 80 chars, default `"Phone"`.
  `platform`: string required and must be one of `android, ios, macos, linux, cli, web`; otherwise 400
  `{"error": "invalid_platform"}`. `remember`: for `platform == "web"`, `remember is False`
  (JSON `false` exactly) sets `idle_hours=24` (`WEB_FORGET_HOURS`); otherwise web sets
  `idle_hours=336` (`WEB_IDLE_HOURS`); non-web sets `idle_hours=null`
  (`server/apps/devices/models.py:50-63`; `server/apps/devices/views.py:58-60`).
* **Limits/side effects**: deletes `DeviceLogin` rows expired more than 1 day ago; if count of pending,
  unexpired logins is already >= 50 returns **429** `{"error": "slow_down"}` (count is not locked: race
  can exceed 50). Generates `device_code = token_urlsafe(32)`, stores only its SHA-256 hex
  (`hash_secret`), generates an 8-character user code from `BCDFGHJKLMNPQRSTVWXZ23456789` formatted
  `XXXX-XXXX` (retries up to 5 times on collision; unique constraint still enforces), sets
  `expires_at = now + DEVICE_LOGIN_TTL_SECONDS` (default 600), inserts row. `PUBLIC_URL` (production
  `https://vchat.crowdersoup.com`) is used for links.
* **Success**: 200 JSON with keys in this order:
  `{"device_code": <plaintext random>, "user_code": "XXXX-XXXX", "verification_uri": "<PUBLIC_URL>/link",
  "verification_uri_complete": "<PUBLIC_URL>/link?code=<user_code>", "interval": <int, default 3>,
  "expires_in": <int, default 600>}`. Plaintext `device_code` is returned only here; only its hash is
  stored. No cookies.

### `POST /api/login/poll` — `apps.devices.views.login_poll` (`server/apps/devices/views.py:94-125`)

* **Auth**: none, CSRF exempt. Called by app (`app/src-tauri/src/api.rs:126-138`), browser worker
  (`app/ui/src/web/worker.ts:153-196`), tests.
* **Input**: JSON with `device_code` string. Missing/empty -> 400 `{"error": "invalid_request"}`.
  Malformed JSON -> `{}` -> 400.
* **Behaviour**: atomic transaction with `select_for_update` on the `DeviceLogin` row matched by
  `device_code_hash = sha256(device_code)`.
  * not found or status `consumed` -> 200 `{"status": "expired"}`
  * status `denied` -> 200 `{"status": "denied"}`
  * `expires_at <= now` -> 200 `{"status": "expired"}` (even if approved but not yet polled)
  * status `pending` -> 200 `{"status": "pending"}`
  * status `approved` -> creates `Device` with `user=login.approved_by`, copied `name`, `platform`,
    `idle_hours`, generates a new `vct_` + `token_urlsafe(32)` token, stores only its SHA-256 hex,
    sets `login.device` (OneToOne) and status `consumed`; returns 200:
    `{"status": "approved", "token": "<plaintext token>", "device": {"id": "<uuid>", "name": "...",
    "platform": "...", "created_at": "<iso8601>"}, "user": {"handle": "<username>", "display_name":
    "<first_name or username>"}}`. Token is handed out once; subsequent polls return
    `{"status": "expired"}`. No cookies.

### `GET /api/me` — `apps.devices.views.me` (`server/apps/devices/views.py:128-131`)

* **Auth**: device bearer; GET only (`require_http_methods(["GET"])` outer, so non-GET is 405 before auth).
* **Input**: none.
* **Success**: 200 `{"user": {"handle": <username>, "display_name": <first_name or username>},
  "device": {"id": "<uuid>", "name": "...", "platform": "...", "created_at": "<iso>"}}`.
* **Errors**: 401 `{"error": "unauthorized"}`. Called by core `Api::me` (`core/crates/vchat-core/src/api.rs:147-149`),
  app (`app/src-tauri/src/api.rs:140-155`), browser worker refresh (`worker.ts:127-133`), tests.

### `POST /api/devices/current/sign-out` — `apps.devices.views.sign_out` (`server/apps/devices/views.py:134-140`)

* **Auth**: device bearer; POST only (non-POST 405 before auth); CSRF exempt.
* **Input**: ignored (JSON/body not parsed). Called by core? Not in core; app
  (`app/src-tauri/src/api.rs:217-225`), browser worker (`worker.ts:198-203`), tests.
* **Behaviour**: calls `device.revoke()`: sets `revoked_at=now`, `fcm_token=""`, saves, sends
  `device_revoked` signal which updates Delivery waiting records (`server/apps/devices/models.py:104-109`,
  `server/apps/mls/delivery.py:115-119`). Does **not** delete `GroupMember` rows or envelopes.
* **Success**: 200 `{"status": "signed_out"}`. Subsequent bearer requests 401.
* **Errors**: 401 `{"error": "unauthorized"}`.

### `GET/POST /link` — `apps.devices.views.link` (`server/apps/devices/views.py:146-173`)

* **Auth**: `login_required` (session cookie from Pocket ID/admin). Called by people in a browser
  approving a code; links from phone QR `verification_uri_complete`; `approve_device_login` command is
  the server-side alternative (`server/apps/devices/management/commands/approve_device_login.py:26-40`).
* **Input**: query `code` and/or form `code`; `normalize_user_code` upper-cases, strips non-alnum,
  requires exactly 8 alnum chars and formats `XXXX-XXXX`, else `""`
  (`server/apps/devices/models.py:45-47`). GET with no code shows the form. GET with a code looks up
  `DeviceLogin.user_code`; if missing, expired or not `pending`, shows error
  `"That code didn't work. It may have expired: start again on the device."` and form. GET with
  non-empty invalid code shows `"Codes look like KXQF-7M2P."`.
* **POST**: form fields `code`, `decision`; CSRF required (`templates/devices/link.html:9-15`).
  Within `transaction.atomic` locks the login (`select_for_update`) and rechecks
  `pending and not expired` (`views.py:160-170`). If still valid: `decision == "approve"` sets
  `status=approved, approved_by=request.user`; any other decision (including missing/typo) sets
  `status=denied`; saves `status, approved_by`. Renders `devices/link_done.html`:
  * approved/consumed branch: `"<name> is signed in."`, heading `"Go back to vChat"`, and text
    distinguishing `platform == "web"` (`"Your browser finishes on its own. Then open vChat on your
    phone: it asks about the new device, and adds it to your chats."`) from others
    (`"Switch back to the app on your {{ noun }}. It finishes on its own."`), noun mapping Android/iOS
    -> `phone`, web -> `browser`, else `computer` (`models.py:132-134`).
  * else: `"You didn't approve <name>."` etc.
  * If the code expired or was consumed between initial check and lock, renders the done page without
    updating (the template may show "didn't approve").
* **Headers/cookies**: HTML responses; session cookie; CSRF cookie/token only if template emits token
  (yes form has `{% csrf_token %}`). GET `/link` returns 200; unauthenticated GET/POST on `/link`
  returns 302 to `/login/?next=/link...` (because `login_required` outer decorator).
* **Errors**: 404? none; invalid code is 200 with error text; CSRF failure 403 HTML; unauthenticated
  302.

### `GET /login/` — `apps.accounts.views.login` (`server/apps/accounts/views.py:9-19`)

* **Auth**: none; if already authenticated -> 302 `LOGIN_REDIRECT_URL` (`/`, `server/config/settings.py:129`)
  (does not preserve `next`). Called by people/redirects from `/accounts/login/`, `login_required`,
  allauth templates.
* **Input**: optional `next` query; accepted only if `url_has_allowed_host_and_scheme(next, allowed_hosts={request.get_host()})`,
  otherwise dropped. `start_url = reverse("openid_connect_login", kwargs={"provider_id": "pocketid"})`
  = `/accounts/oidc/pocketid/login/`; appends `?next=...` if kept.
* **Response**: GET/HEAD (no method restriction; unsafe POST requires CSRF and still just renders)
  200 HTML from `templates/accounts/login.html`; form POSTs to `start_url` with CSRF token when
  `SOCIALACCOUNT_PROVIDERS["openid_connect"]["APPS"]` nonempty (i.e. `POCKET_ID_URL`, `POCKET_ID_CLIENT_ID`,
  `POCKET_ID_CLIENT_SECRET` all set, `server/config/settings.py:146-162`). Otherwise page says sign-in
  isn't set up and links `/admin/login/?next=/link`. Default DEBUG has no Pocket ID config.

### `POST /logout/` — `apps.accounts.views.logout` (`server/apps/accounts/views.py:22-25`)

* **Auth**: none strictly required (logout of anonymous is no-op); POST only (`require_POST`); CSRF
  required; called by web UI/tests? No link in templates; allauth has its own logout at
  `/accounts/logout/`.
* **Response**: 302 `LOGOUT_REDIRECT_URL` = `/login/`; flushes session. Non-POST 405 with `Allow: POST`.

### Allauth routes under `/accounts/` (`server/config/urls.py:46-47`; versions in `server/uv.lock`)

Allauth is configured `SOCIALACCOUNT_ONLY=True`, `SOCIALACCOUNT_AUTO_SIGNUP=True`,
`ACCOUNT_EMAIL_VERIFICATION="none"`, `ACCOUNT_UNIQUE_EMAIL=False`, `SOCIALACCOUNT_STORE_TOKENS=False`
(`server/config/settings.py:132-162`). Only the routes below resolve; because SOCIALACCOUNT_ONLY is
true, allauth's email/password/signup routes are not registered.

* `GET /accounts/login/` (**#6**, RedirectView permanent=False): 302 to `/login/` with the original
  query string preserved (`RedirectView.as_view(url="/login/", query_string=True)`).
  `GET /accounts/login/` (**#7**, `account_login`, shadowed/unreachable by URL).
* `GET/POST /accounts/logout/` (**#8**, `account_logout`): allauth LogoutView; GET renders its
  confirmation template, POST logs out and redirects `/login/` (CSRF required; `ACCOUNT_LOGOUT_ON_GET=False`).
  Not linked by vChat templates (`/logout/` is the app's own view).
* `GET /accounts/inactive/` (**#9**): renders allauth `account/account_inactive.html` through
  `templates/allauth/layouts/base.html` (HTTP 200); no auth.
* `GET /accounts/3rdparty/login/cancelled/` (**#10**): 200 `templates/socialaccount/login_cancelled.html`
  ("Sign-in cancelled", link `/login/`). Used by allauth on provider cancellation.
* `GET /accounts/3rdparty/login/error/` (**#11**): 200
  `templates/socialaccount/authentication_error.html` ("That didn't work", link `/login/`). Used by
  allauth on OIDC errors.
* `GET/POST /accounts/3rdparty/signup/` (**#12**, `socialaccount_signup`): allauth social signup flow;
  auto-signup normally bypasses it; session/CSRF applicable; standard allauth template through base.
* `GET/POST /accounts/3rdparty/` (**#13**, `socialaccount_connections`): allauth connections view,
  login required (session); standard allauth page; POST disconnect/disconnect actions require CSRF.
* Legacy 301 redirects (`allauth/urls.py:40-64`, permanent=True):
  * `GET /accounts/social/login/cancelled/` (#14) -> 301 `/accounts/3rdparty/login/cancelled/`
  * `GET /accounts/social/login/error/` (#15) -> 301 `/accounts/3rdparty/login/error/`
  * `GET /accounts/social/signup/` (#16) -> 301 `/accounts/3rdparty/signup/`
  * `GET /accounts/social/connections/` (#17) -> 301 `/accounts/3rdparty/`
* `GET/POST /accounts/oidc/<provider_id>/login/` (**#18**, `openid_connect_login`): `provider_id`
  is `[^/]+`. If no `SocialApp` for that provider -> 404. `pocketid` is configured via settings
  `APPS` (not a DB app row by default). Redirects (302) to Pocket ID authorization endpoint discovered
  from `POCKET_ID_URL` OpenID configuration (`POCKET_ID_URL=https://id.crowdersoup.com`,
  `server/config/deploy.yml:53`); OAuth2 Authorization Code + PKCE S256 (`settings.py:148`), scope
  `openid profile email`, state/nonce/PKCE verifier stored in Django session; callback URL is
  `PUBLIC_URL + /accounts/oidc/pocketid/login/callback/`. Called by `/login/` form POST.
* `GET /accounts/oidc/<provider_id>/login/callback/` (**#19**, `openid_connect_callback`): Pocket ID
  returns `code`/`state` (GET); validates state, exchanges token at token endpoint, fetches userinfo
  and verifies/decodes id_token; creates/updates `SocialAccount` (provider `openid_connect`, uid =
  `sub`) and `User` via `SocialAccountAdapter.populate_user` / `pre_social_login`
  (`server/apps/accounts/adapters.py:17-46`): username = trimmed `preferred_username` (max 150) or
  `pocketid-<uid>`; syncs email/first_name/last_name (max 150 each) on every login. Logs user in
  (session rotates), redirects to safe `next` or `/`. Failures go to allauth error/cancelled pages
  (302 or rendered pages); CSRF not required for GET callback; state bound to session.
* `POST /accounts/oidc/<provider_id>/logout/` (**#20**, `openid_connect_logout`): POST only (405 for
  GET); CSRF applies; logs out locally and, if discovery has `end_session_endpoint`, redirects there
  with client_id, `post_logout_redirect_uri=<PUBLIC_URL>/accounts/oidc/<provider>/logout/callback/`,
  state and `id_token_hint` when stored; otherwise 302 `/login/`. Provider missing -> 404.
* `GET /accounts/oidc/<provider_id>/logout/callback/` (**#21**): 302 to stashed `next` or `/login/`.
* `POST /accounts/oidc/<provider_id>/logout/backchannel/` (**#22**): `csrf_exempt`, `never_cache`;
  with `allauth.usersessions` not in `INSTALLED_APPS`, `USERSESSIONS_ENABLED` is false and the view
  returns **400** `{"error": "invalid_request", "error_description": "Improperly configured:
  \`allauth.usersessions\` must be enabled."}` (and 404 if provider missing). Not used by vChat.

## 2. MLS delivery service

Common to all routes in this section (`server/apps/mls/views.py`): all MLS blobs are base64 strings
decoded with `base64.b64decode(value, validate=True)` and required non-empty, bounded as noted; group
ids are raw bytes base64, canonicalized with standard base64 on output/input. Requests are JSON
objects; `api` wrapper returns 400 `{"error": "..."}` for `BadRequest`, including invalid JSON
(`"invalid JSON"`), non-object (`"expected an object"`), missing fields (`"<field> is required"`), bad
base64 (`"<field> isn't base64"`), oversize (`"<field> is too big"`), negative/bool/non-int
(`"<field> must be a non-negative integer"`). `_json` at `views.py:60-67`, `_bytes` 70-79, `_int`
86-89.

### `POST /api/devices/current/mls` — register signature key (`views.py:138-153`)

* **Auth**: device bearer; POST; CSRF exempt; JSON wrapper.
* **Input**: `{"signature_key": "<base64>"}`; decoded length must be exactly 65 and first byte `0x04`
  (uncompressed P-256 point) else 400 `{"error": "signature_key must be an uncompressed P-256 point"}`.
  `_bytes` limit 65 also gives "signature_key is too big/required/isn't base64".
* **Behaviour**: if device already has a key: identical bytes -> 200; different -> 409
  `{"error": "this device already has a different key"}`. If unset, updates `signature_key`.
* **Success**: 200 `{"status": "ok"}`. Called by core registration (`client.rs:408-420`,
  `api.rs:151-158`), app/wasm on first open.

### `GET/POST /api/keypackages` — list/upload key packages (`views.py:160-196`)

* **Auth**: device bearer; CSRF exempt. Any method besides GET/POST: after auth 405
  `{"error": "method not allowed"}`.
* **GET**: 200 `{"available": <count of last_resort=false packages>}`. Called by core
  `key_package_count` in `top_up_key_packages` (`client.rs:422-432`, `api.rs:168-170`).
* **POST**: requires `device.signature_key` set, else 409
  `{"error": "register the device's signature key first"}`. Input JSON:
  * `key_packages`: list (missing/null -> `[]`), must be list and len <= 100 (`MAX_UPLOAD`) else 400
    `"key_packages: up to 100"`; each base64 decoded non-empty <= 16 KiB (`MAX_KEY_PACKAGE`) else 400.
  * `last_resort`: optional base64 string non-empty <= 16 KiB; if provided deletes any existing
    `last_resort=true` package for device and inserts new one (only one last-resort row kept).
  * Transaction: `room = max(200 - available, 0)` (`MAX_STORED=200`), inserts `raw[:room]` (extra
    packages silently dropped) with `last_resort=false`; then replaces last_resort; `first = not
    KeyPackage.objects.filter(device=device).exists()` computed before transaction; if first: wakes
    (after commit, via `_wake`) all other non-revoked devices of the user and of any users in
    `Waiting(target=request.user)`, deletes those `Waiting` rows. If `first` and no packages uploaded,
    still wakes/deletes waiters.
  * **Success**: 200 `{"available": <one-time count after upload>}`. Called by core `register()` and
    `top_up_key_packages` (`client.rs:408-432`, `api.rs:160-166`).

### `POST /api/keypackages/claim` — claim one package per target device (`views.py:256-282`)

* **Auth**: device bearer; POST; CSRF exempt; JSON wrapper.
* **Input**: `{"handle": "<username>"}`; lookup active user by case-insensitive username. Missing
  handle is `""` -> 404; non-string handle currently raises 500 (BUGS.md). Unknown user -> 404
  `{"error": "not found"}`.
* **Behaviour**: atomic; for each `_ready_devices(found)` (active, `signature_key` not null, ordered
  `created_at`) excluding the calling device: lock lowest-id `last_resort=false` package with
  `select_for_update`, take bytes and delete; else take `last_resort=true` package without deleting;
  else skip. If none claimed -> 404 `{"error": "not found"}`.
* **Success**: 200 `{"key_packages": [{"device_id": "<uuid>", "key_package": "<base64>"}, ...]}` in
  device `created_at` order. One-time packages are deleted at claim time (even if caller never commits).
  Called by core `invitee()` via `Api::claim_key_packages` (`client.rs:471-500`, `api.rs:196-206`).

### `GET /api/users/<str:handle>` — a person's devices and keys (`views.py:213-253`)

* **Auth**: device bearer; GET only; not wrapped in `api` (no JSON/bad-request wrapper). Called by core
  `Api::user`/`start_dm`/`invitee`/`refresh_own_devices` (`client.rs:211-268,473-500`, `api.rs:172-180`).
* **Input**: path handle; `_user` strips and matches `username__iexact` with active user. Missing user
  -> 404 `{"error": "not found"}`. Found but no ready devices (no active device with signature_key
  registered) -> 404 `{"error": "not installed"}` (core maps body containing `not installed` to
  `NotInstalled`, otherwise `NoSuchUser`).
* **Idle side effect**: if any ready device is `idle` (browser with `idle_hours` exceeded), revokes all
  idle ready devices (sets revoked_at, clears fcm_token, delivery update signal); if none remain -> 404
  `{"error": "not installed"}`.
* **Success**: 200 with keys in order:
  `{"handle": <stored username>, "display_name": <first_name or username>,
  "devices": [{"id": "<uuid>", "signature_key": "<base64>"} ...]}`. If `found.pk == request.user.pk`,
  each device additionally has `"name"`, `"platform"`, `"created_at"` (iso8601), `"last_seen"`
  (`last_seen_at or created_at`, iso8601), `"approved"` (bool, `approved_at is not None`). Other
  people's devices never include these. Called by own devices for approval prompts and by adders for
  keys.

### `POST /api/devices/<uuid:device_id>/revoke` — sign out sibling (`views.py:315-325`)

* **Auth**: device bearer; POST; CSRF exempt (no `api` wrapper).
* **Input**: path UUID (malformed UUID path -> Django 404 HTML). Finds `Device(pk=device_id, user=request.user)`
  excluding current device; none -> 404 `{"error": "not found"}`.
* **Behaviour**: `device.revoke()` (revoked_at, fcm cleared, delivery waiting departure signal).
* **Success**: 200 `{"status": "revoked"}`. Called by core `reject_device`/`revoke_device`
  (`client.rs:384-388`, `api.rs:310-314`), app You/OwnDevices.

### `POST /api/devices/<uuid:device_id>/approve` — approve sibling (`views.py:299-312`)

* **Auth**: device bearer; POST; CSRF exempt.
* **Input**: path UUID. Updates devices with pk/device user/current excluded, `revoked_at IS NULL`,
  `approved_at IS NULL` setting `approved_at=now`. If no row updated and any device with pk/user
  (excluding current) exists -> still returns 200 and calls `_wake([device_id])` even if revoked or
  already approved; if no such device -> 404 `{"error": "not found"}`.
* **Success**: 200 `{"status": "approved"}`. Called by core `approve_device` after adding device to
  chats (`client.rs:366-382`, `api.rs:190-194`).

### `POST /api/users/<str:handle>/wait` — wait for target's install (`views.py:285-296`)

* **Auth**: device bearer; POST; CSRF exempt; no `api` wrapper (body ignored).
* **Input**: path handle; active user lookup `username__iexact`; unknown -> 404
  `{"error": "not found"}`. If target is self, does not create a row.
* **Behaviour**: `Waiting.objects.get_or_create(waiter=request.user, target=found)` (unique pair).
  Called by core when inviting a person with no ready device (`client.rs:650-678,832-834`,
  `api.rs:182-188`).
* **Success**: 202 `{"status": "waiting"}` (always, even repeat).

### `POST /api/groups` — create group (`views.py:336-348`)

* **Auth**: device bearer; POST; CSRF exempt; JSON wrapper.
* **Input**: `group_id` base64; decoded raw length 1..64 bytes (`_group_id`, `views.py:331-333`);
  canonical base64 returned/stored (CharField max 100). Missing/invalid -> 400.
* **Behaviour**: atomic `get_or_create(id=group_id, defaults={created_by: device})`; if not created
  -> 409 `{"error": "group exists"}`. Creates `GroupMember` for creator; Group epoch 0.
* **Success**: 201 `{"group_id": "<canonical base64>", "epoch": 0}`. Called by core `new_group`
  (`client.rs:543-562`, `api.rs:208-211`).

### `POST /api/groups/commit` — MLS commit (`views.py:380-435`)

* **Auth**: device bearer; POST; CSRF exempt; JSON wrapper (only validates when body reaches `_json`?
  wrapper catches `BadRequest`).
* **Input**:
  * `group_id` base64 raw 1..64; `epoch` non-negative int (reject bool/string/float); `commit`
    base64 non-empty <= 256 KiB (`MAX_BLOB`).
  * `add_devices` list of UUID strings (default `[]`; non-list -> 400 `"add_devices and remove_devices
    are lists"`); `remove_devices` list of UUID strings (default `[]`).
  * `welcome` base64 non-empty <= 256 KiB if `add_devices` is truthy; otherwise ignored/validated not.
* **Behaviour** (transaction; locks Group row and checks caller is member):
  * group missing or caller not member -> 404 `{"error": "not found"}` (not in `api` wrapper; direct).
  * epoch mismatch -> 409 `{"error": "stale epoch", "epoch": <current>}`.
  * `added = active (revoked_at IS NULL) devices with pk in add`; if exception or
    `len(added) != len(set(add))` -> 400 `"add_devices are device ids"` / `"unknown device in add_devices"`
    (invalid UUID raises caught -> 400).
  * Existing members (all `Device` rows with membership in group) get a `commit` envelope at **old
    epoch**, excluding sender; added devices get a `welcome` envelope with `epoch = old + 1`; adds
    memberships (`get_or_create`); removes memberships listed in `remove` excluding sender (invalid
    remove -> 400 `"remove_devices are device ids"`), and for removed users calls
    `deliveries.departed(user_id, [group])`; increments `group.epoch` to old+1; schedules wake to
    existing members except sender + added devices after commit.
  * Does not validate that added devices are not already members; duplicate input UUIDs pass the
    set-length check (set dedupes) and yield one welcome.
* **Success**: 200 `{"epoch": <new epoch>}`. Called by core `add_to_group`, `remove_members`,
  `update_keys`, `new_group` (`client.rs:562-630,916-953,1528-1536`, `api.rs:213-216`).

### `POST /api/groups/messages` — application message (`views.py:438-476`)

* **Auth**: device bearer; POST; CSRF exempt; JSON wrapper.
* **Input**: `group_id` raw base64 1..64; `epoch` non-negative int; `data` base64 non-empty <= 256 KiB;
  optional `message_id` string matching fullmatch `[A-Za-z0-9-]{1,64}` else 400 `"message_id is up to
  64 letters, digits and dashes"`.
* **Behaviour** (transaction, locks Group row, caller membership):
  * missing/not member -> 404 `{"error": "not found"}`; epoch != current -> 409
    `{"error": "stale epoch", "epoch": <current>}`.
  * `recipients` = all `Device` rows with membership in group excluding sender (revoked rows are not
    filtered out). If `message_id` present, `deliveries.record(group, message_id, request.user,
    recipients)` creates/gets `Delivery` (waiting on distinct other active users in recipients;
    `reached=False`, `delivered_at=None`; excludes sender's user and revoked devices; no record if no
    others; unique `(group, message_id)`; sender mismatch returns None).
  * Inserts `application` envelope for each recipient with epoch, data, sender; `delivery` linked only
    when recipient's user != sender user. Schedules wake to all recipients after commit.
* **Success**: 200 `{"status": "sent"}`. Called by core `send_payload` (`client.rs:1463-1479`,
  `api.rs:225-233`). Note: server does not dedupe duplicate `message_id` retries; each accepted request
  creates new envelopes.

### `POST /api/groups/leave` — device leaves group (`views.py:359-377`)

* **Auth**: device bearer; POST; CSRF exempt; JSON wrapper.
* **Input**: body JSON object; `group_id` fetched directly, **not** passed through `_group_id` (BUGS.md).
  Missing/non-string returns 200 `{"status": "left"}` on current SQLite/Postgres for non-member/missing
  group rather than 400. Called by core `leave_group` after sending encrypted `chat.leave` message
  (`client.rs:852-869`, `api.rs:218-223`).
* **Behaviour**: transaction locks Group if exists and caller is member. If not member/missing:
  200 `{"status": "left"}` (idempotent). Else deletes caller's `GroupMember`, deletes Envelopes for
  group+recipient=caller, calls `deliveries.departed(request.user.pk, [group.id])`, and if no members
  remain deletes Group (cascades group's envelopes/deliveries via model FKs).
* **Success**: 200 `{"status": "left"}`.

### `GET /api/sync` — fetch envelopes (`views.py:482-510`)

* **Auth**: device bearer; GET only (`require_GET` outer; non-GET 405 before auth); CSRF exempt not needed.
  Called by core `Client::sync_inner` (`client.rs:1615-1636`, `api.rs:316-318`), tests.
* **Input**: query `after` (default `0`); `ValueError` -> 0; negative clamped 0 via `max(int,0)`.
* **Behaviour**: selects up to 100 (`SYNC_PAGE`) Envelopes for recipient=device with `id > after`,
  ordered by `id` ASC, `select_related(sender__user)`. No deletion, no ack; touch `last_seen_at` via auth.
* **Success**: 200 `{"envelopes": [{"id": <int>, "group_id": "<canonical base64>", "kind":
  "welcome|commit|application", "epoch": <int>, "sender_handle": "<username or empty string>",
  "sender_device": "<uuid string or empty string>", "data": "<base64>"}, ...]}`. Empty list when none.
  A page can be large (up to 100 * 256 KiB decoded / ~35 MB base64). Called for every sync.

### `POST /api/ack` — acknowledge and delete envelopes (`views.py:513-524`)

* **Auth**: device bearer; POST; CSRF exempt; JSON wrapper. Called by core after each sync page
  (`client.rs:1623-1634`, `api.rs:320-322`), tests.
* **Input**: `{"up_to": <non-negative int>}`; missing/bad -> 400.
* **Behaviour**: atomic transaction: `deliveries.acked(device, up_to)` locks Delivery rows for
  envelopes for this device with id <= up_to that have non-null delivery and undelivered, crosses off
  device's user from `waiting` (sets `reached=True`, sets `delivered_at=now` once waiting empty and
  reached; bulk updates; schedules `delivered` SSE to sender's devices after commit); then deletes
  envelopes for recipient=device and id <= up_to.
* **Success**: 200 `{"deleted": <int count of deleted envelopes>}`. Does not touch other devices.

### `POST /api/delivered` — which sent messages reached everyone (`views.py:527-548`)

* **Auth**: device bearer; POST; CSRF exempt; JSON wrapper. Called by core `refresh_delivered` on every
  sync and after SSE `delivered` (`client.rs:1543-1585`, `api.rs:235-242`), app/web.
* **Input**: `{"ids": [...]}` optional default `[]`; must be list len <= 500 (`MAX_DELIVERED_ASK`), each
  string fullmatch `[A-Za-z0-9-]{1,64}`; else 400 `"ids: up to 500 message ids"`.
* **Behaviour**: query `Delivery` with `sender=request.user`, `message_id in ids`,
  `delivered_at IS NOT NULL`, and `group` having a `GroupMember` with `device=request.device`; returns
  sorted unique message ids. No side effects. Membership is current membership (left devices see none).
* **Success**: 200 `{"delivered": ["id", ...]}`.

### `POST /api/typing` — typing signal (`views.py:551-579`)

* **Auth**: device bearer; POST; CSRF exempt; JSON wrapper. Called by app `typing` (`app/src-tauri/src/api.rs:202-215`),
  browser worker (`worker.ts:367-368`), core (`client.rs:1587-1590`, `api.rs:244-248`), CLI.
* **Input**: `{"group_id": "<base64>"}` raw 1..64 bytes; missing/bad -> 400 via `_group_id`.
* **Behaviour**: must be GroupMember of group (regardless revoked? auth active) else 404
  `{"error": "not found"}`. In-process monotonic rate limit per `(device_id, group_id)`: within 3.0 s
  (`TYPING_SECONDS`) returns 200 `{"status": "ok"}` without sending; dict pruned when >1000 entries.
  Otherwise finds other members' devices (`device__revoked_at IS NULL`, excluding caller's user) and
  calls `live.send(device_ids, "typing", {"group_id": canonical_group_id, "handle": username})`; never
  stores an envelope/notice and never sends FCM. Only devices with open `/api/events` receive.
* **Success**: 200 `{"status": "ok"}`.

### `GET /api/events` — server-sent events (`views.py:582-621`)

* **Auth**: device bearer via `sync_to_async(device_from_request)`; invalid/missing/idle/revoked -> 401
  `{"error": "unauthorized"}`. No `@require_GET`; client uses GET with `Accept: text/event-stream`
  (`app/src-tauri/src/live.rs:91-94`; `app/ui/src/web/worker.ts:264`). CORS preflight allowed for
  `GET` if browser sends Origin; response on allowed origin gets ACAO.
* **Response**: status 200, `Content-Type: text/event-stream` (no charset in Django), `Cache-Control:
  no-cache`, `X-Accel-Buffering: no`. Body is an async generator for up to 300 s (`STREAM_SECONDS`),
  heartbeat every 25 s (`HEARTBEAT_SECONDS=25`). Exact frames:
  * immediately on subscribe: `event: wake\ndata: {}\n\n`
  * delivered event: `event: delivered\ndata: {"group_id":"<str>","ids":["..."]}\n\n` (json.dumps with
    `separators=(",", ":")`, default ensure_ascii=True)
  * typing event: `event: typing\ndata: {"group_id":"<group canonical>","handle":"<username>"}\n\n`
  * wake: `event: wake\ndata: {}\n\n`
  * idle heartbeat: `: ping\n\n`
  Events queued per open listener up to `MAX_QUEUED=100` then dropped; wake is a coalesced boolean.
  Event frames order is queued `delivered`/`typing` in arrival order, then wake if set. On disconnect
  or 300 s expiry unsubscribes; client reconnects (Tauri 1 s backoff doubling to 8 s, stops on 401;
  browser `listen` same). Server treats a device as listening for FCM suppression if it has an open
  listener in the single process (`live.is_listening`). Called by app live screen and browser worker
  when page is visible (`set_live`).

## 3. Push / FCM

All require device bearer; POST; CSRF exempt; JSON parsing tolerant (`_json` returns `{}` on invalid).
Called by Android app/desktop and tests; see `server/apps/push/views.py`.

### `POST /api/devices/current/push` — set FCM token (`push/views.py:24-37`)

* **Input**: `{"fcm_token": "<string>"}`; coerces with `str(... or "").strip()`; len > 4096 -> 400
  `{"error": "invalid_token"}`. Missing/empty clears token.
* **Behaviour**: if non-empty, clears `fcm_token` on every other Device row with the same token; updates
  current device `fcm_token` and `fcm_token_updated_at=now` (via queryset update; does not touch other
  fields).
* **Success**: 200 `{"status": "ok", "push": <bool token non-empty>}`. Called by app
  `set_push_token` (`api.rs:157-171`), Android/desktop push registration (`lib.rs:296-311`,
  `background.rs:323`), tests.

### `POST /api/push/test` — queue test notice and wake in delay (`push/views.py:40-52`)

* **Input**: `{"delay_seconds": <int>}` default 15; `int(...)`; TypeError/ValueError -> 15; clamp
  `min(max(delay,0),60)`. Captures `has_token = bool(request.device.fcm_token)`.
* **Behaviour**: `fcm.wake_later(device.pk, delay, before=fcm.queue_test_notice)`:
  * if `delay <= 0`, runs immediately in request thread: reload active non-revoked device; creates
    `Notice(device, title="vChat", body="Push works! This arrived while vChat was closed.")`; calls
    `fcm.wake` (FCM data-only `{"t":"wake"}`).
  * if delay > 0, starts daemon `threading.Timer(delay)` that runs the same in a thread with fresh
    Django DB connection (`server/apps/push/fcm.py:97-130`).
* **Success**: 200 `{"scheduled_in": <int>, "push": <has_token>}`. Called by app `test_push`
  (`api.rs:173-184`), You → Test it, tests.

### `POST /api/notices/claim` — claim test notices (`push/views.py:55-72`)

* **Input**: body ignored.
* **Behaviour**: atomic transaction; locks up to 20 unclaimed `Notice` rows for this device ordered by
  `created_at`; sets `claimed_at=now`; claims at most once.
* **Success**: 200 `{"notices": [{"id": <int>, "title": "...", "body": "...", "created_at":
  "<iso8601>"}, ...]}`. Called by app background after wake (`app/src-tauri/src/background.rs:288-295`,
  `api.rs:186-200`), Android `onWake`, tests.

### Internal push mechanics (`server/apps/push/fcm.py`)

`fcm.WAKE = {"t": "wake"}`; body sent to FCM v1 is exactly
`{"message":{"token":<device fcm_token>,"data":{"t":"wake"},"android":{"priority":"HIGH","ttl":"600s",
"collapse_key":"wake"}}}`; no notification/content. Sender obtains Google OAuth2 token via
`google.oauth2.service_account.Credentials.from_service_account_info(service_account,
scopes=["https://www.googleapis.com/auth/firebase.messaging"])`, refreshes under a lock, posts to
`https://fcm.googleapis.com/v1/projects/<project_id>/messages:send` with `Authorization: Bearer <token>`
and timeout 10 s. `response.ok` -> `"sent"`; status 404 or `"UNREGISTERED"` in response text ->
`"unregistered"` and `wake()` conditionally clears `fcm_token` only if unchanged; any exception or other
non-ok -> logs warning with status/body truncated 300 and returns `"error"`. `FCM_SERVICE_ACCOUNT`
settings value is JSON, or base64 of JSON when env value doesn't start with `{`
(`server/config/settings.py:201-208`); unset -> sender is None, `wake` returns `"not_configured"` and
logs info. `wake` returns `"no_token"` if empty. Described further in HARD-PARTS.md.

## 4. Photo blobs

All require device bearer; CSRF exempt; JSON; called by core `create_blob`/`blob_url`/photo uploader
(`core/crates/vchat-core/src/api.rs:251-308`), CLI photos, app/web photo upload; tests.

### `POST /api/blobs` — reserve/upload URL (`blobs/views.py:21-37`)

* **Input**: JSON object `{"size": <int>}`; missing/invalid JSON/non-int/null -> 400
  `{"error": "size is required"}` (note `int(bool)` accepts true as 1; float truncates). Must be
  `0 < size <= 15*1024*1024` (`MAX_BYTES`) else 400 `{"error": "too big"}` (zero too).
* **Quota**: sum `Blob.size` for `uploader=request.device` with `created_at >= now - 1 day`; if
  `used + size > 500*1024*1024` (`DAILY_BYTES`) -> 429 `{"error": "slow_down"}` (read-then-insert, race).
* **Behaviour**: creates `Blob(id=uuid4, uploader=device, size, created_at=now)`; `put_url` is in
  production an S3/Spaces v4 presigned PUT to bucket/key `blobs/<uuid>` with signed `ContentLength=size`
  and `ContentType=application/octet-stream`, expiry 300 s (`server/apps/blobs/storage.py:64-72`);
  without bucket config it is `PUBLIC_URL/_local_blobs/blobs/<uuid>` (`storage.py:54-57,64-67`). Server
  never sees photo bytes in configured mode; phone encrypts before upload.
* **Success**: 201 `{"id": "<uuid>", "put_url": "<url>"}`. Uploading bytes is a separate unauthenticated
  PUT to `put_url` (presigned signature/local route); no server response contract from core except
  success status checked in `put_bytes` (`api.rs:272-288`).

### `GET /api/blobs/<uuid:blob_id>` — download URL (`blobs/views.py:40-48`)

* **Input**: path uuid (malformed UUID route -> Django 404 HTML before auth).
* **Behaviour**: finds `Blob(id=blob_id, created_at >= now - 30 days)` (`KEEP`); none -> 404
  `{"error": "not found"}`. Any signed-in device may ask (id unguessable, bytes ciphertext); no uploader
  check; does not verify object exists.
* **Success**: 200 `{"get_url": "<presigned GET URL exp 300s>"}` (local: `PUBLIC_URL/_local_blobs/blobs/<uuid>`).
  Client fetches URL with no bearer (`api.rs:290-308`). Blob objects in configured bucket have 30-day
  lifecycle outside app; `prune_envelopes` deletes DB rows older 30 days.

## 5. Releases and download pages

### `POST /api/releases` — CI upload (`server/apps/releases/views.py:16-55`)

* **Auth**: header `X-Release-Key` equals non-empty `settings.RELEASE_UPLOAD_KEY` via
  `hmac.compare_digest`; else 401 `{"error": "unauthorized"}`. CSRF exempt. Called by Forgejo Android
  workflow `.forgejo/workflows/android.yml:369-378` (curl multipart); tests. No session.
* **Input**: multipart/form-data. `apk` file required; `version` string stripped non-empty len <= 40;
  `version_code` int >= 0 (invalid int -> -1); `platform` stripped default `android`, must be in
  `android, macos, linux-x86_64, linux-aarch64`; invalid platform -> 400
  `{"error": "unknown platform"}`; missing/size > 200 MiB (`RELEASE_MAX_BYTES`) / invalid version or
  code -> 400 `{"error": "apk, version and version_code are required"}`.
* **Behaviour**: streams sha256 over chunks, seeks 0; filename Android `vchat-<version>.apk`, otherwise
  uploaded `apk.name`; sanitizes to alnum + `-_ .` (fallback `vchat-<version>`); key
  `releases/<platform>/<filename>`; uploads to bucket/local as `application/octet-stream`; DB
  `update_or_create(platform, version, defaults={version_code,size,sha256,blob_key,filename})`
  (unique platform+version, overwrite existing); no cleanup of old overwritten object separate (same
  key for same platform/version; filename changes can orphan old key).
* **Success**: 201 `{"version": "<version>", "sha256": "<hex>"}`.

### `GET /app` — download page (`releases/views.py:58-73`)

* **Auth**: session `login_required`; anonymous -> 302 `/login/?next=/app`. Called by people following
  `/` "Get the Android app", and tests.
* **Behaviour**: `DownloadLink.objects.get_or_create(user=request.user)` (creates persistent random
  token `token_urlsafe(24)`, unique; shown as `PUBLIC_URL/dl/<token>/`). Lists latest release per
  platform by Meta ordering `-version_code`; Android latest separately, desktop list excludes Android.
  Renders `releases/app.html` (HTML; title Get vChat; version, download link `/app/latest.apk`, Obtainium
  URL input, desktop links `/app/latest/<platform>`; if no Android release shows "No Android app has
  been published here yet."). Session cookie needed; response HTML; no CSRF token in template.

### `GET /app/latest.apk` and `GET /app/latest/<str:platform>` (`releases/views.py:76-81`)

* **Auth**: session `login_required`; anonymous 302 to `/login/?next=...`.
* **Behaviour**: `platform` defaults `"android"` for `latest.apk`; looks up `Release.filter(platform=platform).first()`
  (ordering `-version_code`); none -> 404 HTML; else 302 (`Location`) to `storage.get_url(blob_key,
  filename)` (production presigned GET exp 300 with `ResponseContentDisposition: attachment;
  filename="<filename>"`; local `PUBLIC_URL/_local_blobs/<blob_key>`). Called by `/app` links and users.

### `GET /dl/<str:token>/` — Obtainium HTML index (`releases/views.py:84-99`)

* **Auth**: none; token grants only latest Android APK. Called by Obtainium app and tests.
* **Behaviour**: looks up `DownloadLink(token=token, user__is_active=True)` -> 404 HTML if absent;
  latest Android release by `-version_code`; returns 200 HTML `<!doctype html><title>vChat</title>`
  plus `<a href="<filename>"><filename></a>` when a release exists (filename sanitized). Headers:
  `X-Robots-Tag: noindex`, `Referrer-Policy: no-referrer`; `Content-Type: text/html; charset=utf-8`.
  No session. (No trailing slash URL `/dl/<token>` gets Django `APPEND_SLASH` 301 to `/dl/<token>/` for GET.)

### `GET /dl/<str:token>/<str:filename>` — Obtainium APK redirect (`releases/views.py:102-105`)

* **Auth**: none; same token check active user -> 404 HTML. Finds `Release(platform=android,
  filename=filename)` -> 404 HTML if absent; 302 to `storage.get_url(blob_key, filename)` with
  attachment disposition (presigned/local like above). No side effects.

## 6. Web pages, local blobs and admin

### `GET /` — home (`server/config/urls.py:12-14`; `templates/home.html`)

Public; renders template via `base.html` with vSuite static CSS/fonts/logo, title vChat, heading
"Family chat that only family can read.", text, button `/app`, link `/link`. 200 HTML. Any method
restricted only by CSRF on unsafe methods.

### `/_local_blobs/<path:key>` — development/test blob stand-in (`server/config/urls.py:17-39`)

Only operates when `storage.configured()` is false (otherwise 404 before reading key); `".." in key` ->
404. Otherwise `PUT` (any body) writes to `Path(BLOB_LOCAL_DIR)/key` creating parents, returns 200
empty; any non-PUT with existing file returns 200 `application/octet-stream` bytes, missing -> 404 HTML.
No auth, CSRF exempt. `path` converter allows a leading slash, and `Path(base) / key` with absolute key
escapes `BLOB_LOCAL_DIR` (BUGS.md). Used by tests/e2e and local blob URLs from storage.py; not used in
production when bucket configured.

### Admin routes (65 patterns, `server/config/urls.py:53`; `server/apps/*/admin.py`)

All under `/admin/`; standard Django admin 6.x. Auth: staff active user session (admin login form at
`/admin/login/` with CSRF; redirects to `next` or `/admin/`); non-staff redirects to login/403 per
admin. `admin/logout/` POST/flushes session; `admin/password_change/` form; `admin/jsi18n/` JS;
`admin/autocomplete/` GET JSON; `admin/r/<content_type_id>/<object_id>/` `view_on_site` redirects/404;
model routes for `auth.group`, `users.user`, `devices.device`, `devices.devicelogin`, `mls.group`,
`account.emailaddress`, `socialaccount.socialapp`, `socialaccount.socialtoken`,
`socialaccount.socialaccount` each have changelist (`GET`, query filters, POST bulk actions),
add (`GET` form/POST save), change (`GET`/POST), delete (`GET` confirm/POST delete), history (`GET`),
and redirect `.../<object_id>/` to change; app index for labels and catch-all 404. Model admin specifics:
`DeviceAdmin` (`server/apps/devices/admin.py`) lists user/name/platform/created/last_seen/revoked,
filters platform, readonly id/token_hash/created_at/last_seen_at, action "Revoke (sign these devices
out)" calls `device.revoke()` per selected; `DeviceLoginAdmin` readonly device_code_hash;
`GroupAdmin` (`server/apps/mls/admin.py`) lists id/epoch/created_by/created_at and readonly all;
`UserAdmin` standard. The resolver also exposes CRUD routes for `account.emailaddress`,
`socialaccount.socialapp`, `socialaccount.socialtoken`, and `socialaccount.socialaccount` (registered
through Django's admin/allauth autodiscovery); they use standard model-admin forms/quirks. Side
effects: DB changes, admin log entries, CSRF token cookie/forms, sessions. Called by operators/admin
staff only. Exact paths in appendix.

## 7. Web app served separately (`web/`, chat.crowdersoup.com)

The browser app is not a Django route. It is a static SvelteKit build of `app/ui` with `VCHAT_WEB=1`
producing `app/ui/build-web` (`app/ui/vite.config.ts:6,15`), served on its own origin
`chat.crowdersoup.com` by nginx (`web/nginx.conf`, `web/Dockerfile`, `web/config/deploy.yml`). Clients
use these routes:

* `GET /` and `GET /<static path>` (`/_app/...`, favicon/icons, manifest, font/css/js/wasm):
  `web/nginx.conf:12-32`: root `/site`; `try_files $uri $uri/index.html =404`; error 404 if missing;
  server tokens off; `gzip_static on` (precompressed `.gz` built in Dockerfile:5-7 for js/css/wasm/html).
  Content-Type determined by nginx mime types (not configured in file; default nginx types include
  js/css/wasm? nginx 1.28 default mime.types maybe); port 8080. It is a single-page app with
  `adapter-static` fallback index.html (`app/ui/vite.config.ts:15`).
* `GET /healthz`: exact nginx location returns 200 `text/plain` body `ok`, access_log off, no
  `Content-Type` charset (`web/nginx.conf:25-29`); test/e2e uses this (`web/e2e/run.mjs:82`).
* Response headers on all responses (`web/nginx.conf:16-23`): `Content-Security-Policy` computed by
  `node web/csp.mjs site` (`web/csp.mjs:8-27`), `Strict-Transport-Security: max-age=31536000`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
  `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`,
  `Permissions-Policy: camera=(), microphone=(), geolocation=()`, and `Cache-Control`: `public,
  max-age=31536000, immutable` for paths matching `^/_app/immutable/`, otherwise `no-cache` (map on
  `$uri`). HSTS only 1 year here (no preload/subdomains).
* CSP exact default (`web/csp.mjs:14-26`): `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'
  'sha256-<hash of the one inline SvelteKit startup script in index.html>'; worker-src 'self';
  style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; manifest-src 'self';
  connect-src 'self' https://vchat.crowdersoup.com
  https://sfo3.digitaloceanspaces.com/crowdersoup-vchat/; base-uri 'none'; form-action 'none';
  frame-ancestors 'none'`. `CSP_CONNECT` env overrides connect list; `web/Dockerfile:5-7` fails build
  unless exactly one inline script hash and injected policy contains `sha256-`. The page's worker
  (`worker.ts`) fetches API at `VITE_VCHAT_SERVER` default `https://vchat.crowdersoup.com`
  (`worker.ts:11`), puts/fetches blobs at URLs returned by API, and opens `/api/events` SSE; CSP must
  allow API host and blob host (currently DigitalOcean Spaces bucket path). No service worker; manifest
  at `app/ui/static/manifest.json` served as static.
* CI/deploy: `.forgejo/workflows/web.yml` builds wasm core, CLI, UI, runs Playwright e2e against local
  Django + CLI (`web/e2e/run.mjs`), builds production site (`npm run build:web`), asserts no
  `localhost:80`, runs csp.mjs, then Kamal deploys `web/Dockerfile` to chat host. In a Workers port,
  static assets should preserve the same paths, content types, headers/CSP, 404 semantics, `/healthz`,
  and cache policy; see DATA/HARD-PARTS and SLICES for Workers static-asset mapping.

## Who calls what (summary)

* **Android/desktop apps** (`app/` + `core/`): login/start, login/poll, me, sign-out, push token,
  push test, notices/claim, all MLS routes (register key, key packages GET/POST/claim, users, wait,
  devices approve/revoke, groups, commit, messages, leave, sync, ack, delivered, typing, events),
  blobs create/get + direct URL PUT/GET, release pages in browser only.
* **vchat-cli / tests** (`core/crates/vchat-cli`): `create_device` token then all core API routes; CLI
  doesn't use web pages/push test unless commands? CLI uses `Api` full surface; contract tests use
  `tests/test_contract.py`.
* **Browser app** (`app/ui/src/web/worker.ts`, `web/`): `/api/login/start`, `/api/login/poll`,
  `/api/me`, `/api/devices/current/sign-out`, `/api/events`, `/api/typing`, plus the core's full API
  inside wasm worker; blob URLs direct. It fetches from Origin `https://chat.crowdersoup.com`, so CORS
  applies.
* **Pocket ID / browsers**: `/login/`, `/logout/`, `/accounts/*` allauth OIDC routes, `/link`, `/app`,
  `/dl/<token>/...`, `/`, static.
* **CI**: `.forgejo/workflows/android.yml` posts `/api/releases` with `X-Release-Key`; `.forgejo/workflows/web.yml`
  builds/tests web; both are external callers.
* **Operators**: Django admin `/admin/*`; management commands `create_device`, `approve_device_login`,
  `send_test_push`, `prune_envelopes` (not HTTP; see SLICES/QUESTIONS).
* **Obtainium**: polls `/dl/<token>/` anonymously and follows APK link.

## Appendix A — Django URL resolver output

Generated with:

```python
# cwd server/; DJANGO_SETTINGS_MODULE=config.settings DEBUG=true uv run python - <<'PY'
# import django; django.setup(); walk django.urls.get_resolver().url_patterns recursively
# print index, pattern, name, callback module/view_class
```

Total **119**. Patterns are in resolver order (first match wins); `^...` notation is the regex pattern
from `re_path`; `<...>` are Django path converters. Detailed route behaviour is above; admin/allauth
rows are standard Django/allauth views.


| # | Path pattern | Name | View | Method / auth |
|---:|---|---|---|---|
| 1 | `_local_blobs/<path:key>` | `` | `config.urls.local_blob` | ANY (PUT write, else read); no auth; dev/test only (BUGS.md path escape) |
| 2 | `healthz` | `` | `config.urls.healthz` | ANY via ASGI (200 text/plain ok); Django route GET/HEAD |
| 3 | `` | `home` | `config.urls.home` | GET/HEAD; public HTML home |
| 4 | `login/` | `login` | `apps.accounts.views.login` | GET/HEAD; redirects `/` if logged in; HTML |
| 5 | `logout/` | `logout` | `apps.accounts.views.logout` | POST + CSRF; 302 `/login/`; 405 otherwise |
| 6 | `accounts/login/` | `` | `django.views.generic.base.RedirectView` | 302 `/login/` (query preserved); #7 shadowed |
| 7 | `accounts/login/` | `account_login` | `allauth.account.views._login.LoginView` | shadowed by #6 for URL matching (reachable only by name reversal) |
| 8 | `accounts/logout/` | `account_logout` | `allauth.account.views._logout.LogoutView` | GET form / POST + CSRF; allauth logout |
| 9 | `accounts/inactive/` | `account_inactive` | `allauth.account.views._account.AccountInactiveView` | GET; allauth inactive page |
| 10 | `accounts/3rdparty/login/cancelled/` | `socialaccount_login_cancelled` | `allauth.socialaccount.views.LoginCancelledView` | GET; allauth cancelled page |
| 11 | `accounts/3rdparty/login/error/` | `socialaccount_login_error` | `allauth.socialaccount.views.LoginErrorView` | GET; allauth error page |
| 12 | `accounts/3rdparty/signup/` | `socialaccount_signup` | `allauth.socialaccount.views.SignupView` | GET/POST; allauth social signup |
| 13 | `accounts/3rdparty/` | `socialaccount_connections` | `allauth.socialaccount.views.ConnectionsView` | GET/POST; allauth connections view; login-required |
| 14 | `accounts/social/login/cancelled/` | `` | `django.views.generic.base.RedirectView` | GET; 301 allauth legacy redirect |
| 15 | `accounts/social/login/error/` | `` | `django.views.generic.base.RedirectView` | GET; 301 allauth legacy redirect |
| 16 | `accounts/social/signup/` | `` | `django.views.generic.base.RedirectView` | GET; 301 allauth legacy redirect |
| 17 | `accounts/social/connections/` | `` | `django.views.generic.base.RedirectView` | GET; 301 allauth legacy redirect |
| 18 | `accounts/oidc/^(?P<provider_id>[^/]+)/login/` | `openid_connect_login` | `allauth.socialaccount.providers.openid_connect.views.login` | OIDC provider route (GET/POST depending view); see section |
| 19 | `accounts/oidc/^(?P<provider_id>[^/]+)/login/callback/` | `openid_connect_callback` | `allauth.socialaccount.providers.openid_connect.views.callback` | OIDC provider route (GET/POST depending view); see section |
| 20 | `accounts/oidc/^(?P<provider_id>[^/]+)/logout/` | `openid_connect_logout` | `allauth.socialaccount.providers.openid_connect.views.LogoutView` | OIDC provider route (GET/POST depending view); see section |
| 21 | `accounts/oidc/^(?P<provider_id>[^/]+)/logout/callback/` | `openid_connect_logout_callback` | `allauth.socialaccount.providers.openid_connect.views.LogoutCallbackView` | OIDC provider route (GET/POST depending view); see section |
| 22 | `accounts/oidc/^(?P<provider_id>[^/]+)/logout/backchannel/` | `openid_connect_backchannel_logout` | `allauth.socialaccount.providers.openid_connect.views.BackchannelLogoutView` | OIDC provider route (GET/POST depending view); see section |
| 23 | `api/login/start` | `login-start` | `apps.devices.views.login_start` | POST; none; JSON; CSRF exempt |
| 24 | `api/login/poll` | `login-poll` | `apps.devices.views.login_poll` | POST; none; JSON; CSRF exempt |
| 25 | `api/me` | `me` | `apps.devices.views.me` | GET; device bearer; 401 JSON |
| 26 | `api/devices/current/sign-out` | `sign-out` | `apps.devices.views.sign_out` | POST; device bearer; CSRF exempt |
| 27 | `link` | `link` | `apps.devices.views.link` | GET/POST; session login; CSRF on POST |
| 28 | `api/devices/current/push` | `push-token` | `apps.push.views.set_token` | POST; device bearer; CSRF exempt |
| 29 | `api/push/test` | `push-test` | `apps.push.views.test_push` | POST; device bearer; CSRF exempt |
| 30 | `api/notices/claim` | `notices-claim` | `apps.push.views.claim` | POST; device bearer; CSRF exempt |
| 31 | `api/devices/current/mls` | `mls-register-key` | `apps.mls.views.register_key` | POST; device bearer; CSRF exempt |
| 32 | `api/keypackages` | `mls-key-packages` | `apps.mls.views.key_packages` | GET/POST; device bearer; CSRF exempt |
| 33 | `api/keypackages/claim` | `mls-claim` | `apps.mls.views.claim` | POST; device bearer; CSRF exempt |
| 34 | `api/users/<str:handle>` | `mls-user` | `apps.mls.views.user` | GET; device bearer |
| 35 | `api/devices/<uuid:device_id>/revoke` | `mls-revoke-sibling` | `apps.mls.views.revoke_sibling` | POST; device bearer; CSRF exempt |
| 36 | `api/devices/<uuid:device_id>/approve` | `mls-approve-sibling` | `apps.mls.views.approve_sibling` | POST; device bearer; CSRF exempt |
| 37 | `api/users/<str:handle>/wait` | `mls-wait-for` | `apps.mls.views.wait_for` | POST; device bearer; CSRF exempt |
| 38 | `api/groups` | `mls-create-group` | `apps.mls.views.create_group` | POST; device bearer; CSRF exempt |
| 39 | `api/groups/commit` | `mls-commit` | `apps.mls.views.commit` | POST; device bearer; CSRF exempt |
| 40 | `api/groups/leave` | `mls-leave` | `apps.mls.views.leave` | POST; device bearer; CSRF exempt |
| 41 | `api/groups/messages` | `mls-message` | `apps.mls.views.message` | POST; device bearer; CSRF exempt |
| 42 | `api/sync` | `mls-sync` | `apps.mls.views.sync` | GET; device bearer |
| 43 | `api/ack` | `mls-ack` | `apps.mls.views.ack` | POST; device bearer; CSRF exempt |
| 44 | `api/delivered` | `mls-delivered` | `apps.mls.views.delivered` | POST; device bearer; CSRF exempt |
| 45 | `api/typing` | `mls-typing` | `apps.mls.views.typing` | POST; device bearer; CSRF exempt |
| 46 | `api/events` | `mls-events` | `apps.mls.views.events` | GET expected (no method check); device bearer; SSE |
| 47 | `api/releases` | `release-upload` | `apps.releases.views.upload` | POST; X-Release-Key; CSRF exempt; multipart |
| 48 | `app` | `app` | `apps.releases.views.app_page` | GET; session login; HTML |
| 49 | `app/latest.apk` | `app-latest` | `apps.releases.views.download_latest` | GET; session login; 302 blob URL or 404 |
| 50 | `app/latest/<str:platform>` | `app-latest-platform` | `apps.releases.views.download_latest` | GET; session login; 302 blob URL or 404 |
| 51 | `dl/<str:token>/` | `obtainium` | `apps.releases.views.obtainium_index` | GET; token URL; no session; HTML/404 |
| 52 | `dl/<str:token>/<str:filename>` | `obtainium-file` | `apps.releases.views.obtainium_file` | GET; token URL; no session; 302/404 |
| 53 | `api/blobs` | `blob-create` | `apps.blobs.views.create` | POST; device bearer; CSRF exempt |
| 54 | `api/blobs/<uuid:blob_id>` | `blob-get` | `apps.blobs.views.get` | GET; device bearer |
| 55 | `admin/` | `index` | `django.contrib.admin.sites.index` | Django admin staff session/CSRF per standard admin view |
| 56 | `admin/login/` | `login` | `django.contrib.admin.sites.login` | Django admin staff session/CSRF per standard admin view |
| 57 | `admin/logout/` | `logout` | `django.contrib.admin.sites.logout` | Django admin staff session/CSRF per standard admin view |
| 58 | `admin/password_change/` | `password_change` | `django.contrib.admin.sites.password_change` | Django admin staff session/CSRF per standard admin view |
| 59 | `admin/password_change/done/` | `password_change_done` | `django.contrib.admin.sites.password_change_done` | Django admin staff session/CSRF per standard admin view |
| 60 | `admin/autocomplete/` | `autocomplete` | `django.contrib.admin.sites.autocomplete_view` | Django admin staff session/CSRF per standard admin view |
| 61 | `admin/jsi18n/` | `jsi18n` | `django.contrib.admin.sites.i18n_javascript` | Django admin staff session/CSRF per standard admin view |
| 62 | `admin/r/<path:content_type_id>/<path:object_id>/` | `view_on_site` | `django.contrib.contenttypes.views.shortcut` | Django admin staff session/CSRF per standard admin view |
| 63 | `admin/auth/group/` | `auth_group_changelist` | `django.contrib.admin.options.changelist_view` | Django admin staff session/CSRF per standard admin view |
| 64 | `admin/auth/group/add/` | `auth_group_add` | `django.contrib.admin.options.add_view` | Django admin staff session/CSRF per standard admin view |
| 65 | `admin/auth/group/<path:object_id>/history/` | `auth_group_history` | `django.contrib.admin.options.history_view` | Django admin staff session/CSRF per standard admin view |
| 66 | `admin/auth/group/<path:object_id>/delete/` | `auth_group_delete` | `django.contrib.admin.options.delete_view` | Django admin staff session/CSRF per standard admin view |
| 67 | `admin/auth/group/<path:object_id>/change/` | `auth_group_change` | `django.contrib.admin.options.change_view` | Django admin staff session/CSRF per standard admin view |
| 68 | `admin/auth/group/<path:object_id>/` | `` | `django.views.generic.base.RedirectView` | Django admin staff session/CSRF per standard admin view |
| 69 | `admin/users/user/<id>/password/` | `auth_user_password_change` | `django.contrib.auth.admin.user_change_password` | Django admin staff session/CSRF per standard admin view |
| 70 | `admin/users/user/` | `users_user_changelist` | `django.contrib.admin.options.changelist_view` | Django admin staff session/CSRF per standard admin view |
| 71 | `admin/users/user/add/` | `users_user_add` | `django.contrib.auth.admin.add_view` | Django admin staff session/CSRF per standard admin view |
| 72 | `admin/users/user/<path:object_id>/history/` | `users_user_history` | `django.contrib.admin.options.history_view` | Django admin staff session/CSRF per standard admin view |
| 73 | `admin/users/user/<path:object_id>/delete/` | `users_user_delete` | `django.contrib.admin.options.delete_view` | Django admin staff session/CSRF per standard admin view |
| 74 | `admin/users/user/<path:object_id>/change/` | `users_user_change` | `django.contrib.admin.options.change_view` | Django admin staff session/CSRF per standard admin view |
| 75 | `admin/users/user/<path:object_id>/` | `` | `django.views.generic.base.RedirectView` | Django admin staff session/CSRF per standard admin view |
| 76 | `admin/devices/device/` | `devices_device_changelist` | `django.contrib.admin.options.changelist_view` | Django admin staff session/CSRF per standard admin view |
| 77 | `admin/devices/device/add/` | `devices_device_add` | `django.contrib.admin.options.add_view` | Django admin staff session/CSRF per standard admin view |
| 78 | `admin/devices/device/<path:object_id>/history/` | `devices_device_history` | `django.contrib.admin.options.history_view` | Django admin staff session/CSRF per standard admin view |
| 79 | `admin/devices/device/<path:object_id>/delete/` | `devices_device_delete` | `django.contrib.admin.options.delete_view` | Django admin staff session/CSRF per standard admin view |
| 80 | `admin/devices/device/<path:object_id>/change/` | `devices_device_change` | `django.contrib.admin.options.change_view` | Django admin staff session/CSRF per standard admin view |
| 81 | `admin/devices/device/<path:object_id>/` | `` | `django.views.generic.base.RedirectView` | Django admin staff session/CSRF per standard admin view |
| 82 | `admin/devices/devicelogin/` | `devices_devicelogin_changelist` | `django.contrib.admin.options.changelist_view` | Django admin staff session/CSRF per standard admin view |
| 83 | `admin/devices/devicelogin/add/` | `devices_devicelogin_add` | `django.contrib.admin.options.add_view` | Django admin staff session/CSRF per standard admin view |
| 84 | `admin/devices/devicelogin/<path:object_id>/history/` | `devices_devicelogin_history` | `django.contrib.admin.options.history_view` | Django admin staff session/CSRF per standard admin view |
| 85 | `admin/devices/devicelogin/<path:object_id>/delete/` | `devices_devicelogin_delete` | `django.contrib.admin.options.delete_view` | Django admin staff session/CSRF per standard admin view |
| 86 | `admin/devices/devicelogin/<path:object_id>/change/` | `devices_devicelogin_change` | `django.contrib.admin.options.change_view` | Django admin staff session/CSRF per standard admin view |
| 87 | `admin/devices/devicelogin/<path:object_id>/` | `` | `django.views.generic.base.RedirectView` | Django admin staff session/CSRF per standard admin view |
| 88 | `admin/mls/group/` | `mls_group_changelist` | `django.contrib.admin.options.changelist_view` | Django admin staff session/CSRF per standard admin view |
| 89 | `admin/mls/group/add/` | `mls_group_add` | `django.contrib.admin.options.add_view` | Django admin staff session/CSRF per standard admin view |
| 90 | `admin/mls/group/<path:object_id>/history/` | `mls_group_history` | `django.contrib.admin.options.history_view` | Django admin staff session/CSRF per standard admin view |
| 91 | `admin/mls/group/<path:object_id>/delete/` | `mls_group_delete` | `django.contrib.admin.options.delete_view` | Django admin staff session/CSRF per standard admin view |
| 92 | `admin/mls/group/<path:object_id>/change/` | `mls_group_change` | `django.contrib.admin.options.change_view` | Django admin staff session/CSRF per standard admin view |
| 93 | `admin/mls/group/<path:object_id>/` | `` | `django.views.generic.base.RedirectView` | Django admin staff session/CSRF per standard admin view |
| 94 | `admin/account/emailaddress/` | `account_emailaddress_changelist` | `django.contrib.admin.options.changelist_view` | Django admin staff session/CSRF per standard admin view |
| 95 | `admin/account/emailaddress/add/` | `account_emailaddress_add` | `django.contrib.admin.options.add_view` | Django admin staff session/CSRF per standard admin view |
| 96 | `admin/account/emailaddress/<path:object_id>/history/` | `account_emailaddress_history` | `django.contrib.admin.options.history_view` | Django admin staff session/CSRF per standard admin view |
| 97 | `admin/account/emailaddress/<path:object_id>/delete/` | `account_emailaddress_delete` | `django.contrib.admin.options.delete_view` | Django admin staff session/CSRF per standard admin view |
| 98 | `admin/account/emailaddress/<path:object_id>/change/` | `account_emailaddress_change` | `django.contrib.admin.options.change_view` | Django admin staff session/CSRF per standard admin view |
| 99 | `admin/account/emailaddress/<path:object_id>/` | `` | `django.views.generic.base.RedirectView` | Django admin staff session/CSRF per standard admin view |
| 100 | `admin/socialaccount/socialapp/` | `socialaccount_socialapp_changelist` | `django.contrib.admin.options.changelist_view` | Django admin staff session/CSRF per standard admin view |
| 101 | `admin/socialaccount/socialapp/add/` | `socialaccount_socialapp_add` | `django.contrib.admin.options.add_view` | Django admin staff session/CSRF per standard admin view |
| 102 | `admin/socialaccount/socialapp/<path:object_id>/history/` | `socialaccount_socialapp_history` | `django.contrib.admin.options.history_view` | Django admin staff session/CSRF per standard admin view |
| 103 | `admin/socialaccount/socialapp/<path:object_id>/delete/` | `socialaccount_socialapp_delete` | `django.contrib.admin.options.delete_view` | Django admin staff session/CSRF per standard admin view |
| 104 | `admin/socialaccount/socialapp/<path:object_id>/change/` | `socialaccount_socialapp_change` | `django.contrib.admin.options.change_view` | Django admin staff session/CSRF per standard admin view |
| 105 | `admin/socialaccount/socialapp/<path:object_id>/` | `` | `django.views.generic.base.RedirectView` | Django admin staff session/CSRF per standard admin view |
| 106 | `admin/socialaccount/socialtoken/` | `socialaccount_socialtoken_changelist` | `django.contrib.admin.options.changelist_view` | Django admin staff session/CSRF per standard admin view |
| 107 | `admin/socialaccount/socialtoken/add/` | `socialaccount_socialtoken_add` | `django.contrib.admin.options.add_view` | Django admin staff session/CSRF per standard admin view |
| 108 | `admin/socialaccount/socialtoken/<path:object_id>/history/` | `socialaccount_socialtoken_history` | `django.contrib.admin.options.history_view` | Django admin staff session/CSRF per standard admin view |
| 109 | `admin/socialaccount/socialtoken/<path:object_id>/delete/` | `socialaccount_socialtoken_delete` | `django.contrib.admin.options.delete_view` | Django admin staff session/CSRF per standard admin view |
| 110 | `admin/socialaccount/socialtoken/<path:object_id>/change/` | `socialaccount_socialtoken_change` | `django.contrib.admin.options.change_view` | Django admin staff session/CSRF per standard admin view |
| 111 | `admin/socialaccount/socialtoken/<path:object_id>/` | `` | `django.views.generic.base.RedirectView` | Django admin staff session/CSRF per standard admin view |
| 112 | `admin/socialaccount/socialaccount/` | `socialaccount_socialaccount_changelist` | `django.contrib.admin.options.changelist_view` | Django admin staff session/CSRF per standard admin view |
| 113 | `admin/socialaccount/socialaccount/add/` | `socialaccount_socialaccount_add` | `django.contrib.admin.options.add_view` | Django admin staff session/CSRF per standard admin view |
| 114 | `admin/socialaccount/socialaccount/<path:object_id>/history/` | `socialaccount_socialaccount_history` | `django.contrib.admin.options.history_view` | Django admin staff session/CSRF per standard admin view |
| 115 | `admin/socialaccount/socialaccount/<path:object_id>/delete/` | `socialaccount_socialaccount_delete` | `django.contrib.admin.options.delete_view` | Django admin staff session/CSRF per standard admin view |
| 116 | `admin/socialaccount/socialaccount/<path:object_id>/change/` | `socialaccount_socialaccount_change` | `django.contrib.admin.options.change_view` | Django admin staff session/CSRF per standard admin view |
| 117 | `admin/socialaccount/socialaccount/<path:object_id>/` | `` | `django.views.generic.base.RedirectView` | Django admin staff session/CSRF per standard admin view |
| 118 | `admin/^(?P<app_label>auth\|users\|devices\|mls\|account\|socialaccount)/$` | `app_list` | `django.contrib.admin.sites.app_index` | Django admin staff session/CSRF per standard admin view |
| 119 | `admin/(?P<url>.*)$` | `` | `django.contrib.admin.sites.catch_all_view` | Django admin staff session/CSRF per standard admin view |
