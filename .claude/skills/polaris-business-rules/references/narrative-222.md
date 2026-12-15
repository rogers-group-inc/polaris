# Business rule 222 — full narrative

<a id="rule-222"></a>

## Rule 222 — A renewed HTTPS certificate reaches agents as a pin first and goes live at a fixed time: the Rollover Threshold before the live certificate expires

**Why (2026-12-11, owner).** The Web Server card could only rotate the certificate by hand, in a four-step flow: stage the pin, swap, wait, retire. Certificate lifetimes are heading to about 45 days (CA/Browser Forum, around 2028), so a hand flow every six weeks will eventually be missed. The owner asked for automatic renewal. Production sits behind a NetScaler that terminates TLS for agents and renews the public wildcard itself; the owner's scripts copy the renewed certificate to Polaris at 14 days before expiry and bind it on the NetScaler's virtual servers at 7 days. Polaris therefore takes certificates from a watched folder first; ACME issuance comes later and feeds the same engine.

**Two thresholds, both counted in days before the LIVE certificate expires.**
- **Renewal Threshold** (default 14, range 2–60): by then a new certificate is expected. ACME orders here. For the folder source, if nothing has arrived by then, one warning Event is raised (`cert_renewal.overdue`) per live certificate.
- **Rollover Threshold** (default 7, range 1–59, below the renewal threshold; recommended at half of it): the new certificate goes live. The days between the two thresholds are the agents' window to pick up the new pin.

**The rollover is fixed, never early.** Agents pin the exact leaf. Behind a load balancer that terminates TLS, the balancer binds the new certificate on its own clock at that same threshold, so an early swap on the Polaris side buys nothing. It would also cut the window for an agent that is offline today and back tomorrow. Owner decision 2026-12-11: no "wait for agents" or "keep the old pin" settings.

**The schedule.** `certRotationService` (`certRenewal` job, every web node, 5 min):
1. **Arrival** (cert.pem + key.pem in the watched folder; default `<state>/data/cert-import`). The pair is validated, and the new certificate must expire later than the live one and cover every name the live one serves (a wildcard covers one label). Its pin is staged on every agent (`stageCertPin`, which nudges connected agents and, with agent 0.32.0, reaches offline ones on their next config fetch), and the rollover is scheduled. If it arrives after the Rollover Threshold, it goes live at once, with a warning. A pending certificate that never went live is replaced, and its pin is retired.
2. **Rollover** at the scheduled time. The new certificate becomes `current`, and every web node installs it (the wrapper's `rotate-cert`, or an atomic write of a writable certificate directory on container installs).
3. **Old certificate expiry.** The old pin is retired with `retireCertPin(..., {rollover})`. Any active agent not seen since the rollover that never reported the new pin is marked `missedCertChangeAt` and must be reinstalled (owner decision 2026-12-11: no key reuse, no SPKI pinning).

**The database is the source of truth.** The pending and current certificates, with their keys sealed by secretBox, live in the `certRenewalState` Setting. A standby that takes over, or a node added later, installs the same certificate. State transitions run under advisory lock 0x504c5256, once per install.

**The folder.**
- A file younger than 2 minutes that fails to parse is assumed mid-copy and left alone.
- A settled file that fails validation is rejected: the cert is renamed `rejected-<time>-cert.pem`, the key is deleted, and an Event is raised.
- Accepted and duplicate files are deleted.
- If a new certificate arrives while the previous change is still finishing (between rollover and old-cert expiry), it is left in place and taken once that change finishes.
- `status.json` beside the files reports the phase, the pending certificate's rollover time and how many agents have reported its pin, for the script that delivers the certificate and binds it on the balancer. It holds no key material.

**ACME (the second source).** Polaris orders from any ACME CA: Let's Encrypt production and staging are presets, a custom directory URL is accepted, and External Account Binding is optional. It orders only while no change is under way, and only when one of these holds: the live certificate is inside the Renewal Threshold, its expiry is unknown, a configured name is not covered by it (renaming the server), or an operator pressed Renew now. Each order gets a new private key, and the issued certificate takes the same path as a dropped one, except that it need not cover the old names. A failed order raises `cert_renewal.renew_failed` and is retried after 1 h, 2 h, 4 h and so on, up to every 12 h; Renew now skips the wait.
- **HTTP-01**: the CA fetches `http://<name>/.well-known/acme-challenge/<token>`. The route is unauthenticated and rate-limited, and it answers from the database, so any web node can serve it. It cannot validate a wildcard. **The port-80 listener (2026-12-15)** follows the setting, not an operator toggle:
  - While ACME validates over HTTP-01, `syncHttpChallengeListener` records `{ port, names }` in `proxyConfig.acmeHttp`. That record is install-wide and only this service writes it; the proxy save and apply routes refuse it.
  - The renderer then emits a second `server` block: `listen <port>`, `server_name <the certificate's names>`, the challenge path proxied to Polaris, everything else 301 to HTTPS.
  - The names are listed, not a catch-all, because RHEL, Ubuntu and the nginx image each ship their own port-80 `default_server`.
  - Each web node's tick re-applies its own nginx (wrapper + managed mode) when its live file disagrees, so HA nodes converge within five minutes, and switching HTTP-01 off removes the block the same way.
  - A failed apply raises `cert_renewal.http_listener_failed` once and is retried hourly. Every apply leaves a `.bak` behind, so it is not retried every tick.
  - Without the wrapper the card reports `static`: the compose stack ships the block as `deploy/nginx/polaris-acme-http.conf`. Without managed mode it reports `needs-adopt` and Polaris does not touch nginx.
  - The HTTP-01 port (`acme.httpPort`, default 80) exists for a router that forwards 80 elsewhere. It may not be the HTTPS port.
  - Polaris never opens a firewall port.
- **DNS-01**: Cloudflare, Azure DNS, Route 53 or RFC 2136 (TSIG through `nsupdate`). Polaris waits until the zone's authoritative servers answer the record before telling the CA to look. **ACME DNS lookups** (owner decision 2026-12-15, on the ACME settings so it is clear the setting governs ACME's checks only, not any other DNS lookup in Polaris) picks the resolvers that find those servers and check the alias CNAME: public resolvers then this server's (default — right when an internal DNS server holds its own copy of the public zone), this server's only, or up to four custom addresses. When the authoritative servers cannot be reached from the server, Polaris waits a fixed two minutes instead.
- **Challenge alias** (owner decision 2026-12-11, for a public DNS host with no API, such as Namecheap): the operator creates, once, a permanent CNAME from `_acme-challenge.<name>` to `<name with dots as hyphens>.<alias zone>` (or a per-name override), where the alias zone is on a supported provider. Polaris writes only in the alias zone and never calls the original DNS host. The card lists each CNAME to create, and **Test** checks it through public DNS.
- **Test** registers the account and proves a throwaway challenge for each name (writes, sees and removes a TXT record, or serves and fetches a token) without ordering a certificate. It is audited.

