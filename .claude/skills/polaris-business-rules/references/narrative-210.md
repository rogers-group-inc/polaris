# Business rule 210 — full narrative

<a id="rule-210"></a>

## Rule 210 — A table widget shows its index as the MIB's INDEX objects

**The ask (2026-12-07, owner).** A screenshot of the FC HBA Host Names card (`cfdmiHbaPortHostName`, CISCO-FDMI-MIB) with an INDEX column reading `101.16.0.92.186.44.255.156.114.16.0.92.186.44.255.156.114`: "can we label the index on these?" Then, choosing the split-into-columns layout: "can the widget not use index column going forward? they always need to be resolved to whatever value they're supposed to be."

**Decisions.**

1. **From the MIB, for every table widget, not an FC special case.** The suffix is the row's INDEX objects packed into arcs (`INDEX { vsanIndex, cfdmiHbaInfoId, cfdmiHbaPortId }` — VSAN 101 and two 8-byte WWNs). The MIB already says what they are, so the decode is the SMIv2 index encoding (RFC 2578 §7.7) applied to the column's own row entry. Code knows how an index is SHAPED, never where a vendor put anything (the vendor-SNMP knowledge boundary).
2. **One column per INDEX object, headed by the object's name.** The raw suffix stays on the row's hover.
3. **INDEX objects and TCs are looked up beyond the widget's module.** `vsanIndex` lives in CISCO-VSAN-MIB and `FcNameId` in CISCO-ST-TC, which an operator may never upload. The widget's module first, then any uploaded or bundled module, then a small well-known TC table (SNMPv2-TC, INET-ADDRESS-MIB, IF-MIB, the Cisco storage TCs) — names and shapes only.
4. **Decoded at read time, not at collection.** The stored samples keep the raw suffix, so a MIB uploaded later decodes the history already collected and nothing is migrated.
5. **All rows or none.** A suffix that does not fit the columns exactly (wrong MIB, unknown TC in the middle of a variable-width index) is not guessed at; when any row does not fit, the card keeps the previous text-name fallback rather than mixing decoded and raw rows.

**Not covered.** Tables with history (rule 202) and state probes name their rows their own way (the widget's name column, `labelSymbol`) and are unchanged. A row whose index objects resolve nowhere still shows the fallback.
