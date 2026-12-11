# Domain model — users, roles, credentials, settings, dashboards, registries

Each entity below carries its CLAUDE.md definition + load-bearing invariant, followed (in the **Schema** and **Notes** parts) by the field-level schema dump and the extended notes that lived in the skill references (formerly ARCHITECTURE.md). `prisma/schema.prisma` is the source of truth for types; these are the semantics.

## Definitions and invariants

- **ApplicationMapLayout** — shared Application Map drag layout (TopologyLayout pattern, one global `view="global"` row, no per-site FK). Written via `PUT /application-map/layout` (`applicationMap=write`); embedded as `savedLayout` on `GET /application-map`; localStorage is the per-browser reader fallback. Single writer: `applicationMapService`.

- **ApiToken** — bearer tokens for external callers (e.g. SIEM quarantine, NOC kiosk); each token is bound to a Role and acts with that role's permission matrix.

- **AssistantConversation** / **AssistantMessage** / **AssistantReport** — the floating AI assistant's saved chats (business rule 95). A conversation belongs to exactly ONE user (`userId`, cascade) and is **owner-only** — every read and write is scoped to the session user, admins included, and someone else's id answers 404. Only `user` / `assistant` turns are stored (CHECK); **tool calls and their results never are**, so a stored thread cannot replay data its owner has since lost access to. A report is a **snapshot** of rows the `create_report` tool read from the database (never model text), capped at 5000. `integrationId` (SetNull) names the `llm` integration that answered last. Pruned after `Setting assistant.retentionDays` (default 90) of inactivity by the hourly `pruneEvents` job; capped at 200 per user. An answer's `preface` / `signOff` are the Efficiency Advisor's canned lines (rule 95(h)) — chosen by Polaris, kept OUT of `content` so they are never resent to the model.
- **AssistantMessageImage** — a screenshot pasted into a user turn (rule 95(l)): ≤ 4 per message, ≤ 3.5 MiB each, type sniffed from the bytes. Cascades with its message, so it follows the conversation's owner-only scope, retention and `/clear`. Stored so a reopened conversation shows it and a follow-up can refer to it; only the newest 4 across a thread are resent to the model. A user message may have empty `content` when it carries images.
- **AssistantSheet** — a spreadsheet of assets attached to a user turn (rule 205): the parsed header (`columns`) and cells (`rows`, text), the identifier-column `mapping`, one compact `results` entry per row (`assetListMatchService.RowMatch`: `r` result, `a` asset, `on` columns, `c`/`k` candidates, `n` notes) and the `summary` the model and the card read. Matched by Polaris, never the model. Cascades with its message (owner-only scope, retention, `/clear`). A user message may have empty `content` when it carries a sheet.
- **AssistantMemoryEntry** — one short sentence about a PERSON (their team, the sites they look after, how they like answers) that the assistant is given at the start of every turn that person starts (business rule 95(i)). Owner-only like a conversation; `userId` cascades. `source` is `assistant` (the model's `remember` tool, which may only store what the user typed that turn) or `user` (typed in the Memory drawer or with `/remember`). `text` is `VARCHAR(200)`; `assistantMemoryService` refuses addresses, links, credential-shaped and prompt-override text on every write path and caps a user at 25 entries / 2000 characters. Read only when `User.assistantMemory` is on.

- **SshHostKey** — trust-on-first-use pins for SSH **server** host keys, one row per dialed `(host, port)` — no Asset FK, since a host is often onboarded before it exists as an Asset. A changed key **refuses** the connection. Gated per credential by `SshConfig.verifyHostKey`. See business rule 21.
- **TlsCertPin** — business rule 113: trust-on-first-use pins of the TLS certificate an HTTPS server presented, one row per dialed `(host, port)` (`tls_cert_pins`, no Asset FK). `fingerprint` is the leaf certificate's SHA-256 (uppercase hex, no separators — `tlsCertPinService.normalizeFingerprint`), `subject` its CN for display. Written by `tlsCertPinService.verifyOrPinCert` for WinRM HTTPS, the firmware engines, the FortiOS / FortiManager transport (`tlsFetch`), the REST credential probe and authenticated HTTP checks when they do not verify a CA chain; a different certificate is refused before the secret-bearing request is written. `pendingFingerprint` / `pendingSubject` / `pendingSeenAt` (113(f)) hold the last refused certificate until it is trusted (`trustPendingCert`, exact fingerprint) or the old one comes back; `repinUntil` (113(g)) is the window after Polaris's own firmware upgrade in which a changed certificate is pinned without a person. Deleting a row (Pinned server identities) re-opens first-use trust for that endpoint.

- **Credential** — named SNMP / WinRM / SSH / REST API / HTTP credentials for monitoring probes. **`createdBy` is the ownership dimension of the `credentials` function key** (business rule 43): stamped once at create, never rewritten by an edit (so saving a row can't adopt it), and `null` means UNOWNED — every row predating the column, deliberately not backfilled, reachable only at `fullwrite`. The `http` type carries **authentication only** (`authMode` ∈ bearer/basic/digest/form) and deliberately has no "none" mode — see business rule 33. `form` (2026-09) is a **device admin login** — a switch or AP's own web-UI username + password, consumed only by the firmware repository (business rule 87); an HTTP-check widget refuses it and the probe never turns it into a header. Secret fields inside `config` are **encrypted at rest** by the Prisma extension in `src/db.ts` (business rule 20b) and masked on read at the API layer.
  `config.allowReboot` (boolean inside the config JSON, no column — business rule 115): this credential may sign a reboot. Accepted only on `ssh`, `restapi` and `http` in authMode `form` (`credentialService.validateConfig` → `validateAllowReboot`; refused on snmp / winrm, dropped when an http row leaves `form`, `false` is not stored). `credentialService.credentialAllowsReboot` is the one reader.

- **MibFile** — admin-uploaded SNMP MIBs used by `oidRegistry` + `vendorTelemetryProfiles`.

- **ManufacturerProfile** / **ManufacturerProfileMetric** / **ManufacturerProfileMetricOverride** / **ManufacturerCustomWidget** — operator-editable per-manufacturer telemetry profile + custom widget definitions. `widgetType` ∈ `gauge | line | value | table | state | http` (`value` = the latest reading as text, added 2026-10-23; switchable with gauge / line from the Manufacturer layout editor for a scalar symbol); `state` is a state probe (see `AssetStateSample`) and `http` is an HTTP check (business rule 33). Every widget type is gated by `modelPattern` — blank means every asset of that manufacturer.
- **ManufacturerProfile.widgetLayout** (`Json?`, migration `20261024010000`) — how the asset Manufacturer Profile tab arranges the profile's widgets, shared by every asset under it: the dashboard's column model `{ version: 1, columns: [{ id, width: 3|4|6|12, widgets: [{ id, height: 1|2|3 }] }] }`. NULL = the default auto-fit grid. Sanitized against the profile's own widgets on write AND on read (`manufacturerProfileService.sanitizeWidgetLayout`), so a deleted widget simply drops out; a widget the layout does not mention renders after it as its own 3-wide column. Since 2026-12-04 it may also carry `tables: [{ id, name, entity, widgets: [{ id, label }] }]` — widgets shown as COLUMNS of a table instead of as cards (business rule 202): `entity` is the table-with-history widget they are added to, null for a table of the members alone. Members must read rows (`type: "table"`, `widgetType` table or state), one table per widget, 8 per table, 24 tables; `columns` may be empty when tables exist.
- **AssetCustomWidgetEnable** — which widgets POLL which assets (business rule 130): `modelPattern` decides where a widget applies, a row here decides where it polls. Composite PK `(assetId, widgetId)`, both FKs cascade. `Asset.lastCustomWidgetAttemptAt` is the `customWidget` cadence's due anchor (rule 118); `lastCustomWidgetAt` stays the last success.

- **ManufacturerAlias** — vendor-name canonicalization map.

- **DeviceIcon** — operator-uploaded topology icon blobs (scope + key), served to the Device Map / topology renderer.

- **FirmwareImage** / **FirmwareCredentialBinding** / **FirmwareUpgradeRun** — the firmware repository for switches, access points and (2026-10-06) FortiGate firewalls (Server Settings → Repository; business rule 87). An **image** is one uploaded `.out`, bytes under `FIRMWARE_DIR` (`data/firmware`, never the public uploads dir), filed under a manufacturer › device type (`switch` / `access_point` / `firewall` only, CHECK) › model node; its identity — `platform` (the header's serial-prefix token), version parts, `build` — is parsed from the image header, and the MODEL NODE is only where it is filed: an asset is matched on `platform === platformFromSerial(serial)`, never on the model string. **A node holds at most one `primary` and one `backup`** (two partial unique indexes); a new upload becomes primary, the displaced primary becomes backup, the displaced backup is removed by the rotation. Only the primary is offered unasked. A **binding** names what signs in at manufacturer, device-type or model scope — one row per scope (three partial uniques), `model` requires `assetType` (CHECK), FK `SetNull` so a deleted credential's binding is SKIPPED by resolution rather than shadowing a wider one. Its `source` (2026-10-06) is `credential` — a device-admin login (an `http` Credential in authMode `form`), or on a firewall scope a `restapi` Credential — or `integration-token`: no Credential row (`credentialId` null, CHECK-enforced to firewall scopes only), resolved at run time to the FortiOS API token of the integration in `Asset.discoveredByIntegrationId`. A **run** is one flash: identity snapshotted so history survives rotation; at most one queued/running per asset (partial unique); `verifiedVersion` is what the device reported after reboot and is **never written onto `Asset.osVersion`** — projection owns that, via the scoped rediscover the run requests. A run that ended `failed` / `unverified` is re-checked daily (business rule 221, migration `20261211120000_firmware_run_recheck`): `recheckLastAt` (last check), `recheckEndedAt` + `recheckEndReason` (`reverified` / `primary-changed` / `superseded` / `no-version`; null = still re-checked); a reverified run becomes `succeeded` with result `reverified`. `notifyEmails` (2026-11-09, rule 93; empty = no email) is who is emailed that the run started — a booking's recipients when the job fires it, or the card's **Email notifications** box on a flash now — and, for a run with no booking, its outcome, claimed once through `notifiedAt` (`notifyError` records a failed send). `notifyRecipients` (JSONB) + `notifyChannelIds` (TEXT[]) — on the run AND on `FirmwareUpgradeSchedule`, `RebootRun`, `RebootSchedule` (migration `20261109160000_operation_notify_spec`) — are the picker spec behind `notifyEmails` and the email channels it goes out on (empty = the oldest enabled one); `operationNotifyService.targetFor` resolves the spec at each send and falls back to `notifyEmails`. `note` (TEXT, nullable; 2026-12-11, rule 93, migration `20261211130000_firmware_upgrade_note`) — on the run AND on `FirmwareUpgradeSchedule` — is the operator's optional **Notes** from the upgrade dialog, folded to one line and ≤ 500 by `utils/operationNote.ts → normalizeOperationNote()`; it is written into the `firmware.upgrade_started` / `upgrade_scheduled` / `upgrade_rescheduled` Events, and a booking hands its note to the run it fires. Never emailed.
- **FirmwareUpgradeSchedule** — a flash BOOKED for a date and time from the asset's Firmware card (business rule 93): the image approved by name at booking (`imageId`, FK `SetNull`, with `toVersion` snapshotted so the booking still names it after a delete), `scheduledFor` (an absolute instant), `notifyEmails` (lower-cased, de-duplicated, **never empty** — CHECK), and `status` ∈ `pending` / `started` / `cancelled` / `refused` / `missed` (CHECK). **At most one `pending` booking per asset** (partial unique). It is NOT a `FirmwareUpgradeRun` with a "scheduled" status: when the scheduler job fires it, `startFirmwareUpgrade` creates the run and links it back (`runId`, unique, `SetNull`). `error` says why it was refused / missed — or, while `pending` again after a `FirmwareRunConflictError`, what it is waiting for; `notifiedAt` is claimed before the results email is sent, so the outcome is emailed once; `notifyError` records a failed send. **Read by date range** — bookings by `scheduledFor`, runs by `startedAt`, each with a plain `@@index` (migration `20261014130000_operations_calendar`) — by `services/operationsCalendarService.ts` for the Events page's Calendar tab, which draws a booking that ran as ONE item carrying its run's outcome; the same holds for the reboot pair below.
- **RebootRun** — one reboot of one asset, now or booked (business rule 115): `method` (`fortigate-rest` | `fortigate-ssh` | `controller-switch` | `controller-ap` | `device-rest` | `device-ssh` | `agent`), `viaAssetId` (the controlling FortiGate a managed switch / AP was restarted THROUGH), `authority` (what signed it, as the operator saw it — a credential name, "Integration API token (<name>)" or "Polaris Agent"; `credentialId` is a plain id, no FK, so a deleted credential never erases who did what), `status` ∈ `queued` / `sending` / `rebooting` / `succeeded` / `failed` / `unverified` (CHECK), `stage` (sending / down / up / verifying), a capped `log`, `bootTimeBefore` (the boot time read just before the send — what "it really rebooted" is compared against), `note` (why it was rebooted, rule 115(d) — the operator's reason for a reboot-now, the booking's for a run it fired; ≤ 500 chars, one line, null when nobody said; migration `20261026120000_reboot_note`). **At most one active run per asset** (partial unique on `status IN (queued, sending, rebooting)`). `unverified` = the send was answered but no proof (boot time advanced, controller drop + rejoin, port down-then-up, agent `bootTime`, `Asset.lastRebootAt`) ever followed. Written only by `services/rebootService.ts`. Read by `startedAt` range (plain `@@index([startedAt])`) by `services/operationsCalendarService.ts` — the Events page's Calendar tab.
- **FirmwareGroupSchedule** / **FirmwareGroupMember** — a GROUP firmware upgrade (business rule 122): one controlling FortiGate (`gateAssetId`) and the FortiSwitches / FortiAPs behind it, booked together from the Assets bulk bar's Upgrade button for one `scheduledFor`, with a `concurrency` (1–10, CHECK) and `notifyEmails` (CHECK ≥ 1). `status` ∈ `pending` / `running` / `completed` / `cancelled` / `missed` / `refused`; **at most one pending / running group per gate** (partial unique). Each member row is one selected device — `planned` … `upgraded` / `already-current` / `failed` / `unverified` / `skipped` (with `skipKind` health / subtree / cancelled / timeout) / `dropped` (already current, no image, HA member, no address, no login) — carrying its `depth`, `ancestorIds` and `mclagPeerIds` snapshot and, once started, the `runId` of an ordinary `FirmwareUpgradeRun`. A member of a live group cannot get a `FirmwareUpgradeSchedule` of its own. Read by `services/operationsCalendarService.ts` as one Calendar item on the gate.
- **RebootSchedule** — a reboot BOOKED for later (business rule 115): the `FirmwareUpgradeSchedule` shape minus `imageId` / `toVersion` — `scheduledFor`, `notifyEmails` (CHECK cardinality ≥ 1), `notifyCc` / `notifyBcc` (default empty; set only by an automation's booking — its action's Cc/Bcc resolved to addresses at fire time — and either one turns the per-recipient results fan-out into ONE message; migration `20261016010000_reboot_schedule_cc_bcc`), `note` (why, rule 115(d): typed by the operator, `Automation "<rule name>"` on an automation's booking; copied onto the run when it fires and printed as "Reason" in the results email; migration `20261026120000_reboot_note`), `status` ∈ `pending` / `started` / `cancelled` / `refused` / `missed` (CHECK), `runId` (unique, `SetNull`) linked when the job fires it, `error`, `notifiedAt` (claimed before the results email), `notifyError`. **At most one `pending` booking per asset** (partial unique). Booked by an operator or by the `reboot` automation action (`createdBy` `automation:<rule name>`, rule 115(c)). A pending booking is cancelled automatically (`cancelledBy` = who rebooted it, or `system:reboot`; `error` = why) when the device reboots some other way — a reboot-now succeeds or monitoring detects a reboot (rule 115(b)). Written only by `services/rebootScheduleService.ts`, `services/rebootScheduleCancel.ts` (that cancel) and `rebootService.startReboot` (sets `runId`). Read by `scheduledFor` range, every status (plain `@@index([scheduledFor])`), by `services/operationsCalendarService.ts` — the Events page's Calendar tab.

- **UserPasskey** — one registered WebAuthn credential on a local account. The row holds only what verifying a later assertion needs (credential id, COSE public key, signature counter, transports) plus what an operator deciding whether to rely on it needs to see (name, last used, whether it syncs through a credential manager). It is a credential, not a device: the same security key registered by two people is two rows. Whether a passkey may sign in on its own, act as a second factor, both, or nothing is the install-wide `passkeyConfig` Setting, never a property of the row — see `polaris-api-rbac` for the endpoints and business rules 63–64.
- **UserDevice** — one browser an account has signed in from (business rule 212). Identified by a long-lived random `polaris_device` cookie, of which only the SHA-256 is stored; the label is guessed from the user agent for display. Whether it is signed in is read live from the session table. Sign out ends its sessions and keeps the row; Remove deletes it, so its next sign-in is a new device. `status` is `pending` / `active` / `revoked` (rule 212(b)): with `POLARIS_DEVICE_GATE=on` only an active, unexpired device of the signed-in account sees data; revoked is final and rows are never deleted (Remove now revokes, kind `removed`). Its token renews at half-life (`previousTokenHashes`, at most 3, each accepted for the grace period) and `expiresAt` slides; `thumbprint` is fixed at creation.
- **DeviceEnrollmentCode** — a one-time code an administrator (or the host command `npm run device:enroll-code`) issues for one named account (rule 212(b)). Typed into a browser signed in as that account, it registers the browser as an ACTIVE device, skipping approval. Works once, expires after 15 minutes; only the SHA-256 of the normalised code is stored.
- **User** / **Role** — dynamic-role RBAC; `User.roleId` → `Role`; permissions matrix on Role over 35 function keys. `User.notificationPreference` (`email` | `push` | `any`, default `email`) is the account's own answer to how it wants to be alerted — stored here rather than per browser so a sign-in on a new device knows to enroll or un-enroll itself; see business rule 39. `User.timezone` (an IANA name or the literal `auto`, default `auto`) is the zone this account reads times in, and `User.detectedTimezone` (nullable) is the zone its BROWSER last reported — client-posted on boot, never operator-set and never offered as a choice. The pair exists because an alert EMAIL has no browser to ask: `auto` resolves explicit-choice → detected → server zone, so an operator who never opens the picker still gets mail on their own wall clock instead of a UTC-clocked host's. Both are free-form TEXT, not an enum — the tz database moves on its own schedule and an unresolvable name degrades to `auto` on READ (`normalizeUserTimezone`) rather than failing a render or a send. `User.hiddenMapRegionIds` (TEXT[], default empty; migration `20261028120000_user_hidden_map_regions`) is the MapRegion ids this account hid with the Device Map Regions panel's eyes — on the User rather than in a browser so the desktop map and the phone's Map tab hide the same regions and the same FortiGates. `User.conflictScope` (TEXT, default `all`; migration `20261209000000_user_conflict_scope`; business rule 141 (g)) is `all` | `mine` — the Events Alerts panel's My conflicts / All conflicts choice, on the User because `GET /conflicts/count` counts by it for the badge, the sidebar Events dot and the Conflict Queue widget; a view preference (no Event), read through the lenient `normalizeConflictScope` in `conflictResolutionService` (anything but `mine` is `all`). `User.themePreference` (JSONB, nullable; migration `20261208200000_user_theme_preference`; business rule 216) is the theme this account chose in the Themes dialog — `{set:"default",variant}`, `{set:"erdtree",hour}` or `{set:"custom",base,colors}` (five `#rrggbb` grounds plus an optional `text`; absent = automatic) — on the User so the desktop and the phone paint the same theme; NULL = never chosen, and the Setting `ui.defaultTheme` (the same shapes plus `variant:"auto"`) applies instead. Validated on read and write by `normalizeThemePreference` in `userThemeService`. `lastFirmwareNotify` / `lastRebootNotify` (JSONB, null by default; migration `20261109160000_operation_notify_spec`, which replaced the plain lists of `20261109140000_user_last_notify_emails`; rules 93 / 115(e)) are the recipient spec — To / Cc / Bcc as the automations' picker builds them — and the email channels this user last sent a firmware upgrade's / a reboot's notifications with; `operationNotifyService.rememberNotifyFor` writes them from a start / booking / change made with a spec, `defaultNotifyFor` pre-fills the next dialog from them. Never read for another user. A view preference only (no Event, no admin surface, `userMapViewService`): it narrows what a map DRAWS, never what the account may read. No FK — a deleted region's id is simply never matched, and the lenient `normalizeHiddenMapRegionIds` (dedupe, ≤128 chars, cap 500) runs on read and write. `Role.grantReviewNeeded` (business rule 114(i)): set by migration `20261014010000_role_grant_review` on a custom, non-admin-equivalent role holding `write` on a key the September 2026 RBAC migrations redefined; cleared by saving its permissions or `POST /roles/:id/grant-review`. Nothing reads it for authorization — it only lists the role for review. `grantReviewNeeded` is also set on the editable built-ins (networkadmin / assetsadmin / user) by `20261015000000_role_grant_review_builtins` where a five-key cell is `write` and differs from what that built-in ships with (rule 114(i)). Deleting a User rewrites the `createdBy` ownership stamps it left on Subnet / Reservation / Credential / Contact to `deleted:<username>#<id8>` (rule 48(e), userOwnershipService). `User.disabledAt` / `disabledBy` (migration `20261103150100_user_account_disable`; null = active): an administrator's **Disable account** (business rule 140) — refused at `stampLoginSession` on every sign-in path, ended by the session recheck, never counted toward the last-admin guard, and its saved folders / filters / dashboards released exactly as a delete releases them (`savedOwnershipService.releaseUserOwnership`). An SSO sign-in never clears it; only `POST /users/:id/enable` does, and nothing released comes back. `User.isDefaultAdmin` (BOOLEAN, default false; migration `20261204140000_user_default_admin`; business rule 207(a)) marks the install's default administrator — set by `firstAdminService.ensureFirstAdmin` and the first-run wizard, backfilled on a local `admin` holding the built-in admin role. Its role cannot be changed and it cannot be deleted (409); it can be disabled.

- **GroupMapping** — IdP group → role + tags map for OIDC / LDAP / SAML SSO login (`provider` + `groupKey`; nullable `roleId` for tags-only mappings).

- **ManagedAgent** — Polaris Agent install record per Asset (os/arch, version, install credential, cert-pin set for dual-pin rotation, curated `installScriptId`). `privilegeTier` (Linux-only) selects the systemd unit: `unprivileged` (hardened) or `ptrace` (that unit plus `CAP_SYS_PTRACE` **and** `CAP_DAC_READ_SEARCH` — **both are required**; SYS_PTRACE alone collects zero rows). Unit text is written only at install/reinstall, so pre-fix ptrace agents need a reinstall; the agent reports its actual CapEff on heartbeat so the UI shows the VERIFIED state. Full root was retired with service control.
  Reboot opt-in (business rule 115, migration `20261013200000_reboots`): `rebootEnabled` (Boolean, default false — the operator's opt-in; the server sends a reboot command only when set), `rebootCapable` (Boolean? — what the agent REPORTS on heartbeat: the host marker is present and the OS will let it reboot; null = not reported since the last toggle), `bootTime` (DateTime? — the host's boot time from heartbeat, the agent run's proof).

- **UserDashboard** — per-user dashboard layout (widget set + positions), v3: several NAMED dashboards (the tab strip) each holding a column stack.

- **SavedDashboard** — a named, optionally SHARED snapshot of ONE dashboard canvas (Dashboard → **Dashboards ▾**): `SavedTableFilter`'s model applied to the dashboard, so `ownerId` is SetNull (a published screen outlives its author, `ownerName` being the surviving label), the name is the overwrite key, and the `layout` blob is re-validated on every write because it is replayed into other operators' browsers. **One row is ONE dashboard, not a whole layout** — a published dashboard is one screen, which is what a wallboard shows and what the Dashboard page loads into the current tab, or from the row's ⊞ as one new TAB (a COPY with fresh widget instance ids, so editing it never rewrites a row that may be someone else's — the `UserTableTabs` rule). Two things have no parallel in saved filters. It carries its **own function key** (`savedDashboards`) rather than riding a page's gate, because the Dashboard page has no key to inherit — it is gated per WIDGET; and a `public` row is what the **unauthenticated Dash wallboard** can load, which is why publishing is `write` while keeping a private one is only `read` (the ungated `/me/dashboard` already stores the same layout, so there is nothing to withhold). A wallboard shows a published dashboard LIVE rather than copying it — as a LINKED tab of its localStorage layout (`published: {id, name, ownerName, updatedAt}` + the last copy of the columns), re-read on a 5-minute poll that re-renders only when `updatedAt` moves — and can never save one at all: that listener is GET-only app-wide, so its own layout stays in localStorage. The column/widget shape + caps live in `utils/dashboardLayout.ts`, shared with `/me/dashboard` so a canvas one surface accepts is always renderable by the other.

- **UserTableTabs** — per-user list-page tabs (the Assets page tab strip), one row per `(user, scope)`, each tab carrying its own filter+sort state. A tab opened from a preset keeps only a REFERENCE for its label — editing it never writes back, since the preset may be someone else's. A tab may additionally pin one preset as its **base filter** (`defaultFilterId` + `defaultFilterName` + `defaultState`), the view it RESETS to — which is what makes filtering *inside* a saved filter survivable, and which swaps the page-controls row's "Clear Filters" for **"Reset Filter"** while it is set. `defaultState` is a SNAPSHOT and is the single truth for "this tab has a base" (a label with no snapshot is normalized away), so a preset deleted by its owner can never cost a tab its way back; the client re-syncs the snapshot from the live preset every time it lists them, which is how an edit to the preset reaches the tabs based on it. A tab also owns its **favorites** (`favoriteIds`, capped at `MAX_TAB_FAVORITES` = 500) — the starred rows that float to the top of THAT view. They live here rather than in localStorage (where the blocks / subnets / widget-library stars still live) because a favorite is part of a view, and a view follows the operator across browsers; `public/js/favorites.js` grew a **provider seam** (`registerFavoritesProvider`) so the Assets page's existing star / query call sites resolve to the active tab with no page-side change. `favoriteIds: null` means "predates per-tab favorites" and is the one moment the client may seed the tab from the legacy per-user localStorage set — normalizing it to `[]` would let a second browser re-seed tabs the operator had since curated. A tab likewise owns its **column order** (`columnOrder`, capped at `MAX_TAB_COLUMNS` = 200) — the `setupColumnLayout` permutation of the movable columns, under the same null-vs-`[]` seeding rule. Order is per VIEW because an operator arranges the columns each view is about; column widths and hidden columns are per SCREEN and stay in this browser's `polaris-prefs-assets-*` blob. Strictly per-caller, no Event audit, cascades with the user. Absent row = the default single tab.

- **SavedTableFilter** — a named, optionally SHARED snapshot of one list page's filter + sort state. `scope` names the table and maps to the RBAC key that already gates that page — no new permission key. `state` is re-validated on every write because a public preset is replayed into other operators' browsers. `ownerId` is SetNull, so a shared preset outlives its author.
- **SavedFolder** — a nested folder of saved filters (`kind` `filter`, `scope` = the table) or saved dashboards (`kind` `dashboard`, `scope` `dashboards`), business rule 140. Private or public and OWNED like the items it holds; each row keeps its own visibility, so an item or folder whose parent a viewer cannot see is drawn at the top level. Deleting one moves its contents up a level (`deleteFoldersReparenting`) — nothing inside is deleted. ≤8 deep, 200 per user per kind + scope.
- **Saved-item ownership** (business rule 140) — `SavedFolder`, `SavedTableFilter` and `SavedDashboard` share four columns: `ownerId` (a USER), `ownerRoleId` (FK → Role, SetNull — every holder), `ownerRegion` (a bare region name — every user whose effective region scope names it; an unrestricted user does not count), or none = OWNERLESS (only a fullwrite holder of the page's key manages it). `ownerName` is the current owner's display snapshot, kept when the owner goes so an ownerless row reads "was <name>". Only the owner edits / moves / deletes / re-owns — fullwrite no longer deletes someone's OWNED public row. `savedOwnershipService` is the one decider.

- **CableRunLink** — which ArcGIS lines a device link is drawn through (business rule 188(a)): `siteId` → the FortiGate asset (cascade), `pathKey` (the link's Topology path key `<kind>|<source>|<target>[#n]`), `runIds` (ordered feature references `<layerId>/<featureId>` — a configured ArcGIS line layer's id and its identity-field value), `updatedBy`, `updatedAt`; unique `(siteId, pathKey)`; table `cable_run_links`. Polaris-only layout — ArcGIS is only read. The `CableRun` model (Polaris-drawn runs, rule 184) was dropped by migration `20261116120000_arcgis_read_only`, which also emptied this table.
- **TopologyView** — a named, SHARED per-site Device Map view with exactly ONE mode (`layer2` / `topology` / `room`), its shown asset types and that mode's content (background + polygons + floor layers, or a room's racks + junction boxes and what is placed in them — a device in one place; rule 156 converted the former `rack` / `wall` modes). One lazily materialised default per site. A mode change resets the view (rule 149); a polygon placement's location codes are written to asset descriptions on Save (rule 148). Single writer: `topologyViewService` (rule 147).
- **TopologyBackgroundImage** — an uploaded Topology-view background image, or the SVG Polaris drew from an imported DXF with what it read in `cad` (rule 182; copied onto a layer background only from the row), bytea, cascades with its view and site; served only through the authenticated topology background GET (an SVG with a sandboxing CSP). Single writer: `topologyViewService`.
- **TopologyLayout** — SHARED Device Map topology node positions, one row per (siteId, view). Written full-replace by operator drags (gated `deviceMap=write`, last-write-wins); server layout wins over the per-browser localStorage fallback. Cascades with the site Asset. **Two blobs, and the second is what makes Reset a choice**: `positions` is the LIVE layout every drag rewrites, `savedPositions` (+ `savedBy`/`savedAt`) is the operator's RESTORE POINT, written ONLY by the explicit Save (`POST …/layout/checkpoint`) and never by a drag — a drag is not a decision, and letting one overwrite the restore point would leave nothing to reset to. So Reset has two destinations: **last save** (copy the restore point back over the live blob, keeping the restore point so it can be used again) and **baseline** (clear the live blob and re-run the column solver). A baseline reset **empties** a row that carries a restore point rather than deleting it — an operator who resets to baseline must still be able to change their mind — and deletes one that does not, which is the pre-checkpoint behavior. `positions: {}` restores nothing at render, which IS the baseline. NULL `savedPositions` = never saved, which is every pre-existing row (nothing is backfilled) and what greys out "Reset to last save".

- **Event** — audit log, 7-day rolling retention. Four per-asset **change events** (`asset.firmware.changed` / `asset.switch_port.changed` / `asset.wireless_ap.changed` / `asset.gateway_firewall.changed`) are written edge-triggered and **unconditionally** (except roams — `asset.wireless_ap.changed` only while an automation uses its trigger, 2026-11-09), never behind the `change.*` subscription gate. Row builders are pure and centralized in `eventLogService`; discovery emits them from an end-of-run baseline, because coarse-then-corrected phases ping-pong within a single run. `asset.firmware.changed` additionally has a MONITOR-path writer — `adoptSysDescrIdentity`, for a device whose vendor publishes a sysDescr format Polaris can read (`utils/snmpDescrIdentity.ts`) — which has no run to baseline against and so compares against the stored row, leaning on `computeFirmwareChange`'s rule that a first learn is not an upgrade.

- **Setting** — key-value config store (`manualMonitorSettings`, `sampleRetention`, `mapRegions`, `mapRegionRetiredNames`, `branding`, `backupSchedule`, `reservationMacPlaceholder`, `loginAccessConfig`, `dashConfig`, `apiDocsConfig`, `agentEventLog`, `operationNotifyPolicy` (`{ required, recipients }` — business rule 217), etc.). Secret-bearing rows are encrypted at rest (business rule 20b). `assetSourcePriority` orders learned-location precedence (business rule 22); `reservationMacPlaceholder` is the synthetic-MAC OUI (business rule 26).

- **Tag** / **GeocodeCache** — registry tables. The `Tag` registry is the `tags` permission key (2026-11-03: read on every role, write to change it or to put a tag on any record). `Tag` carries an optional **auto-assignment device filter**; when set, `tagAssignmentService` keeps the tag synced onto matching assets (managed sync — adds AND removes on drift). The shape is `assetCondition` — the SAME nested AND/OR condition tree the automations device filter and `Contact.assetCondition` store, edited in the same shared `PolarisConditionBuilder` and evaluated by the same `evaluateScopeCondition` — which superseded the flat `criteria` blob it shipped with (still READ, one shape live per row, folded forward by `criteriaToCondition` + the `migrateTagFilterShape` one-shot; an `integration` rule is the one thing the tree can't express, so a blob carrying it stays on the legacy predicate). Two asymmetries with `Contact`: an **empty tree is NO filter, never "all devices"** (a tag has no All-devices control, so an empty tree could only come from a half-built form and honoring it would tag the whole fleet on save), and a **decommissioned asset is skipped unless the filter mentions status**. The **"Map Regions" category is locked to the Device Map** — the registry refuses creating a tag in it or moving one in, and a tag in it may not carry a filter, since `RegionTagAssignment` already manages those names and a second managed-sync engine on the same string would undo the first every cycle. **Default tags:** migration `20261011200000_priority_severity_tags` seeds five manual tags in category **Priority**, one per `SEVERITIES` value (Notice / Informational / Warning / Serious / Critical), `ON CONFLICT (name) DO NOTHING` — an operator's same-named tag in any category wins, and a deleted default stays deleted. `20261012120000_priority_tags_severity_colors` then sets each one still on its seeded name, category and hex to a **severity reference** — `Tag.color` is a `#rgb`/`#rrggbb` hex OR `severity:<level>` (writers go through `normalizeTagColor` in `utils/tagNormalize.ts`; anything else is a 400), and the browser paints a reference with that severity's theme token (`tagColorCss` in `public/js/app-tags.js`), the same token `chart-severity.js` bands with, so the tag matches its severity on every theme where one hex could not. **`Tag.builtIn`** (business rule 136, migration `20261028130000_builtin_priority_tags`) supersedes "ordinary manual tags" for those five: the migration adopts a same-named row (category → Priority, colour → `severity:<level>`, id / filter / carriers kept), re-creates a missing one, and sets `builtIn = true`; a renamed default stays an ordinary tag. Set by migration only; `PUT /server-settings/tags/:id` refuses a changed name / category / colour (`assertBuiltInFieldsUnchanged`, any caller) and `DELETE` refuses the row — only the device filter is writable. The names and their severities live in `utils/priorityTags.ts → PRIORITY_TAGS`. **TagAutoAssignment** is the per-(tag,asset) provenance table that lets managed sync strip auto-applied copies without touching a hand-applied copy of the same tag. **RegionTagAssignment** is the same pattern for `region:` tags, keyed by region id so a rename doesn't disturb it. **DirectoryContactSource** is that pattern again for the address book: one row per (integration, directory object) the GAL sync created, so a reconcile deletes only what it wrote and a hand-added row (which never has one) survives forever. A person in BOTH directories owns ONE Contact with TWO provenance rows, and the Contact dies only when its last one goes; the Contact is PROJECTED from the set rather than last-writer-wins, so two directories that disagree can't ping-pong it. **No FK on `integrationId`, deliberately** — a cascade would strip the provenance and strand the rows it justified.

---

## Schema

```
ApiToken                        -- Long-lived bearer tokens for external callers (e.g. SIEM quarantine)
  id            UUID PK
  name          String @unique
  tokenHash     String            -- argon2id of the raw token; never returned in API responses
  tokenPrefix   String            -- first 16 chars (polaris_ + 8 chars) for fast candidate lookup
  roleId        String FK->Role   -- the Role whose permission matrix this token acts with (Restrict: roleService refuses deleting a role bound to any token)
  integrationIds String[]         -- FMG/FortiGate ids this token may target. REQUIRED + non-empty when the bound role grants assetsQuarantine >= write; empty otherwise. The quarantine service drops sightings whose integration isn't in this list before pushing, and refuses release/verify outright if the existing quarantine touches integrations outside the token's scope (partial release would leave Polaris flipped to active while orphan entries linger on out-of-scope gateways). Validated at create-time: each id must exist and be type fortimanager or fortigate.
  trustedHosts   String[]         -- source addresses the token is accepted from: bare IPv4/IPv6 addresses or CIDRs (IPv4 CIDRs stored with host bits zeroed), max 64, matched against the trust-proxy-resolved req.ip by utils/ipAllowlist.ipMatchesAllowlist. EMPTY = any source (the default; every token minted before migration 20261007000000_api_token_trusted_hosts). A correct token from outside a non-empty list is refused 403 (apiTokenService.verifyToken → untrusted_host), never accepted, and does not bump lastUsed.
  createdBy     String
  createdAt     DateTime
  expiresAt     DateTime?
  lastUsedAt    DateTime?
  lastUsedIp    String?
  revokedAt     DateTime?
  revokedBy     String?
  -- Wire format: Authorization: Bearer polaris_<32-char-base64url-tail>
  -- Raw token shown ONCE at creation (POST /api-tokens); only the hash is stored.
  -- Role cutover (migration 20260706000000) replaced the prior scope strings
  -- (assets:read / dashboard:read / assets:quarantine); legacy tokens were
  -- mapped onto seeded api-* roles with matching matrices.

AssistantConversation           -- One AI-assistant chat thread (business rule 95). Owner-only.
  id            UUID PK
  userId        String FK->User (Cascade)       -- the ONLY user who may read it
  integrationId String? FK->Integration (SetNull) -- the llm integration that answered last
  title         String @default("New conversation") -- set from the first question, renamable
  createdAt     DateTime
  updatedAt     DateTime @updatedAt             -- bumped per turn; retention clock
  @@index([userId, updatedAt]); @@index([updatedAt]); @@map("assistant_conversations")

AssistantMessage                -- One turn. Tool calls / results are never stored.
  id             UUID PK
  conversationId String FK->AssistantConversation (Cascade)
  role           String         -- "user" | "assistant" (CHECK assistant_messages_role_check)
  content        Text           -- the question, or the answer as streamed (partial when stopped)
  toolsUsed      Json @default("[]") -- [{ name, label, ok }] — which lookups ran, for the chips
  stopped        Boolean @default(false) -- cut off by Stop / a dropped connection / a failure mid-answer
  preface        String?        -- Efficiency Advisor line shown as the first lookup started (rule 95(h)); null when off / no lookup / withdrawn on an outage
  signOff        String?        -- Efficiency Advisor line shown under the answer (rule 95(h)); never part of `content`, never resent to the model
  createdAt      DateTime
  @@index([conversationId, createdAt]); @@map("assistant_messages")

AssistantReport                 -- A downloadable table the create_report tool built (rule 95(c)).
  id          UUID PK
  messageId   String FK->AssistantMessage (Cascade)
  title       String
  columns     Json              -- [{ key, label }]
  rows        Json              -- [{ [key]: value }] read from the DB, never from model text; ≤ 5000
  rowCount    Int
  truncated   Boolean           -- more rows matched than the cap
  formats     String[]          -- downloads the card offers (csv / pdf / md): the ones the user asked for; empty = all three (every pre-2026-10-27 row)
  generatedAt DateTime
  @@index([messageId]); @@map("assistant_reports")

AssistantMessageImage           -- A screenshot pasted into a user turn (rule 95(l)). Owner-only through its conversation.
  id          UUID PK
  messageId   String FK->AssistantMessage (Cascade) -- gone with the message: retention, /clear and delete need nothing extra
  mimeType    String            -- image/png | image/jpeg | image/webp | image/gif, SNIFFED from the bytes, never the upload's claim
  bytes       Bytes             -- ≤ 3.5 MiB; read only one at a time (the image GET) or for the ≤4 being resent, never on a list
  sizeBytes   Int
  position    Int @default(0)   -- order within the message (≤ 4 per message)
  createdAt   DateTime
  @@index([messageId]); @@map("assistant_message_images")

AssistantSheet                  -- A spreadsheet of assets attached to a user turn (rule 205). Owner-only through its conversation.
  id          UUID PK
  messageId   String FK->AssistantMessage (Cascade)
  fileName    String            -- the upload's base name, control characters removed, ≤ 200
  sheetName   String?           -- the workbook worksheet this row holds (one row per worksheet with data, createdAt stepped 1 ms in workbook order); null for a CSV
  columns     Json              -- string[]: the header row, made unique and non-empty
  rows        Json              -- string[][]: every data row as text (≤ 25 000; ~1.2 MB at 10 000 × 8)
  rowCount    Int
  mapping     Json              -- { [column]: "hostname" | "ip" | "mac" | "serial" | "assetTag" } — detected, or set by rematch_sheet
  results     Json              -- one RowMatch per row, aligned with rows; asset facts are NOT stored (read at request time)
  summary     Json              -- SheetSummary: counts by result, matchedOn, decommissioned, withDifferences, mapping, matchedAt
  matchedAt   DateTime?
  createdAt   DateTime
  @@index([messageId]); @@map("assistant_sheets")

AssistantMemoryEntry            -- One line of a user's assistant memory (rule 95(i)). Owner-only.
  id        String   PK uuid
  userId    String   FK->User (Cascade)
  text      String   VARCHAR(200)   -- content-filtered on every write (assistantMemoryService.checkMemoryText)
  source    String   default "assistant"  -- "assistant" | "user"
  createdAt DateTime
  @@index([userId, createdAt]); @@map("assistant_memory_entries")

Credential                      -- Named credentials for monitoring probes (SNMP / WinRM / SSH)
  id            UUID PK
  name          String @unique
  type          String          -- "snmp" | "winrm" | "ssh"
  config        Json            -- Type-specific:
                                --   snmp v2c: { version: "v2c", community, port? }
                                --   snmp v3:  { version: "v3", username, securityLevel, authProtocol?, authKey?, privProtocol?, privKey?, port? }
                                --             authProtocol: "MD5" | "SHA" (SHA-1) | "SHA224" | "SHA256" | "SHA384" | "SHA512"
                                --             privProtocol: "DES" | "AES" (AES-128) | "AES256B" (Blumenthal draft) | "AES256R" (Reeder draft / Cisco)
                                --   winrm:    { username, password, port?, useHttps? }
                                --   ssh:      { username, password? | privateKey?, port? }
  -- Sensitive fields (community, authKey, privKey, password, privateKey) are stored plaintext and masked
  -- on every GET; PUT preserves the stored value when the caller resubmits the mask sentinel.

User
  id            UUID PK
  username      String @unique
  passwordHash  String
  roleId        String         -- FK Role; onDelete: Restrict (cannot delete a role that has users)
  role          Role           -- joined Role row, joined on every list/get response
  -- Per-user region scope. Empty = unrestricted (matches pre-cutover default).
  -- Effective regions for a session are `union(user, group-derived)` (a Role carries none since 2026-11-03).
  -- Operator-set; group-derived tags are NEVER written here.
  regionTags    String[]       @default([])
  otherTags     String[]       @default([]) -- Per-user free-form ("other") tag scope; second dimension parallel to regionTags, same union semantics.
  authProvider  String          -- "local" | "azure" | "oidc" | "ldap"
  azureOid      String? @unique -- Azure AD Object ID (SAML)
  oidcSubject   String? @unique -- OIDC `sub` claim (stable per-user id for OIDC re-discovery)
  ldapUid       String? @unique -- LDAP objectGUID hex (stable per-user id for LDAP re-discovery)
  ssoGroups     String[]       @default([]) -- Last-seen normalized IdP group keys from the most recent SSO/LDAP login. Lets GET /auth/me re-resolve group→tags dynamically without re-contacting the IdP. Empty for local accounts.
  displayName   String?
  email         String?
  lastLogin     DateTime?
  totpSecret      String?       -- Base32 TOTP secret (null = not enrolled)
  totpEnabledAt   DateTime?     -- Null = not enabled; set on first valid confirm code
  totpBackupCodes String[]      -- argon2id-hashed single-use recovery codes
  totpLastStep    Int?          -- last 30-second TOTP step accepted; a step <= this is a replay (rule 108); null until first use, reset when the secret changes
  assistantEfficiencyAdvisor Boolean @default(false) -- (`assistant_efficiency_advisor`) the AI chat window's "Efficiency Advisor" checkbox (rule 95(h)); on the USER so it follows them across browsers; set via PUT /assistant/preferences
  assistantMemory Boolean @default(true) -- (`assistant_memory`) the chat window's "Remember things" switch (rule 95(i)): off withholds the memory block AND the remember/forget tools, without deleting entries; set via PUT /assistant/preferences
  passkeys        UserPasskey[] -- Registered WebAuthn credentials (local accounts only; cascade delete)
  devices         UserDevice[]  -- Browsers this account has signed in from (rule 212; cascade delete)
  deviceEnrollmentCodes DeviceEnrollmentCode[] -- one-time device codes issued for it (rule 212(b); cascade delete)
  needsRoleReview Boolean       -- Flipped true the first time the user logs in (User.lastLogin transitions null → set) — at the password step for local accounts, in `ssoProvisioning.provisionExternalUser` for SSO/LDAP — EXCEPT for users whose role is already `admin` (an admin reviewing their own role is redundant; this keeps the seed admin's first login on a fresh install from triggering a self-notification). Drives the admin-only "new user logged in" panel in the sidebar (#role-review-status, rendered above #query-status). Auto-cleared when an admin PUTs /users/:id/role (implicit review) or DELETEs /users/:id/role-review (explicit Dismiss). Dismiss is global — clearing the flag hides the row for every admin at once. SSO and LDAP logins (SAML, OIDC, LDAP, Entra App Proxy — all through `ssoProvisioning`) set it on auto-provision (group-resolved role, else `readonly`) and on the first-ever login of an existing account unless that user was `admin` AND is still `admin` after the group-resolved role is applied (2026-11-16): a first login whose groups move the role onto admin, or off it, is flagged.

UserDevice                      -- One browser an account has signed in from (rule 212)
  id            UUID PK
  userId        String FK → User (cascade delete)
  tokenHash     String          -- SHA-256 of the polaris_device cookie; @@unique([userId, tokenHash])
  label         String          -- guessed from the user agent ("Safari on iPhone")
  name          String?         -- operator / owner rename; shown instead of label
  userAgent     String?         -- last seen, capped at 512
  status        String @default("active") -- "pending" | "active" | "revoked" (rule 212(b)); @@index
  authProvider  String?         -- the sign-in path that registered it
  firstSeenAt / lastSeenAt  DateTime -- lastSeenAt refreshed at most every 5 min per session
  lastIp        String?
  lastSessionId String?         -- @@index; lets a sign-in's parallel first requests share one row
  previousTokenHashes Json @default("[]") -- [{hash, acceptUntil}] newest first, at most 3: renewal grace (rule 212(b))
  thumbprint    String          -- "a3f9-1c22" from the FIRST token hash, fixed for life (rule 212(a))
  tokenIssuedAt DateTime        -- when the current token was minted
  currentTokenSeenAt DateTime?  -- first use of the current token; null while a previous token arrives = re-issue
  expiresAt     DateTime        -- the current token stops working unless renewed (lifetime 90 days by default)
  approvedBy / approvedAt       -- a username, or "code:<issuer>" for an enrollment code
  revokedBy / revokedAt / revokeKind String? -- revokeKind "revoked" | "rejected" | "removed"
  -- Added by prisma/migrations/20261207150000_user_devices; the 212(b) columns by 20261208180000_device_gate
  -- (existing rows grandfathered active, expiresAt = lastSeenAt + 90 days).

DeviceEnrollmentCode            -- One-time device enrollment code (rule 212(b))
  id            UUID PK
  userId        String FK → User (cascade delete) -- the ONE account it works for
  codeHash      String @unique  -- SHA-256 of "polaris-enroll:" + the normalised code; the code is shown once
  createdBy     String          -- issuer username, or "cli" (host break-glass)
  createdAt / expiresAt DateTime -- 15 minutes by default (POLARIS_DEVICE_ENROLL_CODE_MINUTES)
  usedAt        DateTime?       -- spent by a conditional update, so two redemptions cannot both win
  usedDeviceId  String?
  -- Added by prisma/migrations/20261208180000_device_gate.

UserPasskey                     -- One registered WebAuthn credential (passkey) on a LOCAL account
  id            UUID PK
  userId        String FK → User (cascade delete)  -- a deleted account takes its credentials with it; a
                                -- stranded row would reserve its credentialId against a user that no
                                -- longer exists, so a re-created account could not re-register the key
  credentialId  String @unique  -- base64url, as the authenticator returns it. Unique ACROSS THE INSTALL:
                                -- that is what makes usernameless (discoverable) login possible — the
                                -- assertion names the credential and the credential names the user —
                                -- and what stops one authenticator being claimed by two accounts.
  publicKey     Bytes           -- COSE-encoded public key. NOT a secret (it is the public half), so it
                                -- is deliberately outside the secretBox seal-on-write set.
  counter       BigInt @default(0) -- Authenticator signature counter. A DECREASE from a non-zero value is
                                -- the one clone signal WebAuthn gives and refuses the login; most platform
                                -- authenticators pin it at 0 forever, so 0 → 0 is normal.
  transports    String[]        -- "internal" | "usb" | "nfc" | "ble" | "hybrid" — replayed in
                                -- allowCredentials so the browser offers the right prompt
  name          String          -- Operator-set label ("Work laptop"); defaults to a User-Agent guess
  aaguid        String?         -- Authenticator model id; all-zero when it declines to say
  deviceType    String?         -- "singleDevice" | "multiDevice"
  backedUp      Boolean @default(false) -- With deviceType "multiDevice", the credential syncs through a
                                -- credential manager (iCloud Keychain, a password manager) and survives
                                -- losing the device. Re-stated by the authenticator on every assertion.
  lastUsedAt    DateTime?       -- Null until it has actually signed someone in — the difference between
                                -- "registered and forgotten" and "how this person logs in"
  createdAt     DateTime
  @@index([userId])
  -- Local accounts only, enforced at the route rather than by the schema: an SSO/LDAP account's
  -- credentials belong to its identity provider. Whether a passkey may sign in, act as a second
  -- factor, both, or nothing is the install-wide `passkeyConfig` Setting (services/passkeyService.ts),
  -- not a property of the row. Added by `prisma/migrations/20260915010000_user_passkeys`.

Role                            -- Dynamic role + permission matrix; replaces the prior hardcoded `UserRole` enum
  id            UUID PK
  name          String @unique  -- 2-32 chars, alphanumeric + dash/underscore. Case-insensitive uniqueness enforced at service layer.
  description   String?
  permissions   Json            -- { [functionKey]: "none" | "read" | "write" | "fullwrite" } per the 25-key catalogue in `src/api/middleware/permissions.ts`. Missing keys default to "none" at read.
  -- No tag scope: `region_tags` / `other_tags` dropped by 20261103180000_role_tags_dropped.
  -- Tags live on assets, users and group mappings; a role is the permission matrix alone.
  color         String?         -- Badge pill color as `#rrggbb`; null falls back to the legacy name-keyed `.badge-*` CSS classes in the frontend. Drives the sidebar user-badge, the users-table role column, and the Manage Roles list. Built-ins seeded by the `20260601000000_role_color` migration (admin red / networkadmin orange / assetsadmin blue / readonly gray / user green; `restricted` brown `#8d6e63`, seeded with the role by `20261208120000_restricted_role`, rule 214); new roles get a random color from the add-role color picker.
  isBuiltIn     Boolean        @default(false) -- true for the five seeded rows (admin / readonly / networkadmin / assetsadmin / user)
  isProtected   Boolean        @default(false) -- true for admin + readonly only; blocks edit/delete/rename + hides the row from the editable UI
  updatedAt     DateTime        -- Bumped on every write; doubles as the cache-version stamp the session snapshot compares against on each request to detect a stale matrix
  -- Seeded by `prisma/migrations/20260524000000_roles_table_cutover/migration.sql`.
  -- The five seeded rows reproduce the pre-cutover access exactly so
  -- existing users see no behavior change. Operator-created custom roles
  -- start with all-`none` permissions; admin grants per function via the
  -- matrix slide-over on /users.html.

GroupMapping                    -- IdP group → role + tags mapping (applied at OIDC/LDAP login)
  id            UUID PK
  provider      String          -- "oidc" | "ldap" | "saml" — scopes matching so an OIDC group name can't collide with an LDAP DN
  groupKey      String          -- normalized match key: lowercased DN for LDAP, trimmed claim value (exact case) for OIDC/SAML. Normalized identically on write + at login by groupMappingService.normalizeGroupKey.
  groupLabel    String?         -- as-entered form preserved for the admin UI
  roleId        String?         -- FK Role; onDelete: SetNull (a deleted role degrades the mapping to tags-only rather than blocking the delete). Null = tags-only mapping.
  regionTags    String[]       @default([])
  otherTags     String[]       @default([])
  enabled       Boolean        @default(true)
  description   String?
  createdAt     DateTime
  updatedAt     DateTime
  @@unique([provider, groupKey])
  -- At login the user's group claims are matched against the enabled rows for
  -- their provider; matched rows' tags union into effective scope and the
  -- HIGHEST-PRIVILEGE matched role wins (rankRole in permissions.ts). CRUD is
  -- gated on users=fullwrite. A mapping targeting an admin-equivalent role is
  -- a privilege-escalation surface (IdP group membership → Polaris admin,
  -- outside the lastAdminEquivalent guard) — groupMappingService stamps a
  -- warning-level Event when one is created/updated. Seeded by migration
  -- 20260612000000_group_mappings_and_other_tags (which also adds the
  -- otherTags / ssoGroups / oidcSubject / ldapUid columns above).

UserDashboard                   -- Per-user dashboard layout (widget set + positions + sizes + per-widget config)
  userId        String PK FK → User (cascade delete)
  layout        Json            -- v2: { version: 2, columns: Column[] }
                                --   Column = { id (uuid), width 3|4|6|12, widgets: WidgetInstance[] }
                                --   WidgetInstance = { id (uuid), type, height 1|2|3, config }
                                -- Server validates the v2 shape via Zod on PUT (max 12 columns, 64 widgets total);
                                -- GET is unvalidated so a legacy v1 row still loads and is migrated to v2 client-side
                                -- (public/js/dashboard.js migrateV1ToV2). The client owns layout; the server just
                                -- round-trips the blob. Absent row = empty dashboard ("Customize Page → Add Widgets");
                                -- no defaults are seeded so a fresh sign-in is a clean slate. Persists server-side so layouts follow the
                                -- operator across browsers and devices; localStorage continues to hold ephemeral UI
                                -- state (chart ranges, theme, interface-table collapse) per the existing convention.
  updatedAt     DateTime

UserTableTabs                   -- Per-user list-page TABS — this operator's set of open views on one table
                                -- (Assets page tab strip). Absent row = the default single tab, materialized
                                -- client-side and persisted only once they change something.
  userId        String FK → User (cascade delete)   -- PK part 1
  scope         String                              -- PK part 2; same vocabulary as SavedTableFilter.scope
  tabs          Json            -- { version: 1, tabs: [{ id, name, state, savedFilterId?, savedFilterName?,
                                --   defaultFilterId?, defaultFilterName?, defaultState?, favoriteIds,
                                --   columnOrder }], activeId }
                                --   state = the same { sfFilters, sortKey, sortDir } a preset stores, validated
                                --   by the same sanitizeFilterState. A tab opened FROM a preset keeps only a
                                --   REFERENCE (id + name snapshot) for its label/tooltip — editing the tab never
                                --   writes back, because the preset may belong to someone else.
                                --   favoriteIds / columnOrder are this tab's starred rows and its movable-column
                                --   order; both distinguish null (absent — the client may seed once from this
                                --   browser's localStorage) from [] (deliberately empty).
  updatedAt     DateTime
                                -- CASCADE (unlike SavedTableFilter's SET NULL): nothing here is shared, so a
                                -- deleted user's tabs are pure garbage. UserDashboard pattern otherwise —
                                -- strictly per-caller, no admin override, no Event audit.

SavedTableFilter                -- A named, shareable snapshot of one list page's table filter + sort state
                                -- (Assets page → Filters ▾ → Save current filters). Server-side rather than
                                -- localStorage precisely because presets are shareable.
  id            UUID PK
  scope         String          -- which table ("assets" today); maps to the RBAC function key that gates it
                                -- (savedFilterService.SAVED_FILTER_SCOPES) — adding another list page is one
                                -- line there plus frontend wiring, no new function key, no role migration
  name          String          -- operator's handle AND the overwrite key: same (scope, owner, name) = update
  ownerId       String? FK → User (SET NULL)  -- NOT cascade: a public preset outlives the account that
                                -- published it. The users DELETE handler drops the deleted user's PRIVATE rows
                                -- (nobody could ever see them again); public rows survive with ownerId NULL.
  ownerRoleId   String? FK → Role (SET NULL)  -- a ROLE owns it: every holder manages it (rule 140)
  ownerRegion   String?         -- a REGION owns it: every user whose scope names it (rule 140); renamed with
                                -- the region, NULLed when the region is deleted. None of the three = OWNERLESS
  ownerName     String          -- display snapshot of the current owner; KEPT when the owner goes ("was …")
  visibility    String          -- "private" (owner only) | "public" (anyone who can read the scope)
  folderId      String? FK → SavedFolder (SET NULL)  -- kind "filter", same scope (rule 140)
  state         Json            -- TableSF getPrefs shape: { sfFilters, sortKey, sortDir }. Validated by
                                -- sanitizeFilterState on every write — this blob is replayed into OTHER
                                -- operators' browsers when a public preset loads. Column widths / hidden
                                -- columns deliberately stay per-browser in localStorage (applyTableLayout):
                                -- they describe the operator's screen, not the query.
  createdAt     DateTime
  updatedAt     DateTime
                                -- @@unique([scope, ownerId, name]) (NULL owners compare distinct, so orphaned
                                -- presets never block a live user from reusing a name), @@index([scope, visibility]),
                                -- @@index([folderId])

SavedFolder                     -- A folder of saved filters or saved dashboards (business rule 140).
  id            UUID PK
  kind          String          -- "filter" | "dashboard"
  scope         String          -- the filter table ("assets"), or "dashboards"
  name          String          -- normalizeName, as an item's
  parentId      String? FK → SavedFolder (SET NULL)  -- nesting, ≤8 deep, cycles refused; the SET NULL is a
                                -- backstop only — a delete RE-PARENTS the contents first (deleteFoldersReparenting)
  ownerId / ownerRoleId / ownerRegion / ownerName   -- the SavedTableFilter ownership columns, same meaning
  visibility    String          -- "private" | "public"; each row keeps its OWN — a visible child of an
                                -- invisible folder is reported with parentId NULL (drawn at the top level)
  createdAt / updatedAt         -- @map snake_case; table saved_folders; @@index([kind, scope]), @@index([parentId])

SavedDashboard                  -- A named, shareable snapshot of ONE dashboard canvas (Dashboard page →
                                -- Dashboards ▾ → Save this dashboard). SavedTableFilter's model applied to
                                -- the dashboard, with one consequence that has no parallel there: a PUBLIC
                                -- row is also what the UNAUTHENTICATED Dash wallboard can load, which is why
                                -- publishing is gated a level higher than keeping.
  id            UUID PK
  name          String          -- operator's handle AND the overwrite key: same (owner, name) = update
  ownerId       String? FK → User (SET NULL)  -- NOT cascade: a published dashboard outlives the account that
                                -- published it (it may be on a wallboard right now). The users DELETE handler
                                -- drops that user's PRIVATE rows, exactly as it does for saved filters.
  ownerRoleId / ownerRegion     -- role / region owner, as on SavedTableFilter (rule 140)
  ownerName     String          -- display snapshot of the current owner; KEPT when the owner goes ("was …")
  visibility    String          -- "private" (owner only) | "public" (every reader of the registry + the wallboard)
  folderId      String? FK → SavedFolder (SET NULL)  -- kind "dashboard", scope "dashboards" (rule 140)
  layout        Json            -- ONE canvas: { columns: [ { id, width 3|4|6|12, widgets: [ { id, type,
                                --   height 1|2|3, config } ] } ] } — one entry of UserDashboard.layout
                                --   .dashboards minus its id/name. Not a whole multi-tab layout: a published
                                --   dashboard is one screen, which is what a wallboard shows and what the
                                --   Dashboard page loads as one new tab. Validated on every write by
                                --   savedDashboardService.sanitizeDashboardLayout over the SAME
                                --   utils/dashboardLayout.ts schema /me/dashboard uses — this blob is
                                --   replayed into other operators' browsers and onto wallboards.
  createdAt     DateTime
  updatedAt     DateTime        -- also the wallboard's change signal: its 5-minute poll re-renders only when
                                -- this moves, since a re-render tears every widget down and back up
                                -- @@unique([ownerId, name]), @@index([visibility]) (the wallboard's read has
                                -- no owner to narrow it)
                                -- RBAC: its OWN function key `savedDashboards` (migration
                                -- 20260904040000_saved_dashboards) rather than riding a page's gate the way
                                -- SAVED_FILTER_SCOPES does — the Dashboard page has no function key at all
                                -- (it is gated per WIDGET), so there was nothing to inherit.

ApplicationMapLayout            -- SHARED Application Map node positions — the appmap.html counterpart of
                                -- TopologyLayout, minus the per-site FK (the Application Map is one global
                                -- graph, not rooted on a firewall Asset).
  id            UUID PK
  view          String @unique @default("global") -- one global map today; the column future-proofs sub-views
  positions     Json            -- { [nodeId]: { x, y } } keyed on applicationMapService's deterministic
                                -- node ids (asset:<id>, proc:<assetId>:<b64url(name)>, ip:<ip>,
                                -- ipgroup:<cidr>) so saved layouts survive refresh. Validated by the
                                -- shared topologyLayoutService.sanitizePositions.
  updatedBy     String?
  createdAt     DateTime
  updatedAt     DateTime
                                -- Written via PUT /application-map/layout (applicationMap=write, audited);
                                -- read by everyone via the savedLayout embed on GET /application-map.
                                -- localStorage ("polaris.appmap.positions") is the per-browser fallback for
                                -- readers. Single writer: applicationMapService.

TopologyLayout                  -- SHARED Device Map topology node positions (the per-resource variant of
                                -- the UserDashboard JSON-layout pattern)
  id            UUID PK
  siteId        String FK → Asset (cascade delete) -- the FortiGate the topology graph is rooted on
  view          String @default("flat")            -- "flat" | computeFloorViews key ("a|<area>" / "b|<area>|<bldg>" / "f|<area>|<bldg>|<floor>" / "r|…|<room>" / "jb|…|<jb>").
                                -- Renaming a:/b:/f: codes changes view keys and orphans that view's row (harmless).
  positions     Json            -- { [nodeId]: { x, y } } pixel model coords — the exact shape map.js
                                -- saves/loads (and previously kept only in localStorage). Full-replace per
                                -- save; stale nodeIds are ignored at render and dropped on the next save.
                                -- Also carries operator-drawn connection paths as `edgepath:<pathKey>:b<n>`
                                -- (a bend, {x,y}) / `:s` / `:t` (an end point's unit direction) entries —
                                -- public/js/topology-edge-editor.js; the server treats them as ordinary ids.
                                -- Last-write-wins between concurrent editors (updatedBy/updatedAt enable a
                                -- future conditional write). Validated by topologyLayoutService
                                -- (sanitizePositions: finite coords, ≤3000 nodes) on top of the route Zod.
  updatedBy     String?
  createdAt     DateTime
  updatedAt     DateTime
  @@unique([siteId, view])
                                -- Written via PUT /map/sites/:id/topology/layout (deviceMap=write, audited);
                                -- read by everyone via the savedLayouts embed on GET /map/sites/:id/topology.
                                -- Server layout wins client-side; localStorage remains the per-browser
                                -- fallback (non-writer drags, pre-server installs). Mobile applies the
                                -- flat view read-only (desktop axes). Single writer: topologyLayoutService.
                                -- Saved views (rule 147) add keys: "topo" (the default view's Topology
                                -- placements), "v:<uuid>" / "v:<uuid>|<floor key>" / "v:<uuid>|topo".

TopologyView                    -- a named, SHARED per-site Device Map view (business rules 147-149)
  id            UUID PK
  siteId        String FK → Asset (cascade delete)  -- the FortiGate
  name          String          -- unique per site
  isDefault     Boolean         -- one per site (partial unique index topology_views_one_default,
                                -- migration only); materialised on first read (ensureDefaultView)
  mode          String          -- "layer2" | "topology" | "room" — exactly one per view ("rack" /
                                -- "wall" were converted by migration 20261111120000_room_views)
  shownTypes    String[]        -- the SHOWN asset types (firewall always); default firewall/router/
                                -- switch/access_point, so a custom type added later starts hidden
  arcgisHidden  String[]        -- topology: what is HIDDEN of the ArcGIS layers covering the map
                                -- (rule 188(c)): <layerId> | <layerId>:<type> | <layerId>#other;
                                -- default [] (all drawn); emptied by a mode reset
  background    Json?           -- null | {kind:"osm", center:[lat,lng], zoom} |
                                -- {kind:"image", imageId, width, height}  (topology views)
                                -- an osm background also carries layer "map" | "satellite"
                                -- (satellite = the Setting("satelliteConfig") provider)
  polygons      Json            -- [{id, codes:{area,building,floor,room,junctionBox}, points:[[x,y]…], layer,
                                --   viewId? (a room / junction-box polygon's Room view, rule 148(b))}]
                                -- in background coordinates; codes in display casing (rule 148)
  racks         Json            -- [{id, name, units 1-60, order, face, cableManagers {left, right,
                                -- trough}}]  (room views; name = ra:; each manager on unless false, rule 179)
  rackPlacements Json           -- [{id, kind:"asset"|"cableManagement"|"thirdParty", assetId?, label?,
                                -- rackId, face, startU, heightU, fullDepth, mount "rack"|"side", side,
                                -- slot}] — bounded + overlap-free per face; label = a thirdParty box's name
                                -- (≤64, default "Third party"); mount "side" = beside the rack, no U,
                                -- side left/right, slot 0-1, one per slot (rule 179)
  cableRoutes   Json            -- {<Layer 2 edge path key>: {bends:[[x,y]…] ≤24, s?/t? {side, f 0-1},
                                -- sig}} strip pixels; a Room view's hand-routed cables (rule 179),
                                -- migration 20261113120000_rack_cable_routes
  region        Json?           -- the ROOM a Room view stands for (rules 150, 156): a code chain
                                -- {area, building, floor, room} (rack / junctionBox always null); refused on
                                -- layer2 / topology views, cleared by a mode change to one. A POINTER to
                                -- codes in descriptions — regions are never stored anywhere else
  walls         Json            -- a Room view's JUNCTION BOXES (a wall is a big one, rule 156):
                                -- [{id, name (= jb:), width, height, order}] inches, 4-600 a side, ≤50
  wallPlacements Json           -- [{id, kind:"asset"|"cableManagement"|"thirdParty", assetId?, label?,
                                -- wallId, points:[[x,y]…] whole inches, units null, linkedViewId null}]
                                -- — never a rack; no two share a 1-inch cell (rule 151); an asset is
                                -- never in both wallPlacements and rackPlacements (rule 156)
  layers        Json            -- [{level (−20..99; shown and written as level+1 when ≥ 0, rule 168; a level-0 entry
                                --   holds only the ground's CAD drawing, rule 182(a)),
                                -- name (optional label), background (the floor's plan image),
                                -- plan? {cx, cy, sx, sy, rot}: where the plan sits on the ground,
                                -- rule 152(a) — devices / polygons on it are stored in plan units}]
                                -- (see RegionNode below for the site's region tree, rule 153)
                                -- floor layers of a topology view (rule 152); layer 0 is the view
                                -- itself. Polygons carry `layer`; placements per layer live in
                                -- TopologyLayout "…topo|L<n>"
  createdBy / updatedBy String?
  createdAt / updatedAt DateTime
  @@unique([siteId, name])
                                -- Written via /map/sites/:id/topology/views (deviceMap=write, audited
                                -- map.topology.view_*). A mode change resets every mode-specific field +
                                -- the view's TopologyLayout rows + images (rule 149). Single writer:
                                -- topologyViewService.

TopologyBackgroundImage         -- an uploaded Topology-view background (PNG / JPEG / WebP, ≤20 MB, bytea),
                                -- or Polaris's SVG of an imported DXF (rule 182): mimeType image/svg+xml,
                                -- cad Json? {file, units {code, name, metres}, ext {minX,minY,maxX,maxY},
                                -- layers, geo} — migration 20261113180000_topology_cad_drawings
  id            UUID PK
  siteId        String FK → Asset (cascade delete)
  viewId        String FK → TopologyView (cascade delete)  -- not unique: an upload precedes the
                                -- save that names it; saving the view deletes the rows it no longer names
  mimeType      String
  width / height Int            -- read from the image header (readImageSize), never from the client
  size          Int
  data          Bytes
  uploadedBy    String?
  uploadedAt    DateTime
                                -- Served only by the authenticated GET /map/sites/:id/topology/background/:id.

Event                           -- Audit log, 7-day rolling retention
  id            UUID PK
  timestamp     DateTime
  level         String          -- "info" | "warning" | "error" (display source of truth)
  levelRank     Int @default(0) -- Numeric severity stamped at write time by logEvent from `level`:
                                -- 0=info, 1=warning, 2=error (room for -1=debug / 3=critical
                                -- later). The Events list endpoint's sortBy=level dispatches
                                -- to orderBy: { levelRank } so severity sort matches operator
                                -- expectations (info < warning < error) instead of the
                                -- alphabetical accident (error < info < warning). Backed by
                                -- the (levelRank, timestamp) composite index for "severity
                                -- within the 7-day window" Index Scan plans.
  action        String          -- e.g. "block.created", "integration.discover.started"
  resourceType  String?
  resourceId    String?
  resourceName  String?
  actor         String?         -- username that triggered the event
  message       String
  details       Json?
  assetId       String?         -- The asset the event is ABOUT, whatever it is filed under.
                                -- Stamped by logEvent (eventAssetIdOf): resourceId when
                                -- resourceType=asset, else details.assetId — which is how an
                                -- alert's fire / clear (resourceType=notification) reaches the
                                -- asset-details Events tab (GET /events?assetId=). Not an FK:
                                -- events outlive the asset.
  -- Indexed on: timestamp, action, resourceType, level, (levelRank,timestamp),
  -- (actor,timestamp), (resourceName,timestamp), (assetId,timestamp). The trailing-timestamp
  -- composite indexes back the per-column sort UX added when the Events page
  -- adopted the server-side TableSF pattern.

Setting                         -- Key-value configuration store
  key           String PK
  value         Json
  -- Notable keys:
  --   "manualMonitorSettings"                  -- tier-3 settings for assets with no integration source. Same shape as Integration.config.monitorSettings (8 fields).
  --   "monitorSettingsHierarchyMigratedAt"     -- one-shot marker stamped by the monitor-settings hierarchy boot migration (job retired 2026-11-09 — CQ-B013; the row is inert and left in place).
  --   "repeatQuietPromotedAt"                  -- one-shot marker stamped by migrateRepeatQuietToQuietTime (business rule 92): per-action repeat.quiet windows promoted into NotificationRule.quietTime. Same re-run contract.
  --   "mapRegions"                              -- Operator-drawn map regions: `MapRegion[]` ({ id, name, polygon: [[lat,lng],...], color: "#rrggbb", nestUnderId?, createdBy, createdAt, updatedAt }). `nestUnderId` (optional, null = automatic) is the operator's drag-to-nest pick among the regions whose polygons contain this one — honoured only while it still contains it (business rule 121); it is a preference, not a derived level, so it is the one nesting fact the blob stores. `color` is the polygon stroke + fill hue on the map; on create it defaults to a random palette pick (same palette `mapRegionService` uses for the matching Tag registry row) and can be overridden in the create modal or via the polygon-click popup's "Change color" action. Legacy regions written before this field existed are back-filled at read time with a random pick. See `mapRegionService`.
  --   "mapRegionRetiredNames"                   -- Companion to "mapRegions": region NAMES no longer in use, `{name, regionId, retiredAt, reason:"rename"|"delete"}[]`. Appended INSIDE the same locked transaction that renames or deletes a region, before the tag rotation is attempted, so it survives a rotation that dies part-way — which is the whole point, since a `region:<name>` tag matching no region is otherwise invisible to the provenance-bounded reconcile (provenance is keyed by region ID: unchanged by a rename, dropped by a delete). `sweepRetiredRegionTags` strips those tags and forgets the name; a name that is live again is dropped untouched; a name whose strip throws stays for the next pass. Business rule 54. See `mapRegionService`.
  --   "appMapAutoMap"                           -- Service/process DISCOVERY RULES (Integrations → Polaris Agent): `{version:2, rules:[{id, name, enabled, mode, source, scope, assetIds, processes:{names,patterns,regex}, services:{…}}]}`. `mode` = "map" (monitor + Application Map) | "monitor" (monitor-only); `source` = "manual" | "auto" (minted/consolidated from per-asset Services-tab pin toggles; single-item, scope:null + explicit assetIds — null scope + assetIds targets JUST those assets, and an auto rule losing its last asset is deleted). `scope` is the shared DEVICE_FILTER condition tree (`{op, children}`), or — only for a stored rule carrying an `integration` field, which the tree can't express — the legacy flat `TagCriteria` (`{version, match, rules}`); other flat blobs fold forward into a tree on read. Each rule pins its items on union(scope matches, assetIds); several rules' pins union per asset. Applied inline on save and re-applied by the 30-min `reconcileAppMapAutoMap` job — the "and future assets too" mechanism. Additive only; `unmapEverywhere` is the separate subtractive path. The pre-rules single-selection shape folds forward into one rule at read time. See `appMapDiscoveryService`.
  --   "capacity.lastSeverity"                   -- What the capacity alerting side last recorded: `{ severity, recordedAt, pending?: { severity, since, lastAt } }`. `pending` is a severity change seen but not yet held for "capacity.alertHold" (business rule 105); `since` is the first disagreeing reading, `lastAt` the latest. Written only by capacityService.recordCapacityTransition (via the capacityWatch job). Pre-rename `red`/`amber` values are normalized on read.
  --   "capacity.alertHold"                      -- `{ minutes }` (integer 0–1440; absent or invalid → 30): how long a capacity severity change must hold before it is recorded and alerts (business rule 105). Written by PUT /automations/capacity-alert-hold (the select on the automation wizard's event trigger step, shown for a capacity.* pattern).
  --   "assistant"                               -- AI assistant settings: `{ retentionDays }` (1–3650, default 90) — how long an idle AssistantConversation is kept before pruneEvents drops it (business rule 95(e)). Written by PUT /assistant/settings (serverSettingsSystem write). See `assistantConversationService`.

Tag
  id            UUID PK
  name          String @unique
  category      String @default("General")
  color         String @default("#4fc3f7")
  criteria      Json?            -- optional auto-assignment criteria; NULL = ordinary manual tag. Shape `{version:1, match:"all", rules:[{field, op, values[]} | {field:"subnet", op:"inCidr", cidrs[]}]}` (rules ANDed, values/cidrs ORed). When set, `tagAssignmentService` keeps the tag synced onto matching assets (managed sync). See `tagAssignmentService`.

TagAutoAssignment                -- Provenance for filter-based tag auto-assignment: one row per (tag, asset) pair the engine itself applied. Lets managed sync strip a tag when an asset stops matching WITHOUT touching a hand-applied copy of the same tag name (no provenance row). No FK to Tag/Asset (denormalized tags-by-name design, same no-cascade rationale as sample tables); rows cleaned by the engine on tag delete / filter clear / asset drift.
NetworkTagAssignment             -- Provenance for network tag inheritance (business rule 137): one row per (assetId, tag) networkTagInheritanceService put in a FortiSwitch's Asset.tags because a network its gate serves carries the tag on a VLAN one of its ports carries. Keyed by tag NAME (several networks can hand one switch the same tag); a registry rename rewrites it beside Asset.tags. No FK; a row whose asset is gone is dropped by the next reconcile.
RegionTagAssignment              -- The same provenance pattern for map-region tags: one row per (regionId, targetType, targetId) pair mapRegionService itself tagged, where targetType is "asset" | "subnet" (regions propagate to both halves, which is why tag_auto_assignments' (tagId, assetId) PK can't be reused). Keyed by region id rather than tag name so a rename leaves it untouched. Bounds the reconcile's strip half: a target that drifted out of the region loses the tag only when a provenance row says we put it there — no row = operator-owned (or predates provenance) and survives forever. No FKs (regions live in a Setting JSON blob; the asset/subnet side follows TagAutoAssignment's rationale); rows cleaned on region delete and on drift.
DirectoryContactSource           -- The same provenance pattern again, for the address-book directory (GAL) sync: one row per (integrationId, externalId) directory object the sync created a Contact for, PK on that pair, `sourceKind` = "entra" | "ad". A person present in BOTH directories owns ONE Contact with TWO of these, and the Contact is deleted only when its LAST source row goes -- a hand-added contact never has one and so survives forever, which is what makes "delete the row when the person leaves the directory" safe. `observed` is the per-source DirectoryPerson blob (employee PII at rest), and the Contact is PROJECTED from the set rather than last-writer-wins, so two directories that disagree about a title can't ping-pong the row on alternating runs -- the AssetSource / projectAssetFromSources shape at contact scale. FK to Contact cascades (a contact nothing claims should take its provenance with it); there is deliberately NO FK on integrationId, because a cascade from integrations would strip the provenance while leaving the Contact rows it justified in place -- exactly the state in which the sync can no longer tell its own rows from an operator's, so it could neither refresh nor remove them. Integration delete and the sync-disable toggle call purgeDirectoryContacts explicitly instead. Adoption (`adoptDirectoryContact`) deletes these rows in the same transaction as the `Contact.origin` flip. See business rule 35.
  tagId         String
  assetId       String
  createdAt     DateTime @default(now())
  @@id([tagId, assetId])

GeocodeCache                    -- Positive+negative cache for `geocoderService.geocode()`, UNIQUE ON (provider, query) — one row per provider per string, because the geocoder walks a chain (nominatim → census). Negative results (that provider found nothing) are stored too so gibberish sysLocation strings don't repeatedly hit upstream, and a negative suppresses only its own provider's leg rather than the whole chain. Refreshed on TTL expiry (90 days); transport failures don't poison the cache.
  id           UUID PK
  query        String @unique  -- normalized lookup key: trim + collapse whitespace + lowercased
  displayQuery String           -- original-case query string for UI display
  latitude     Float?           -- null = geocoded but no result found (negative cache)
  longitude    Float?
  provider     String           -- "nominatim"
  fetchedAt    DateTime
  ttlExpiresAt DateTime         -- default fetchedAt + 90 days

MibFile                         -- Admin-uploaded SNMP MIB modules used to resolve vendor-specific OIDs during monitoring
  id            UUID PK
  filename      String           -- original upload filename
  moduleName    String           -- parsed from "<NAME> DEFINITIONS ::= BEGIN" (validated as a real SMI module on upload — non-MIB text or binaries are rejected)
  manufacturer  String?          -- null = generic/shared MIB (loaded for every probe). Normalized through the ManufacturerAlias map on every write via the Prisma extension in src/db.ts.
  model         String?          -- null = applies to all models from this manufacturer
  contents      String           -- raw MIB text, stored inline (MIBs are normally <100 KB; cap = 6 MiB, MIB_MAX_BYTES — PowerNet-MIB is ~3 MB)
  imports       String[]         -- module names referenced via IMPORTS ... FROM (used to surface missing dependencies in the UI)
  size          Int              -- byte length of contents
  notes         String?
  uploadedBy    String?
  uploadedAt    DateTime
  @@unique([manufacturer, model, moduleName])  -- Postgres treats NULLs as distinct, so the service layer also rejects duplicate generic MIBs
  -- `assetId` (Slice 6a) pins a MIB to one specific asset — the most-specific tier of the resolver priority (asset → model → manufacturer → generic → seed). SetNull on asset delete so the MIB text stays reachable for download/audit. Selectable from a new Scope radio group on the MIB upload form.
  -- Uploads are not the only MIBs the resolver knows. Since 2026-09 `oidRegistry` lays the bundled IETF/IEEE standard modules (`src/services/stdMibs/`) down as a STANDARD layer beneath every upload — resolution order is device → vendor → generic → standard → seed — so `ifHCInOctets` resolves by name on an install that has uploaded nothing, and an uploaded generic module of the same name (a newer IF-MIB) overrides the shipped one. The standard layer has no rows in this table: it is read from disk once per process, and its symbols report `fromScope: "standard"` with the module name. The seed beneath it is SMI scaffolding only (`iso`, `enterprises`, `mib-2`, the IEEE 802.1 chain) — vendor OIDs come from rows here (see polaris-change-impact → cross-cutting/vendor-snmp-knowledge-boundary).

ManufacturerProfile             -- Operator-editable per-manufacturer telemetry profile. Replaces the hardcoded VENDOR_TELEMETRY_PROFILES constant at runtime; the constant stays as a fresh-install fallback until the resolver swap lands. Seeded idempotently from the constant on first boot via `seedManufacturerProfiles` startup job.
  id            UUID PK
  manufacturer  String @unique     -- canonical form via the ManufacturerAlias map
  matchPattern  String?            -- "Also applies when": operator-owned case-insensitive regex tested against `${manufacturer} ${os} ${pinnedMibModuleName}`, consulted ONLY when no profile is keyed by the asset's canonical manufacturer. Replaces the hardcoded vendor constant's `match` alternations for the three cases the unique key cannot express: an alias spelling the seed did not key ("Aruba", "HPE" → the HP profile), OS-only identity (SNMP reports "Cisco IOS" and no manufacturer), and a MIB-pin redirect. Validated like `modelPattern` at write time (PUT /manufacturer-profiles/:id). Seeded profiles are backfilled with the constant's alternations by migration `20260915020000_manufacturer_profile_resolver_swap`; blank is the normal state for an operator-made profile, and blank means no second chance — not "matches everything".
  createdBy, createdAt, updatedAt
  -- One row per alias-canonicalized manufacturer. Metric rows + per-model overrides + custom widgets are nested below. Edited from Server Settings → Credentials → Manufacturer Profiles. Cache lives in manufacturerProfileService.refreshProfileCache; hot reads are sync.

ManufacturerProfileMetric       -- One row per System-tab metric the profile owns: model / cpu / memory / temperature / interfaces / storage / lldp / wirelessStations
  id              UUID PK
  profileId       UUID FK → ManufacturerProfile (cascade)
  metricKey       String           -- "model" | "cpu" | "memory" | "temperature" | "interfaces" | "storage" | "lldp" | "wirelessStations". `METRIC_KEYS` in `manufacturerProfileService` is the canonical order and `shapeProfile` sorts every read by it, so a row a migration appends still renders in sequence; the client mirror is `METRIC_KEY_LABELS` in `public/js/server-settings-profiles.js`. **`model`** (added 2026-09) is the IDENTITY query — which vendor scalar carries the hardware model and how to parse it — the last profile fact that could only live in code.
  defaultSymbol   String?          -- null = use built-in seed for this metric. For `defaultType="double_scalar"` this is the "A" OID; for `scalar`/`table` it's the single OID.
  defaultSymbolB  String?          -- Second OID for the `double_scalar` shape (the "B" OID). Combined with `defaultSymbol` via the combiner in `defaultTransform` at probe time. Null on `scalar` / `table` — the service write-path force-nulls it whenever `defaultType !== "double_scalar"` so an old value from a previous double_scalar config can't get accidentally re-promoted.
  defaultMibId    UUID? FK → MibFile (set null on delete)
  defaultMibStdKey String?         -- Operator-pinned standard MIB hint (e.g. `"std:lldp"`, `"std:host-resources"` — keys mirror `_SNMP_STANDARD_MIBS` in `public/js/assets.js` and `STD_MIB_KEYS` in `manufacturerProfileService.ts`). Mutually exclusive with `defaultMibId` — picking a standard MIB in the UI clears the uploaded-MIB FK and vice versa; the service rejects requests that set both as non-null. Display-only at probe time (the resolver still walks asset → model → vendor → generic → seed); lets the Manufacturer Profile MIB column show a meaningful label for metrics whose symbol comes from a built-in seed rather than the literal word "seed".
  defaultType     String           -- "scalar" | "double_scalar" | "table"
  defaultAggregate String          -- "none" | "avg" | "sum" (default "none"). How a WALKED subtree collapses to ONE reading. Kept apart from `defaultType` because the axis is orthogonal — Cisco memory is `double_scalar` AND walked+summed, Juniper memory `scalar` AND averaged, FortiSwitch memory `double_scalar` and not walked. Replaces the hardcoded profile's `walkSubtree`, which the editable rows could not express. Surfaced on the cpu / memory rows only.
  defaultLabel     String?         -- Label for the sample row a scalar-form metric synthesizes: the `StorageSample.mountPath` ("flash" on a FortiSwitch — the key pins and thresholds attach to) or the hardware-sensor `sensorName` ("System" for a FortiAP's single reading). Null → the collector's default. Surfaced on the storage / temperature rows only.
  defaultParsePattern  String?     -- `model` metric ONLY: a regex with one capture group, applied to the vendor scalar's raw string.
  defaultParseTemplate String?     -- `model` metric ONLY: a `$1` template turning that capture into `Asset.model` — `"S548DF-v7.2.5-…"` → `"FortiSwitch S548DF"`. Pattern + template together replace the JS parse FUNCTION the hardcoded FortiSwitch profile carried; `src/utils/modelParse.ts` owns the evaluation and `validateModelParse` is the write-time gate (including the "don't re-prefix a token that already carries the prefix" rule read off the template). The service rejects parse fields on any metric other than `model`.
  defaultSensorColumns Json?       -- `temperature` metric, `table` type ONLY (business rule 132): the sensor table's sibling columns beside the VALUE column `defaultSymbol` names — `{ nameSymbol, alarmSymbol, alarmMap, sensorClass, transform }` (`utils/hardwareSensors.ts → SensorColumns`; `alarmMap` is a state-probe `StateMap`, `nonzero` when omitted; `sensorClass` a `HardwareSensorClass` or null to classify by row name; `transform` only `tenths_to_units`). `sensorColumnsForWrite` refuses it on any other metric and CLEARS it on a non-table temperature row; `readSensorColumns` is the never-throwing read. Migration `20261024020000_sensor_table_columns` rewrote every `fgHwSensorTable` row to `fgHwSensorEntValue` + `FORTIGATE_SENSOR_COLUMNS`.
  defaultTransform String?         -- For `scalar`, a unary `TransformKind` restricted per metric key to `METRIC_ROW_TRANSFORMS` (today only `tenths_to_units` on `temperature`, applied by the hardware-sensor collector; there is no Celsius↔Fahrenheit transform — removed 2026-09-23); for `double_scalar`, a binary `CombinerKind` (`a_over_b_as_percent` / `a_over_a_plus_b_as_percent` / `b_minus_a_over_b_as_percent` / `a_minus_b` / `a_plus_b` / `a_over_b_ratio`). Null on `table`, optional on the other two. Validated at write time against the matching registry in `src/utils/symbolTransforms.ts` based on `defaultType` — a unary transform on a `double_scalar` row (or a combiner on a `scalar` row) is a 400 at the service layer.
  composition     Json?            -- DEPRECATED. Was the memory-only multi-OID blob (`{ shape, usedSymbol?, totalSymbol?, freeSymbol?, pctSymbol? }`). Superseded by the generic `defaultType="double_scalar" + defaultSymbolB + defaultTransform=<CombinerKind>` shape that any metric can now use. Kept on the schema for one release as a rollback safety net for the data migration that promoted existing rows; the `20260531000000_manufacturer_profile_double_scalar` SQL migration walks every row with a non-null composition and rewrites it into the new columns (`percent → scalar`; `bytes_used_total → double_scalar + a_over_b_as_percent`; `bytes_used_free → double_scalar + a_over_a_plus_b_as_percent`). New writes MUST NOT populate this column; new reads ignore it. To be dropped in a follow-up migration once production has settled.
  @@unique([profileId, metricKey])

ManufacturerProfileMetricOverride -- A SCOPED row inside one metric row: a device-type default, a per-model exception, or a per-model exception under one device type
  id             UUID PK
  metricRowId    UUID FK → ManufacturerProfileMetric (cascade)
  assetType      String?           -- Scope half one: an `AssetTypeDef.name`, registry-validated at write time (`isKnownAssetType`, so a custom type an operator added can carry a default too), or null for "any device type".
  modelPattern   String?           -- Scope half two: regex matched against Asset.model (+ the pinned MIB's module name), or null on a device-type default. **At least one half is always set** — DB CHECK `manufacturer_profile_metric_overrides_scope_check` plus `assertOverrideScope` in the service, which validates the EFFECTIVE pair (input merged over the stored row) so clearing the pattern on a type-scoped row PROMOTES it to that type's default and clearing it on an any-type row is refused. One type default per `(metricRowId, assetType)` is enforced by the PARTIAL unique index `mfg_profile_metric_overrides_type_default_key` (WHERE modelPattern IS NULL) — SQL only, since Prisma cannot express a partial index and a full `@@unique` would forbid two model exceptions under one type; its P2002 becomes a 409 naming the type.
  symbol         String            -- For `type="double_scalar"` this is the "A" OID; for `scalar`/`table` it's the single OID.
  aggregate      String            -- Mirror of `ManufacturerProfileMetric.defaultAggregate`.
  label          String?           -- Mirror of `ManufacturerProfileMetric.defaultLabel`.
  parsePattern   String?           -- Mirror of `ManufacturerProfileMetric.defaultParsePattern` (`model` metric only).
  parseTemplate  String?           -- Mirror of `ManufacturerProfileMetric.defaultParseTemplate` (`model` metric only).
  sensorColumns  Json?             -- Mirror of `ManufacturerProfileMetric.defaultSensorColumns` (`temperature` `table` rows only, business rule 132).
  symbolB        String?           -- Second OID for the `double_scalar` shape. Same write-path rules as `ManufacturerProfileMetric.defaultSymbolB` — force-nulled whenever `type !== "double_scalar"`.
  mibId          UUID? FK → MibFile (set null on delete)
  mibStdKey      String?           -- Per-override standard MIB hint; same mutual-exclusion contract as `ManufacturerProfileMetric.defaultMibStdKey`.
  type           String            -- "scalar" | "double_scalar" | "table"
  transform      String?           -- TransformKind on scalar (same METRIC_ROW_TRANSFORMS restriction as the row); CombinerKind on double_scalar; null on table.
  order          Int               -- evaluation order (lower wins)
  composition    Json?             -- DEPRECATED. Same rationale + removal plan as `ManufacturerProfileMetric.composition`.
  -- Resolution is MOST-SPECIFIC-FIRST: type+model → model → type default → the metric row's own defaults, with `order` breaking ties inside a tier (lower wins). A stated model outranks an inferred type on purpose, so a mis-typed asset whose model names the family still routes. The pre-2026-09 shape (modelPattern only) is unchanged and still legal; the device-type tier replaces keying a device FAMILY off a model regex ("FortiSwitch"), which matched an empty model only through the Fortinet-specific `fortinetClassHint`. FOUR metric keys are actually read by the runtime — `cpu` / `memory` / `temperature` / `storage` (the last since 2026-08; `interfaces` / `lldp` / `wirelessStations` are table walks with no symbol to swap and stay descriptive on the profile page). Seeded entries cover the Fortinet sub-families: `FortiSwitch → fsSysCpuUsage / fsSysMemUsage / fsSysDiskUsage`, `FortiAP → fapCpuUsage / fapMemoryUsage / fapTemperature`. The FortiSwitch memory override is stamped as `type="double_scalar", symbol="fsSysMemUsage", symbolB="fsSysMemCapacity", transform="a_over_b_as_percent"` so the editable profile matches the hardcoded baseline's bytes-form semantics. Installs seeded before the column existed were promoted by a boot job (`backfillManufacturerProfileMemoryComposition`, retired 2026-11-09 — CQ-B013).

ManufacturerCustomWidget        -- Powers Slice 7's Manufacturer Profile tab. Every asset whose alias-normalized manufacturer matches the parent profile (and whose model satisfies the optional `modelPattern` gate) renders this widget against its own SNMP data.
  id             UUID PK
  profileId      UUID FK → ManufacturerProfile (cascade)
  name           String            -- operator-set label, e.g. "Connected Wireless Clients"
  symbol         String
  mibId          UUID FK → MibFile -- required (custom widgets always reference an uploaded MIB)
  type           String            -- "scalar" | "table" (auto-detected from MIB; operator may override)
  widgetType     String            -- "gauge" | "line" | "table" | "state"
  transform      String?
  displayOptions Json              -- type-specific blob: gauge min/max/unit, line unit, and on both `warningAt` + `warningWhen` ("below", or absent = "above"; the threshold itself counts as breached) — DISPLAY ONLY, the card turns amber past it (`_customWidgetWarning` in public/js/assets.js), alerting is a customWidgetValue automation; no server-side validation of the blob
  order          Int
  modelPattern   String?           -- optional per-model gating
  stateMap       Json?             -- STATE PROBE (widgetType="state") only: the declared 0/1 mapping `{mode, values[], trueLabel, falseLabel, trueIsProblem}` — see src/utils/stateProbes.ts. Nullable, and forced to NULL on non-state widgets by stateFieldsForWrite so flipping a widget's type can't leave a stale mapping for a later flip back to resurrect. Read back through normalizeStateMap (never throws) so a row predating a mode still yields a usable mapping on the telemetry hot path.
  labelSymbol    String?           -- STATE PROBE only: optional sibling symbol supplying each TABLE row's name, joined to the value walk on the shared OID index suffix (fgHwSensorEntName beside fgHwSensorEntAlarm). Without it rows are only nameable by bare index, which differs per model — so an alert would read "row .14 is in Alarm". Ignored on scalar probes.
  -- Widget definitions are configured under their parent ManufacturerProfile. The Slice 7 collector + asset details tab consume these rows; Slice 6a only owns persistence and the admin CRUD surface.
  -- A widgetType="entityTable" row is a TABLE WITH HISTORY (business rule 202): `symbol` is the NAME column and `displayOptions.entityTable` holds the definition (stateSymbol, healthyValues, idleValues, addressSymbol, portSymbol, columns[≤8] {slot,label,symbol,reading raw|rate,unit,scale,chart,warning,critical,inList}, maxRows, lookups {dns,firewallVip,ipam,owningAsset} — rule 202(a), each false unless true, all false without addressSymbol; reserveAddresses — rule 218, false unless true, refused without addressSymbol) — validated on write by `entityTableConfigProblem`, read through `normalizeEntityTableConfig` (utils/entityTable.ts). `type` is forced to "table". Its rows live in AssetEntityRow / AssetEntitySample.
  -- A widgetType="state" row is a STATE PROBE rather than a rendered widget: the same walk, but each reading is mapped to a boolean at scrape time and written to AssetStateSample, which makes it alertable per row via the `customStateValue` automation metric. It still renders on the Manufacturer Profile tab (as a per-row OK/Alarm list). `listStateProbes()` flattens every profile's probes for the automation builder, which needs each probe's NAME (its dimension value is this UUID) and its two state LABELS.

AssetCustomWidgetEnable         -- Business rule 130: which manufacturer custom widgets POLL which assets. A widget APPLIES to every asset its profile + modelPattern match; it polls only those with a row here (presence = on). Written by the Manufacturer card switch and the profile card's "enable on these devices" picker (customWidgetEnablementService). New widgets start off; migration 20261024000000 switched on pairs with a sample in the prior 7 days.
  assetId        UUID FK → Asset (cascade)        -- composite PK (assetId, widgetId)
  widgetId       UUID FK → ManufacturerCustomWidget (cascade)
  enabledAt      DateTime
  enabledBy      String?           -- username, or "upgrade" for the migration seed

ManufacturerAlias               -- Vendor name normalization map; collapses IEEE legal forms into a single canonical brand
  id            UUID PK
  alias         String @unique  -- input string to rewrite, stored lowercased + trimmed (e.g. "fortinet, inc.")
  canonical     String          -- canonical name the alias rewrites to (e.g. "Fortinet"), stored as-typed
  -- Loaded into an in-memory cache by manufacturerAliasService.refreshAliasCache() at startup and after every CRUD mutation. The Prisma extension in src/db.ts reads the cache to canonicalize Asset.manufacturer / MibFile.manufacturer on every create/update/updateMany/upsert. Mutations also run applyAliasesToExistingRows() in the background so admin edits propagate to historical data. Default seed (idempotent) ships ~25 common IEEE → marketing-name mappings (Fortinet, Inc. → Fortinet, Cisco Systems, Inc. → Cisco, etc.); admins extend the map from Server Settings → Identification → Manufacturer Aliases.

DeviceIcon                      -- Operator-uploaded topology node icons; resolved per (scope, key) most-specific-first (manufacturer-model → manufacturer-type)
  id            UUID PK
  scope         String          -- "manufacturer-model" | "manufacturer-type"
  key           String          -- canonical "<manufacturer>/<model|assetType>" lookup key
  filename      String
  mimeType      String          -- PNG/JPEG/WebP; SVG uploads are rasterized to PNG on upload (see deviceIconService)
  data          Bytes           -- raw image bytes stored inline
  size          Int
  uploadedBy    String?
  uploadedAt    DateTime
  @@unique([scope, key])

FirmwareImage                   -- One uploaded switch / AP / FortiGate firmware image (business rule 87). Bytes live on disk under FIRMWARE_DIR as "<id>.out".
  id            UUID PK
  manufacturer  String          -- alias-canonicalised; the spelling Asset.manufacturer carries
  assetType     String          -- "switch" | "access_point" | "firewall" (CHECK firmware_images_asset_type_check; firewall since 20261006010000_firmware_fortigate)
  model         String          -- tree placement ONLY (an FMG-discovered switch may carry the literal "FortiSwitch")
  platform      String?         -- image-header token, e.g. S108FF / FP231K = the SERIAL PREFIX it fits; null = filename-only parse, never offered
  versionMajor  Int?
  versionMinor  Int?
  versionPatch  Int?
  build         Int?
  versionLabel  String          -- "7.6.8 build1164" (formatFirmwareVersion)
  parsedFrom    String          -- "header" | "filename"
  role          String          -- "primary" | "backup" (CHECK also allows the transient "swapping" the make-primary transaction steps through)
  filename      String
  sizeBytes     Int             -- per type (FIRMWARE_MAX_IMAGE_BYTES_BY_TYPE): ≤ 104857600 switch / AP (the FortiSwitch upload endpoint's ceiling), ≤ 314572800 firewall; multer stops at the largest
  sha256        String @unique  -- the same bytes filed twice is a 409 naming where they live
  storagePath   String          -- relative to FIRMWARE_DIR
  notes         String?
  uploadedBy    String?
  uploadedAt    DateTime
  @@index([manufacturer, assetType, platform])   -- the per-asset candidate lookup
  @@index([manufacturer, assetType, model])      -- the tree
  -- SQL only: UNIQUE (manufacturer, assetType, model, COALESCE(platform, '')) WHERE role='primary', and the same WHERE role='backup' — the two-image cap is PER PLATFORM under a node (rule 87, migration 20261023000000).

FirmwareCredentialBinding       -- What an upgrade signs in with, at one scope: a device-admin login (an `http` Credential, authMode "form"), or on a FortiGate a FortiOS API token
  id            UUID PK
  manufacturer  String
  assetType     String?         -- null = manufacturer-wide; "switch" | "access_point" | "firewall" (CHECK firmware_credential_bindings_type_check)
  model         String?         -- non-null only with assetType (CHECK firmware_credential_bindings_scope_check)
  source        String @default("credential") -- "credential" | "integration-token" (CHECK firmware_credential_bindings_source_check). integration-token = the discovering integration's FortiOS API token, resolved at run time via Asset.discoveredByIntegrationId (a standalone fortigate integration's apiToken, or a fortimanager's fortigateApiToken)
  credentialId  UUID? FK → Credential (SetNull) -- a `form` login on any type, or a `restapi` Credential on a firewall scope; null on a credential-source row = the credential was deleted (resolution SKIPS the row); always null on integration-token
  -- CHECK firmware_credential_bindings_token_scope_check: source = 'credential' OR (assetType = 'firewall' AND credentialId IS NULL)
  createdBy     String?
  createdAt, updatedAt
  -- SQL only: three partial unique indexes, one per scope shape (manufacturer / type / model). Resolution: model › type › manufacturer, most specific LIVE row that can sign in to THIS device wins (a token kind on a switch / AP, or an integration with no token, falls through).

FirmwareUpgradeRun              -- One flash of one asset. Identity snapshotted so history survives the image being rotated out.
  id              UUID PK
  assetId         UUID FK → Asset (cascade)
  imageId         UUID? FK → FirmwareImage (SetNull)
  platform        String
  fromVersion     String?
  toVersion       String
  engine          String        -- "fortiswitch-https" | "fortiap-https" | "fortigate-https"
  status          String        -- queued | running | succeeded | failed | unverified
  stage           String?       -- preflight | staging | compat | deploying | rebooting | verifying
  progress        Json?         -- { erase, write, verify, restart, curStep, totStep, lastMsgAt } (FortiSwitch reports percentages while flashing)
  log             Json          -- [{ t, level, msg }], capped at 500 lines; the transcript a bench tester reads
  result          String?       -- upgraded | already-current | failed | unverified
  error           String?
  verifiedVersion String?       -- what the device reported after it came back; NEVER written onto Asset.osVersion
  startedBy       String
  heartbeatAt     DateTime?
  startedAt       DateTime
  finishedAt      DateTime?
  notifyEmails    String[]      -- default []; who hears it started (+ its outcome when no booking) — rule 93, migration 20261109120000_firmware_run_notify_emails
  notifiedAt      DateTime?     -- a click-to-run run's results email, claimed before sending
  notifyError     String?
  notifyRecipients Json?        -- the To / Cc / Bcc picker spec behind notifyEmails, resolved at each send
  notifyChannelIds String[]     -- the email channels; [] = the oldest enabled one
  note            String?       -- the operator's optional note (rule 93), one line ≤ 500; in the upgrade_started Event; a booked run carries its booking's
  schedule        FirmwareUpgradeSchedule?   -- back-relation: the booking that fired this run, if any (rule 93)
  groupMember     FirmwareGroupMember?       -- back-relation: the group member this run flashed, if any (rule 122)
  @@index([assetId, startedAt]); @@index([status])
  @@index([startedAt])          -- the Events page's Calendar tab reads runs by date range (operationsCalendarService); migration 20261014130000_operations_calendar
  -- SQL only: UNIQUE (assetId) WHERE status IN ('queued','running') — one live run per asset; the concurrency guard's last line.

FirmwareUpgradeSchedule         -- A flash booked for later (business rule 93). Approved by name when booked; every gate re-taken when it fires.
  id            UUID PK
  assetId       UUID FK → Asset (cascade)
  imageId       UUID? FK → FirmwareImage (SetNull) -- null = the image was deleted; the booking is REFUSED when it fires
  toVersion     String          -- snapshotted so the booking still names its image after a delete
  scheduledFor  DateTime        -- absolute instant (the route takes ISO with an offset)
  notifyEmails  String[]        -- lower-cased, de-duplicated, ≤ 20; CHECK cardinality ≥ 1 — someone always hears the outcome
  status        String          -- pending | started | cancelled | refused | missed (CHECK firmware_upgrade_schedules_status_check)
  runId         UUID? @unique FK → FirmwareUpgradeRun (SetNull) -- linked by startFirmwareUpgrade before the runner is scheduled
  error         String?         -- why refused / missed; while pending, what a conflict-wait is waiting on
  createdBy     String          -- the booker; also the run's startedBy when it fires
  createdAt, updatedBy, updatedAt
  cancelledBy   String?
  cancelledAt   DateTime?
  firedAt       DateTime?       -- when the job acted on it (started, refused or missed)
  notifiedAt    DateTime?       -- claimed BEFORE the results email is sent: once per booking
  notifyError   String?         -- no email channel, or per-recipient send failures
  note          String?         -- the operator's optional note (rule 93): in the scheduled / rescheduled Events, handed to the run; PATCH null / "" clears it
  @@index([status, scheduledFor]); @@index([assetId, createdAt])
  @@index([scheduledFor])       -- the Events page's Calendar tab reads bookings of EVERY status by date range (operationsCalendarService); migration 20261014130000_operations_calendar
  -- SQL only: UNIQUE (assetId) WHERE status = 'pending' — one pending booking per asset (firmware_upgrade_schedules_pending_key).

FirmwareGroupSchedule           -- A GROUP firmware upgrade (business rule 122): one controlling FortiGate + the switches / APs behind it, flashed in dependency order. Migration 20261020000000_firmware_group_upgrades.
  id            UUID PK
  gateAssetId   UUID FK → Asset (cascade) -- the controlling FortiGate; the "source" a group is one-per
  integrationId String?         -- the gate's discovering integration when booked (no FK, informational)
  scheduledFor  DateTime        -- absolute instant; "Upgrade now" (rule 122(j)) books the request's instant and the minute job starts it
  concurrency   Int             -- 1–10 (CHECK); parallelism across independent branches only
  notifyEmails  String[]        -- CHECK cardinality ≥ 1; the To resolved at booking (the fallback when the spec reaches nobody later)
  notifyRecipients Json?        -- the recipient picker's spec (rule 93's shape; migration 20261210150000_firmware_group_notify_spec), resolved against the gate at the summary send; NULL = plain addresses
  notifyChannelIds String[]     -- default []; the summary's email channels, empty = the oldest enabled one
  status        String          -- pending | running | completed | cancelled | missed | refused (CHECK)
  error         String?         -- why missed
  createdBy, createdAt, updatedBy, updatedAt, cancelledBy, cancelledAt
  firedAt       DateTime?       -- when the job claimed it (or recorded it missed)
  finishedAt    DateTime?
  notifiedAt    DateTime?       -- claimed BEFORE the summary email: once per group
  notifyError   String?
  @@index([status, scheduledFor]); @@index([gateAssetId, createdAt]); @@index([scheduledFor]) -- the Calendar tab
  -- SQL only: UNIQUE (gateAssetId) WHERE status IN ('pending','running') — one group per FortiGate (firmware_group_schedules_active_key).

FirmwareGroupMember             -- One selected device of a group (rule 122) — included or DROPPED, with its topology snapshot and outcome.
  id            UUID PK
  groupId       UUID FK → FirmwareGroupSchedule (cascade)
  assetId       UUID FK → Asset (cascade)
  imageId       UUID? FK → FirmwareImage (SetNull) -- the PRIMARY approved at booking; a different primary at start DROPS the member
  fromVersion   String?; toVersion String? -- toVersion null on a member dropped for having no image
  depth         Int             -- 1 = the gate; longest path up (a dual-homed device sorts below both uplinks)
  ancestorIds   String[]        -- every hop up to the gate, nearest first — the ordering / conflict snapshot
  mclagPeerIds  String[]        -- MCLAG peers that are also members
  state         String          -- planned | waiting | running | upgraded | already-current | failed | unverified | skipped | dropped (CHECK)
  skipKind      String?         -- on skipped only (CHECK): health (does NOT hold ancestors) | subtree | cancelled | timeout
  detail        String?         -- why dropped / skipped / waiting, or the run's error
  runId         UUID? @unique FK → FirmwareUpgradeRun (SetNull) -- linked by startFirmwareUpgrade(groupMemberId)
  eligibleAt    DateTime?       -- the conflict-wait clock
  startedAt, finishedAt
  @@unique([groupId, assetId]); @@index([assetId, state])

RebootRun                       -- One reboot of one asset (business rule 115). Migration 20261013200000_reboots.
  id              UUID PK
  assetId         UUID FK → Asset (cascade)
  method          String        -- fortigate-rest | fortigate-ssh | controller-switch | controller-ap | device-rest | device-ssh | agent
  viaAssetId      String?       -- the FortiGate a managed switch / AP was restarted THROUGH (no FK)
  credentialId    String?       -- the stored credential that authorized it; NO FK (history survives a delete); null for an integration token / the agent
  authority       String        -- credential name | "Integration API token (<name>)" | "Polaris Agent"
  status          String        -- queued | sending | rebooting | succeeded | failed | unverified (CHECK reboot_runs_status_check)
  stage           String?       -- sending | down | up | verifying
  log             Json          -- [{ t, level, msg }], capped
  error           String?
  bootTimeBefore  DateTime?     -- boot time read just before the send
  note            String? Text  -- why (rule 115(d)); the booking's for a fired run. Migration 20261026120000_reboot_note
  startedBy       String
  startedAt       DateTime
  heartbeatAt     DateTime?
  finishedAt      DateTime?
  notifyEmails    String[]      -- default []; a reboot started NOW with "Email notifications": who hears it was sent and how it ended. Always empty on a booked run. Migration 20261109130000_reboot_run_notify_emails (rule 115(e))
  notifiedAt      DateTime?     -- that results email, claimed before sending
  notifyError     String?
  notifyRecipients Json?        -- the picker spec (a reboot now; a booked run reads its booking's)
  notifyChannelIds String[]
  schedule        RebootSchedule?   -- back-relation: the booking that fired this run
  @@index([assetId, startedAt]); @@index([status])
  @@index([startedAt])          -- the Events page's Calendar tab (operationsCalendarService); migration 20261014130000_operations_calendar
  -- SQL only: UNIQUE (assetId) WHERE status IN ('queued','sending','rebooting') — one live reboot per asset (reboot_runs_active_key).

RebootSchedule                  -- A reboot booked for later (business rule 115). The FirmwareUpgradeSchedule shape minus imageId / toVersion.
  id            UUID PK
  assetId       UUID FK → Asset (cascade)
  scheduledFor  DateTime
  notifyEmails  String[]        -- CHECK cardinality ≥ 1 (reboot_schedules_recipients_check); ≤ 20 typed, ≤ 200 when an automation resolved it
  notifyCc      String[]        -- default {}; an automation's booking only (rule 115(c))
  notifyBcc     String[]        -- default {}; ditto — Cc or Bcc set = one results message to the whole To line
  note          String? Text    -- why (rule 115(d)); carried onto the run when it fires. Migration 20261026120000_reboot_note
  status        String          -- pending | started | cancelled | refused | missed (CHECK reboot_schedules_status_check)
  runId         UUID? @unique FK → RebootRun (SetNull)
  error         String?
  createdBy     String
  createdAt, updatedBy, updatedAt
  cancelledBy   String?
  cancelledAt   DateTime?
  firedAt       DateTime?
  notifiedAt    DateTime?       -- claimed BEFORE the results email is sent
  notifyError   String?
  @@index([status, scheduledFor]); @@index([assetId, createdAt])
  @@index([scheduledFor])       -- the Events page's Calendar tab (operationsCalendarService); migration 20261014130000_operations_calendar
  -- SQL only: UNIQUE (assetId) WHERE status = 'pending' (reboot_schedules_pending_key).
```

---

## Notes

#### SshHostKey

**SshHostKey** — trust-on-first-use pins for SSH **server** host keys (one row per dialed `(host, port)`, plain table `ssh_host_keys`, no Asset FK — a host is often onboarded before it exists as an Asset). Written by `sshHostKeyService.verifyOrPin`: no pin → store + accept, match → accept, **differs → refuse** the connection + warn-level `ssh.host_key.mismatch`. Fingerprints are `SHA256:<unpadded base64>`, identical to `ssh-keygen -lf`. Gated per credential by `SshConfig.verifyHostKey` — **opt-in, default OFF** (default ON for new credentials), mirroring WinRM's `verifyTls`, because before this Polaris passed no `hostVerifier` to ssh2 and accepted ANY host key on every SSH path (agent install, agentless processes, the SSH probe). `buildHostVerifier` in `utils/remoteExec.ts` is shared by both `ssh2.connect` sites and fails closed. Operator list + Delete on Integrations → Polaris Agent → Windows SSH Deployment; deleting a pin is the audited recovery for a rebuilt host. See business rule 21. **Default ON since business rule 113** — only `verifyHostKey: false` opts a credential out.

#### Credential

**Credential** — named SNMP / WinRM / SSH / REST API / **HTTP** credentials for monitoring probes. **`createdBy` is the ownership dimension of the `credentials` function key** (business rule 43, migration `20260904050000_credential_ownership_and_probe_readonly`): a `write`-level role reaches only the rows it created — edit, delete AND test-with, that last one because naming a stored `id` on `POST /credentials/test` merges the row's real secrets into the probe — while `fullwrite` reaches any. Stamped once at create from the session username and never rewritten by an update, so saving a row cannot adopt it; `null` means UNOWNED (every row predating the column — deliberately NOT backfilled, since inventing an owner would hand a write-level operator every secret the install already had) and is fullwrite-only, exactly as `assertOwnership` already treats a null `createdBy` on a subnet or a contact. Indexed on `createdBy`, no FK — a username string that survives the account being deleted, like its three siblings. The `http` type carries **authentication only** — `authMode` (`bearer` | `basic` | `digest` | `form`) plus its carrier — and deliberately has no "none" mode; `form` is a device admin login held for the firmware repository (business rule 87), which posts it to the device's own login page and is the only consumer. It used to carry the whole health check as well; that half moved to a manufacturer custom widget in 2026-08 because a check varies by vendor AND model while a login varies by vendor or site, so sharing one row meant a second path needed a second copy of the same password. See business rule 33. The `ssh` type takes `password` OR `privateKey` (+ optional `passphrase` for an encrypted key — operator-supplied escrow keys only; a Polaris-generated deployment key is never exported so a passphrase would sit beside the key it protects), plus opt-in `verifyHostKey` (business rule 21). `publicKey` is present but deliberately NOT masked. Secret fields inside `config` are **encrypted at rest** by the Prisma extension in `src/db.ts` when `POLARIS_SECRET_KEY` is set (see business rule 20b); masked-on-read at the API layer as before. The same applies to `Integration.config`, `NotificationChannel.config` and the secret-bearing `Setting` rows.

#### ManufacturerProfile

**ManufacturerProfile** / **ManufacturerProfileMetric** / **ManufacturerProfileMetricOverride** / **ManufacturerCustomWidget** — operator-editable per-manufacturer telemetry profile + custom widget definitions. `ManufacturerCustomWidget.widgetType` is `gauge | line | value | table | state | http` — `value` draws the latest reading as text (with the optional `displayOptions.unit`). Display formatting, all render-time only (the stored sample and automations keep the device's number): a `displayOptions.unit` of °C / °F is shown in the INSTALL's temperature unit, converted either way (`PolarisTempUnit.toDisplay` / `displayUnitAny`; gauge min/max convert with the value), and `displayOptions.format` `duration_s` / `duration_ticks` reads the number as seconds / SNMP TimeTicks and shows "1 h 23 m" (`_cwDisplay` / `_formatDuration` in assets-snmp.js); it collects exactly like gauge / line (by symbol `type`), so automations on it are unchanged. **`state`** is a state probe (nullable `stateMap` + `labelSymbol`, `listStateProbes()` flattens them for the automation builder) — see `AssetStateSample` above. **`http`** is an HTTP CHECK (migration `20260825000000`): `symbol`/`mibId` are NULL on it (it names a request, not an OID — required for every other type, enforced in the service since the rule is per-widgetType and a column cannot express it), the definition lives in `httpCheck Json?`, and `credentialId` points at an `http` Credential (`SetNull`; NULL = unauthenticated). Every widget type is gated by `modelPattern` — blank means every asset of that manufacturer. See business rule 33.

#### ManagedAgent

**ManagedAgent** — Polaris Agent install record per Asset (os/arch, agent version, install credential, cert-pin set for dual-pin rotation, `installScriptId` = curated OS-locked install-method variant from the `agentInstallScripts` catalog — null = per-OS default). `privilegeTier` (Linux-only, default `"unprivileged"`) selects the systemd unit: **`unprivileged`** = the hardened `DynamicUser`/`NoNewPrivileges`/`ProtectSystem=strict` unit; **`ptrace`** = that same hardened unit plus `AmbientCapabilities=CAP_SYS_PTRACE CAP_DAC_READ_SEARCH`, the pair that lets the agent read other users' `/proc/<pid>/fd` for Application Map connection→PID attribution WITHOUT full root — both are required: the fd dir's open is a DAC check only DAC_READ_SEARCH passes, the readlink is the ptrace check (SYS_PTRACE alone collects zero rows; prod 2026-07-29). Operator opt-in with a warning — the pair also permits reading any process's memory and any file on the host. Unit text is written only at install/reinstall, so pre-fix ptrace agents need a reinstall; the agent (≥0.17.1, Linux) reports its actual CapEff on heartbeat (`ManagedAgent.reportedCapEff`, decoded by `utils/capEff`) so the Privilege surfaces render the VERIFIED state — a stale SYS_PTRACE-only unit shows red "reinstall" instead of looking healthy. Full **root** was retired with service control (Satellite-posture change); `privilegeTier="root"` survives only as a legacy value on pre-migration rows and is never emitted for new installs — reinstalling such an agent downgrades it to `unprivileged`/`ptrace`. Windows agents always run as LocalSystem, macOS LaunchDaemons as root, so the tier is Linux-only. The tier maps to the `[Service]` block in `src/utils/agentUnit.ts` (pure, `linuxServiceBlock`/`normalizePrivilegeTier`). The privilege change on reinstall rides `POST /assets/:id/agent/reinstall` (`privilegeTier` body field). **Reboot opt-in** (business rule 115): `rebootEnabled` (default false) is set at install (`allowReboot` on the install / bulk-install body) or later by `PUT /assets/:id/reboot/agent` (`agentRebootPermissionService.setAgentRebootEnabled`, which installs or removes the host-side marker + polkit rule first); `rebootCapable` and `bootTime` are written only by the heartbeat (agent ≥ 0.26.0). The reboot button needs `rebootEnabled && rebootCapable === true`.

#### UserTableTabs

**UserTableTabs** — per-user list-page TABS (the Assets page tab strip): one row per `(user, scope)` holding `{version, tabs[{id, name, state, savedFilterId?, savedFilterName?, defaultFilterId?, defaultFilterName?, defaultState?, favoriteIds, columnOrder}], activeId}`. Each tab carries its own filter+sort `state` (validated by the same `sanitizeFilterState` a preset uses), its own starred rows (`favoriteIds`) and its own movable-column order (`columnOrder`); a tab opened from a preset keeps only a REFERENCE for its label — editing it never writes back, since the preset may be someone else's. Strictly per-caller, no Event audit, CASCADES with the user (the UserDashboard pattern — nothing here is shared, unlike a public SavedTableFilter, which deliberately outlives its author). Absent row = the default single tab, materialized client-side and persisted only once the operator changes something. ≤20 tabs; a stale `activeId` is repaired to the first tab rather than 400-ing the layout away.

#### SavedTableFilter

**SavedTableFilter** — a named, optionally SHARED snapshot of one list page's table filter + sort state (Assets page → Filters ▾). `scope` names the table ("assets" today) and maps to the RBAC function key that already gates that page (`SAVED_FILTER_SCOPES` in `savedFilterService`) — no new permission key. `visibility` is `private` (owner only) or `public` (anyone who can read the scope; publishing needs `<key>:write`). Only the OWNER — a user, a role's holders or a region's scoped users — edits, files, deletes or re-owns it; `<key>:fullwrite` manages only an OWNERLESS one, and "Make private to me" takes any (business rule 140; `folderId` files it in a `SavedFolder`). `state` is the TableSF `getPrefs` shape `{ sfFilters, sortKey, sortDir }`, re-validated by `sanitizeFilterState` on every write because a public preset is replayed into other operators' browsers; column widths/visibility deliberately stay per-browser in localStorage. `ownerId` is SetNull (a shared preset outlives its author; the users DELETE drops only their private rows), with `ownerName` snapshotted for display. Same `(scope, owner, name)` save updates rather than duplicating.

#### TopologyLayout

**TopologyLayout** — SHARED Device Map topology node positions, one row per (siteId = FortiGate Asset id, view = `"flat"` | `computeFloorViews` area/building/floor/room/jb key); `positions` = `{nodeId: {x,y}}` pixel coords. Written full-replace by operator drags in the topology modal (debounced PUT, gated `deviceMap=write`, last-write-wins); embedded for every viewer as `savedLayouts` on `GET /map/sites/:id/topology` — server layout wins over the per-browser localStorage fallback. Cascades with the site Asset. Single writer: `topologyLayoutService`.

**The row carries TWO blobs.** `positions` is the LIVE layout — rewritten when an edit session is committed (Done Editing or Save; drags mid-edit are staged in the browser and a close mid-edit discards them), shared with every viewer. `savedPositions` (with `savedBy` / `savedAt`) is the operator's RESTORE POINT, written ONLY by the explicit Save (`POST …/topology/layout/checkpoint`) and never by a drag: a drag is not a decision, and letting one overwrite the restore point would leave nothing to reset to. That split is the whole feature — Reset stopped being one destination and became two:

- **Load last save** (formerly "Reset to last save") — the client copies `savedPositions` back over the live blob through the normal save pipeline (so both stores land it like a drag would). The restore point SURVIVES, because an operator who restores once usually wants to do it again after the next experiment.
- **Load automatic layout** (formerly "Reset to baseline") — `DELETE …/topology/layout?view=…`, sent when the edit session commits. A row carrying a restore point is EMPTIED (`positions` → `{}`, which restores nothing at render, so the column solver's own placement stands) rather than deleted; a row without one is deleted outright, which is the pre-checkpoint behavior. Emptying is what lets an operator reset to baseline and still change their mind.

NULL `savedPositions` means this (site, view) was never saved — the state every pre-existing row starts in (migration `20260904030000_topology_layout_checkpoint` backfills nothing), and what greys out the menu's last-save entry. The browser mirrors both blobs: `polaris.topology.positions:<siteId>[:<view>]` for the live layout and `polaris.topology.saved:<siteId>[:<view>]` for the restore point, which is the only half a non-writer gets (their drags were already local-only).

#### TopologyView / TopologyBackgroundImage

**TopologyView** (migration `20261110120000_topology_views`, business rules 147-149) holds a site's saved Device Map views; node positions stay in `TopologyLayout` under the view's key prefix (`v:<id>`, the default view keeping the legacy keys plus `topo`). `shownTypes` stores the SHOWN set rather than a hidden one so an operator-added asset type starts hidden. Polygons store the location group's codes in display casing, because the browser's group keys are lowercased and writing one back would rewrite the operator's casing. Rack placements are validated whole on every save (inside the rack, one placement per asset per view, no overlap on a face either occupies — a full-depth item occupies both). **TopologyBackgroundImage** rows are written by the upload route before the view names them: the edit session stages `background`, and saving it deletes the view's other images, so an abandoned upload is pruned (a day old) rather than kept.

#### FirmwareUpgradeSchedule

**FirmwareUpgradeSchedule** (migration `20261006000000_firmware_upgrade_schedules`, business rule 93) is the fourth firmware table, deliberately separate from `FirmwareUpgradeRun`: folding a booking into the run table as a "scheduled" status would have muddied `startedAt` and the one-live-run partial index, which must only ever see a flash that is actually happening. Written only by `services/firmwareScheduleService.ts` (create / update / cancel from the Firmware card; claim / settle from `jobs/startScheduledFirmwareUpgrades.ts`) and by `firmwareUpgradeService.startFirmwareUpgrade`, which sets `runId` when it starts a booked run. Every status change out of `pending` is a conditional `updateMany` on `status = 'pending'`, so a tick racing a cancel or an edit fires or changes it exactly once; a `FirmwareRunConflictError` puts a claimed row back to `pending` with `error` set and `firedAt` cleared. Two DB constraints are load-bearing: the partial unique on `assetId WHERE status = 'pending'` (two bookings a second apart still yield one) and `cardinality(notifyEmails) >= 1`. Deleting the asset cascades its bookings; deleting the image nulls `imageId` and the booking is refused when it fires.

#### FirmwareGroupSchedule / FirmwareGroupMember

**FirmwareGroupSchedule** / **FirmwareGroupMember** (migration `20261020000000_firmware_group_upgrades`, business rule 122) book a group of flashes behind one controlling FortiGate. Members are stored for EVERY selected device — dropped ones too, so the dialog and the summary email can say why — and their `ancestorIds` / `mclagPeerIds` are the topology snapshot the executor orders by; it is not re-derived when the group fires (`startFirmwareUpgrade`'s own topology gate stays the live safety net). Each member's flash is an ordinary `FirmwareUpgradeRun`, linked back through `runId`. Written only by `services/firmwareGroupService.ts` (create / cancel; the executor's passes) and by `firmwareUpgradeService.startFirmwareUpgrade` (links `runId`, sets `running`). Status changes out of `pending` / `running` are conditional `updateMany`s. Load-bearing constraints: the partial unique on `gateAssetId WHERE status IN ('pending','running')`, `concurrency BETWEEN 1 AND 10`, `cardinality(notifyEmails) >= 1`, and `(state = 'skipped') = (skipKind IS NOT NULL)`.

#### RebootRun / RebootSchedule

**RebootRun** / **RebootSchedule** (migration `20261013200000_reboots`, business rule 115) copy the firmware run / booking pair: a run is one reboot actually happening (the one-live-run partial index sees nothing else), a booking is approved when made and every gate is re-taken when it fires. `RebootRun` is written only by `services/rebootService.ts` (`startReboot` creates it and the runner on `setImmediate` keeps it current; `failOrphanedRebootRuns` fails what a restart orphaned); `RebootSchedule` by `services/rebootScheduleService.ts` (create / update / cancel from the asset slide-over; create from the `reboot` automation action via `bookRebootFromAutomation`; claim / settle from `jobs/startScheduledReboots.ts`), by `services/rebootScheduleCancel.ts` (cancel a pending booking once the device has rebooted some other way — rule 115(b)) and by `startReboot`, which links `runId`. Every booking transition out of `pending` is a conditional `updateMany`, as on the firmware table. Deleting the asset cascades both. `credentialId` and `viaAssetId` carry no FK on purpose — the audit trail outlives the credential and the gate.

#### Event

**Event** — audit log, 7-day rolling retention. Five per-asset **change events** are written edge-triggered and **unconditionally** (never behind the `change.*` family's subscription gate, since they're rare and wanted in the audit log regardless): `asset.firmware.changed` (os/osVersion), `asset.switch_port.changed` (`lastSeenSwitch`), `asset.wireless_ap.changed` (`lastSeenAp` — the exception: written ONLY while an enabled automation uses the "Wireless AP changed (roam)" trigger (`notificationChangeEvents.wirelessRoamEventsWanted`, the `change.*` subscription gate; operator decision 2026-11-09 — unconditionally, every client's every roam dominated the Events log; `lastSeenAp` itself still updates on every roam)), `asset.gateway_firewall.changed` (the freshest `AssetFortigateSighting` flipped gate), `asset.fortilink.changed` (business rule 59 — a FortiGate-managed switch's FortiLink session or AP's CAPWAP tunnel moved, as the controller sees it; the one whose LEVEL carries direction, `warning` down and `info` up). Row builders are pure and centralized in `eventLogService`; firmware deliberately suppresses a null→value first learn (that's identification, already covered by `asset.discovered`/`asset.discovery_updated`) while a connection event reports it. Discovery emits them from an end-of-run baseline rather than at each write, because Phase 7 vs Phase 11 (coarse-then-corrected `osVersion`) and Phase 7 vs Phase 7.5 (two formats for the same switch port) ping-pong within a single run. All four appear in the automations change-trigger picker. See polaris-change-impact → cross-cutting/asset-change-events.md.

#### Setting

**Setting** — key-value config store (`manualMonitorSettings`, `sampleRetention`, `mapRegions`, `mapRegionRetiredNames` (the retired region names business rule 54's sweep is bounded by — see the Notable keys block above), `agentEventLog`, `branding` (appName / subtitle / logoUrl / **`logoAccent`** + **`logoOnLogin`** + **`logoOnSidebar`** — see business rule 27 — + **`temperatureUnit`** — the install-wide DISPLAY-ONLY °C/°F choice for hardware sensors, Server Settings → Customization → Display Units. Samples are always collected, stored, rolled up and ALERTED ON in Celsius; the frontends convert at render via `public/js/temp-unit.js`, gated on each reading's own stored unit so fan RPM / voltage rails are untouched, and automation thresholds stay °C. It rides branding because that payload is unauthenticated, cached in localStorage for synchronous reads, and reaches the identity-less Dash wallboard), `appMapAutoMap`, `backupSchedule`, `backup_history`, `reservationMacPlaceholder`, `loginAccessConfig`, **`ha.config`** (the HA cluster: the three nodes and their cluster addresses, the witness placement, the etcd certificate authority, Patroni's credentials and the file-sync keypairs — see docs/HA.md. **The secret leaves are named so the seal catches them**: a password is stored as `{ password }`, a private key as `{ privateKey }` and the etcd cluster token as `{ token }`, nested under whatever describes them, because `Setting.value` sealing walks the blob recursively and matches on the KEY name. Renaming one of those leaves to something more descriptive would silently store it in plaintext. It lives in the database rather than only on disk because a failover has to leave the surviving node able to re-issue a bundle), **`ha.activeInstance`** (`{instanceId, hostname, pid, at}`, re-stamped every 30s by the scheduler role and deleted on a clean shutdown — a booting web role refuses to start when a DIFFERENT INSTALL holds a stamp younger than 90s, the last guard against two instances on one database; the id is persisted per install at `<STATE_DIR>/data/instance-id` and is deliberately not the hostname, business rule 62) and **`ha.walSamples`** (a 288-entry 24h ring of `pg_current_wal_lsn()` readings, which is what sizes the WAN link and the replication slot cap before HA is enabled), etc.). `assetSourcePriority` is RETIRED (2026-11-24): a row an older install saved is ignored; the learned-location order is fixed (business rule 22). `reservationMacPlaceholder` (`{prefix}`, default `02:0F:5E`, Server Settings → Identification) is the OUI every generated placeholder MAC starts with, and the only thing marking such a MAC as synthetic — see business rule 26. `agentEventLog` (`{enabled, minLevel, windowsChannels, linuxMinPriority, maxPerPush, perAssetHourlyCap}`, default disabled) tunes the OS event-log → audit Event ingest (`osEventLogService`); ingested host events become `os_event.<channel>` Events (resourceType=asset) visible in the Events tab.

#### HaEnrollment

**HaEnrollment** — one node joining an active/standby HA cluster (docs/HA.md). The Server Settings → High Availability tab mints a single-use token per node (`polaris_<32>`, argon2id-hashed, prefix-indexed — the `ManagedAgent` enrollment pattern) and hands the operator a thin bootstrap script carrying it. **Redeeming the token is deliberately not enough to receive anything**: the node registers as `pending`, recording `registeredFromIp` + the `sshHostKeyFingerprints` it presented, and an operator has to APPROVE it in the UI before the bundle is released. That is the whole design — a bundle carries `.env` (so the key that decrypts every stored credential), the nginx private key and the database passwords, so a leaked script must produce a request a human can reject rather than a silent handover, and the operator approves against evidence rather than a member name the requester chose for itself. The token is consumed at REGISTRATION, before approval, so a second attempt with the same token is refused and is itself visible. `requestId` (32 random bytes, unique) is the poll handle the script holds afterwards — separate from the token because by then the token is spent and a poll must not carry a credential worth stealing. Status ladder: `issued` → `pending` → `approved` → `delivered` (terminal, and the audit trail), with `rejected` / `expired` as the other terminals; `delivered` is claimed by a conditional UPDATE so two concurrent downloads cannot both win. A witness bundle carries etcd material ONLY — no `.env`, no nginx key, no database credentials, because a vote does not need to be able to impersonate the application.

```prisma
model HaEnrollment {
  id                     String   @id @default(uuid())
  role                   String   // "primary" | "standby" | "witness"
  nodeName               String   // what the operator typed when minting
  nodeAddr               String
  tokenHash              String   // argon2id
  tokenPrefix            String   // "polaris_xxxxxxxx", indexed
  expiresAt              DateTime // 24h — a human workflow, not a machine one
  requestIdHash          String?  @unique // SHA-256 hex of the poll handle (rule 117(i)); the raw handle is never stored
  status                 String   @default("issued")
  registeredFromIp       String?  // evidence the operator approves against
  registeredNodeName     String?
  sshHostKeyFingerprints String[] @default([])
  registeredAt           DateTime?
  approvedBy             String?
  approvedAt             DateTime?
  rejectedBy             String?
  rejectedAt             DateTime?
  deliveredAt            DateTime?
  createdBy              String?
  createdAt              DateTime @default(now())
  updatedAt              DateTime @updatedAt
  @@index([tokenPrefix])
  @@index([status])
  @@map("ha_enrollments")
}
```

The poll handle is a credential — it alone claims the bundle — so only its SHA-256 is stored (`haEnrollmentService.hashRequestId`; migration `20261016000000_ha_request_id_hash` renamed `requestId` and hashed the rows in flight). `expireStaleEnrollments` runs before every lookup and expires an `issued` row past `expiresAt`, a `pending` one past `APPROVAL_WINDOW_MS` (30 min) and an `approved` one past `CLAIM_WINDOW_MS` (10 min); the digest stays so the script still reads "expired". `claimBundle` also requires the caller's address to equal `registeredFromIp` (business rule 117(i), re-scan F86).

#### Tag

**Tag** / **GeocodeCache** — registry tables. The `Tag` registry is the `tags` permission key (2026-11-03: read on every role, write to change it or to put a tag on any record). `Tag` carries an optional **auto-assignment device filter**; when set, `tagAssignmentService` keeps the tag synced onto matching assets (managed sync — adds AND removes on drift). `assetCondition` is the shape: the SAME nested AND/OR condition tree the automations device filter and `Contact.assetCondition` store, validated against `DEVICE_FILTER_FIELD_OPS` and evaluated by the same `evaluateScopeCondition`, so "which devices?" is asked in one language across all three surfaces (and edited in one place — the shared `PolarisConditionBuilder`). It supersedes the flat `criteria` blob it shipped with (manufacturer/model/os/osVersion/hostname/department/location/assetType/status/subnet + the relation-backed `integration` and `fortigate`): both columns are still READ but only ONE is live per row (a write of either clears the other), pre-cutover rows fold forward through the pure `criteriaToCondition` on read, and the `migrateTagFilterShape` one-shot persists it — the `Contact` cutover repeated verbatim. `integration` is the one flat field with no tree equivalent, so a blob carrying it stays on the legacy predicate rather than being half-converted. Two asymmetries with `Contact`, both load-bearing: an **EMPTY tree is NO filter, never "all devices"** (a contact stores `and([])` deliberately as the form of an explicit All-devices checkbox; a tag has no such control, so an empty tree could only come from a half-built form and honoring it would tag the whole fleet on save), and a **decommissioned asset is skipped unless the filter mentions status** (implicit in the flat resolver's `buildPrefilterWhere`, stated explicitly for the tree so the shape cutover couldn't quietly begin tagging retired inventory). **The "Map Regions" category is locked to the Device Map**: the tag registry refuses creating a tag there and refuses MOVING one in (the same act), and a tag in it may not carry a filter at all — those tag names are already managed by the region reconcile through `RegionTagAssignment`, and a second managed-sync engine on the same NAME would spend every cycle undoing the first. Editing the map's own rows is unaffected. **Default tags:** migration `20261011200000_priority_severity_tags` seeds five manual tags in category **Priority**, one per `SEVERITIES` value (Notice / Informational / Warning / Serious / Critical), `ON CONFLICT (name) DO NOTHING` — an operator's same-named tag in any category wins, and a deleted default stays deleted. `20261012120000_priority_tags_severity_colors` then sets each one still on its seeded name, category and hex to a **severity reference** — `Tag.color` is a `#rgb`/`#rrggbb` hex OR `severity:<level>` (writers go through `normalizeTagColor` in `utils/tagNormalize.ts`; anything else is a 400), and the browser paints a reference with that severity's theme token (`tagColorCss` in `public/js/app-tags.js`), the same token `chart-severity.js` bands with, so the tag matches its severity on every theme where one hex could not. **`Tag.builtIn`** (business rule 136, migration `20261028130000_builtin_priority_tags`) supersedes "ordinary manual tags" for those five: the migration adopts a same-named row (category → Priority, colour → `severity:<level>`, id / filter / carriers kept), re-creates a missing one, and sets `builtIn = true`; a renamed default stays an ordinary tag. Set by migration only; `PUT /server-settings/tags/:id` refuses a changed name / category / colour (`assertBuiltInFieldsUnchanged`, any caller) and `DELETE` refuses the row — only the device filter is writable. The names and their severities live in `utils/priorityTags.ts → PRIORITY_TAGS`. **TagAutoAssignment** is the per-(tag,asset) provenance table that lets managed sync strip auto-applied copies without ever touching a hand-applied copy of the same tag name. **RegionTagAssignment** is the same pattern for `region:<name>` tags (`mapRegionService`): one row per (regionId, targetType asset|subnet, targetId) the reconciler itself tagged, keyed by region id so a rename doesn't disturb it — what lets the daily/6h re-evaluation strip a region tag off a device that MOVED (re-pinned gate, repointed switch, re-served subnet) while never touching operator hand-attachments or tags predating provenance.

---
### RegionNode (rule 153)

- **RegionNode** — one place in a Device Map site's region tree: `kind` (area | building | floor | room | rack | junctionBox), `name`, `level` (a floor's NUMBER, its `f:` code — rule 168, migration `20261112120000_region_floor_level`; one per building; null on other kinds and on a text-named floor not yet numbered), `parentId` (an OUTER level, self-relation, delete RESTRICT), `uniqueKey` ("<kind>|<lower name>", or "floor|<parentId>|<lower name>": unique per site, a floor per parent), `createdBy`, timestamps; cascades with the site. Written only by `regionTreeService` (build-from-descriptions only adds; create / rename / move / merge / delete). A pointer structure over description codes: no row changes a description, and an empty tree resolves every location as written.

