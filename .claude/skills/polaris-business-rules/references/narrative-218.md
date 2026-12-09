# Business rule 218 — full narrative

<a id="rule-218"></a>

## Rule 218 — A table with history can reserve its rows' addresses, and who already holds an address decides what happens

**The ask (2026-12-08, owner).** The NetScalers' virtual servers have their own addresses, and nothing in IP management said so: an operator could hand one of them to a DHCP client. The owner wanted the virtual server addresses in IP management, as Polaris's own vendor-neutral feature of a table-with-history widget (rule 202), off until ticked. It was the third batch of the lookups project, after the stored translations (rule 215) and the opt-in lookups (rule 202(a)), and was drawn on a design canvas first: the "address in use" card in its two forms, the network's IP list, and the widget's box.

**Decisions the owner made.**
- When a DHCP reservation that was pushed to a FortiGate holds the address, **Accept releases it the normal way** — `releaseReservation`, which deletes the gate's entry — and then reserves the address for the virtual server. One click fixes both Polaris and the gate.
- When the holder is another device's **interface address**, the card **explains and offers only Dismiss**: discovery rewrites an interface address every pass, so taking it would be undone, and one of the two devices is simply configured wrongly.

**Why each holder is treated as it is.** A `dns_resolved` or `observed` row is a placeholder (rules 11 and 125) and gives way to every authoritative writer, so it is replaced without a card. A firewall VIP is a fact about traffic, not a claim (rule 77), so the virtual server is stamped beside it; so is a manual row whose hostname already names the virtual server, which is the operator's own record of it. A manual or DHCP row is somebody's decision, so the operator decides. A switch, AP, gate or Generic API (`external`) row is written back by its own discovery, like an interface address, so it gets the explain-only card too.

**Why the release waits.** A NetScaler that cannot be polled reports nothing, and releasing every virtual server address then would hand them back to DHCP during an outage. So a table is only judged when its newest row is under an hour old; a row more than an hour behind that newest row is no longer reported and is released. Unticking the widget releases everything it reserved.

**Traps found while building it.**
- `acceptReservationConflict`'s merge branch sets `sourceType = "vip"` for any non-manual holder whatever the card proposed, so the address-in-use card dispatches before it.
- Discovery's `findSubnetForIp` takes the first containing network in an unordered list; the pass uses `buildIpContexts`, the most specific. A `virtual_server` row left in a wider network than the one that now holds its address is released and re-made there.
- `@@unique([subnetId, ipAddress, status])` covers `released`, so the release deletes an older released row at the address first.

**Rejected.** Raising cards through `upsertConflict` (its 30-day merge-type guard and field diff are for value conflicts, not for who owns an address); reserving IPv6 router-advertised addresses differently (an address is an address); one Event per pass instead of per row (the audit trail would not say which address).