DNS-provider secrets and the EAB HMAC are sealed like other integration secrets and are write-only through the API. Events and the API carry only whether a secret is set.

**Container installs.** `installServerCert` writes into `./state/nginx`. That works only because compose mounts the DIRECTORY at `/etc/polaris-nginx`: a single-file bind mount keeps the inode it was given, so a renamed-in file is never seen. `deploy/nginx/docker-entrypoint.d/40-polaris-cert-reload.sh` compares the pair's sha256 every 60 s and runs `nginx -t && nginx -s reload` on a change. A key-before-cert half state fails `nginx -t` and is retried next interval. The single container (Unraid) has no nginx in front of it, so the engine refuses to start there (409, no `POLARIS_PROXY_CERT_PATH`).

**A manual upload hands control back.** While the engine is on, `POST /cert/rotate` is refused (409) unless it carries `disableAutomatic: true`. A successful upload switches the source off and clears the engine's certificates, so its next tick cannot install its own certificate over the upload. The upload installs through `installServerCert`, the engine's own install-shape dispatch, so a container install without the wrapper can rotate by hand too (found in the live test 2026-12-15: before, it called the wrapper path directly and failed there).

**Changing the Rollover Threshold moves a change already staged (2026-12-15, found in the live test).** The threshold means "goes live with this many days left on the old certificate", so an operator who changes it means the change in progress too. Each tick recomputes the staged `rolloverAt` from the old certificate's expiry and, when it moved, records `cert_renewal.rescheduled`. If the new moment has already passed, the certificate goes live in that tick, with a warning, exactly like a late arrival. Saving the setting runs that tick at once.

**ACME connection and account failures say what to fix (2026-12-15, found in the live test against Pebble).**
- Before any order or Test, Polaris fetches the CA's directory once. An untrusted TLS certificate, an unresolvable name, a refused connection or a timeout fails at once and names the cause; an untrusted certificate points at Trusted Certificate Authorities on the same tab. Without this, acme-client spent about 75 s retrying and then reported "Cannot read properties of undefined (reading 'config')".
- If the CA no longer knows the stored ACME account (a CA rebuilt at the same address, a deactivated account), Polaris registers a new one once and records it, instead of failing every renewal with nothing on the card to clear it.

**The card (2026-12-15).** Server Settings → Web Server → **Automatic renewal** (`public/js/server-settings-cert-renewal.js`; canon in polaris-ui-canon → frontend-surfaces.md). It was built to the approved design canvas from 2026-12-11, plus the folder source.
- Owner decisions carried into the card:
  - The fields are named **Renewal Threshold** and **Rollover Threshold**. The rollover hint recommends half the renewal threshold.
  - A yellow line under the thresholds gives the agents' window and says that an agent offline through all of it must be reinstalled.
  - A failing renewal shows the yellow `badge-level-warning` pill with the amber card edge.
  - The ACME DNS lookups field sits on the ACME settings.
- While the engine is on, the HTTPS Certificate card's expiry pill follows the Rollover Threshold instead of the fixed 30 / 7 day bands.
- **Rotate certificate** asks "Turn off automatic renewal?" first, then sends `disableAutomatic`.
