# Business rule 214 — full narrative

<a id="rule-214"></a>

## Rule 214 — A first-time sign-in with no group mapping gets no access

**The ask (2026-12-08).** The owner asked for "a restricted RBAC role. When a user connects for the first time, assign them that role instead of the User role. Perhaps on the dashboard, for a restricted user, it should say that they have a restricted role and to contact the administrator."

**What the code did.** The fallback was not `user`; it was `readonly`. When an SSO, LDAP or Entra App Proxy sign-in created a new account and no group mapping resolved a role, `ssoProvisioning.provisionExternalUser` (which the Azure SAML path also goes through) put it on `readonly` and set `needsRoleReview`. `readonly` reads almost everything: the inventory, the address space, events, alerts. So anyone the identity provider let through could read the whole install before an administrator had looked at them.

**Decisions.**

1. **A new built-in role, `restricted`, protected.** It cannot be edited, renamed or deleted, like `admin` and `readonly`. An editable "no access" role is one save away from being a second `readonly`, and an administrator who wants a different default should use a group mapping.
2. **The matrix is stored empty (`{}`).** `normalizePermissions` reads a missing key as `none`, so a key added later is `none` here without anyone remembering this role. The cost: a migration that seeds a new key onto EVERY role (as `tags=read` was seeded in November 2026) must skip `restricted`.
3. **Below the `readonly` floor on purpose.** The floor rule ("no built-in role reaches less than the look-only role") is about roles that exist to do MORE than look. This one exists to do nothing.
4. **Only the new-user branch changes.** An existing account's sign-in with no group match still keeps its role, so an administrator's assignment survives (unchanged). A group-mapped role still wins for a new user. `needsRoleReview` is still set, so the account appears in the review list where the administrator assigns its real role.
5. **A missing row is a 500, never a wider fallback.** If `restricted` is absent, Polaris is mis-seeded. Falling back to `readonly` would quietly undo the rule.
6. **The name is reserved.** `roleService` refuses `restricted` in any case for a custom role. The migration renames a custom role already called `restricted` (any case) to `restricted-<first 8 of its id>`, keeps its users, tokens and matrix, and records a `role.renamed` warning Event. Otherwise the insert would have collided, or the fallback would have pointed at an operator's role with unknown grants.
7. **The user is told, not shown an empty page.** The desktop dashboard is ungated, so a restricted account lands there. `dashboard.js → renderRestrictedNotice()` replaces the canvas with a card saying the account has the Restricted role and to contact the Polaris administrator. It hides the Customize / Refresh / Dashboards controls and the tab strip, and it renders and fetches no widget. The phone app shows the same message with a Sign out button instead of the shell, which would open on an Alerts tab that can only refuse. Both key on the role NAME (`isRestrictedRole()` in app.js; `user.role` on the phone), which is safe because the role is protected and cannot be renamed. The wallboard (`POLARIS_DASH_LOCAL`) has no session and is never affected.

**Rejected.**

- *Edit the `user` role down, or change the fallback to `user`.* `user` is a working role that existing accounts hold. Narrowing it would demote them.
- *Make the fallback a setting.* Group mappings already let an install choose the role a newcomer gets, by group. A setting would be a second way to say the same thing, and the default it guards should be the safe one.
- *Gate on "every key is `none`" instead of the role name.* A custom role an administrator built with nothing in it would also show "you have the Restricted role". That would be wrong, and the name is stable because the role is protected.

**Upgrade effect.** Existing accounts keep their role. Only accounts created after the update land on `restricted`. An install whose newcomers relied on getting `readonly` should add a group mapping for those groups.
