# Questions for Aaron / owner decisions

1. **Reviewed Antigen mapping file for the four accounts.** Who provides and reviews the mapping
   `(Antigen issuer, sub) -> vChat account id`? It must cover all four accounts, including the two
   with no email and only devices, because loading stops and lists anyone unmapped and those two
   cannot be found by email. If one is intentionally omitted, should the laptop `link` command be
   the only way to attach it before opening traffic?
2. **Cutover write freeze and rollback.** Loading into the object is repeatable and verified, but
   the old Django server can still write until traffic is switched. Do we take a short write freeze
   (who/when), or accept a final read-only delta export after freezing, with rollback to the old
   server if verification fails? What traffic/staging test precedes DNS/route switch?
3. **Cloudflare/address setup.** Which Workers plan/account hosts the single SQLite Durable Object
   (confirm SQLite storage + hibernatable WebSockets + the ~1k req/s/10 GB limits), what R2 bucket
   name holds `blobs/` and `releases/` (served through vChat's own address), and who provisions the
   Workers secrets (`FCM_SERVICE_ACCOUNT`, `RELEASE_UPLOAD_KEY`, GlitchTip DSN)? Confirm both old
   and new hostnames/TLS are configured on the same Worker and that the old addresses stay
   available for years.
4. **Old browser app at `chat.crowdersoup.com` with a device present.** The rules require keeping
   it served there with a notice about `chat.crowder.cloud`. Should the notice only explain this
   and link to the new address (user can sign in as a new browser device there), or do you want an
   explicit opt-in encrypted-store copy tool? Copying risks one MLS device existing twice across
   origins (analysis in `ADDRESSES.md` §3); recommendation is notice only, no store copy.
5. **Legacy auth URLs after Antigen sign-in replaces Pocket ID.** Old `GET` pages at the old address
   redirect to the new host as HTML pages; at the new host, should retired `/accounts/oidc/pocketid/...`
   and `/admin/*` return 404, or redirect to the common sign-in/start page? `/app`, `/dl/...`,
   `/link`, `/api/*` and `/healthz` remain as specified in `ADDRESSES.md`.
