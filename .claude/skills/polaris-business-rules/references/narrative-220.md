# Business rule 220 — full narrative

<a id="rule-220"></a>

## Rule 220 — A role is for people or for API tokens, never both

**Why (2026-12-10, owner).** While reworking who approves browser registrations (rule 212(c)), the owner noticed that a role chosen there could also be the role an API token acts as, and decided: "A role cannot both be assigned to an API and to a user." Asked whether to enforce it only on the approver list or app-wide, the owner chose **enforce it everywhere**. A shared role couples two unrelated things: a permission edit made for a script silently changes what every person holding the role can do, and the reverse. People's roles are also where rule 114's escalation guards, the last-admin guard and rule 212(c)'s approvers are reasoned about; a token on the same role muddles all of them.

**What counts.** A role is a *people* role when a user holds it or an SSO group mapping names it, because a mapping hands its role to people at sign-in. It is a *token* role when a live (unrevoked) API token is bound to it. Revoking a token frees its role, since a revoked token acts as nobody. Deleting a role still refuses while any token row, revoked or not, references it; that is the older delete guard and is unchanged.

**Where it is enforced.** At every writer, in the service layer where one exists:
- token mint (`createToken`), which also covers the llm integration's provisioned role and token, and its re-mint;
- user create and user role change (`routes/users.ts`, which still carries inline Prisma);
- group mapping create and update.

SSO provisioning itself is not guarded. It only assigns what a mapping names, so guarding the mappings covers it, and refusing a sign-in over a pre-rule mapping would lock people out.

**Pre-rule state.** Many installs, this one included, will have tokens bound to the built-in `admin` role that people also hold. Nothing is migrated or broken: those tokens keep working and those people keep their role. The role is reported as `mixedUse`, and the Roles table names it above the table, because the table hides the protected built-ins and `admin` would otherwise never show the flag. A mixed role takes no new person and no new token. **Consequence for `admin`:** while any live token is bound to `admin`, no further account can be given `admin` until those tokens are minted again on a token-only role and the old ones revoked. The notice says how: Clone the role, mint the tokens on the copy, revoke the old ones. Token roles cannot be changed after mint (only trusted hosts are editable), so re-minting is the only path.

**Why not migrate automatically.** Splitting a shared role means new token secrets, which callers outside Polaris hold. Polaris cannot hand those out, so the operator must do it.

**Rejected.**
- Enforcing only on the approver list. The owner chose app-wide.
- Refusing SSO sign-in when a mapping's role became token-bound. Mappings are guarded at write time, and a token cannot bind a mapped role, so that state is only reachable through pre-rule data, which keeps working by design.
- Counting revoked tokens. They grant nothing.
