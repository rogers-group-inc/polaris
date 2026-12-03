# Business rule 205 — full narrative

<a id="rule-205"></a>

## Rule 205 — A spreadsheet of assets attached to the AI assistant is matched by Polaris, row by row, against the whole inventory — never by the model

**The ask (2026-12-03, owner).** "I want to be able to upload an excel spreadsheet to ralph of a list of assets and then ralph be able to tell me if those assets exist in polaris in some way. The list could be 10000 long with multiple columns."

**Decisions taken with the owner.**

1. **Polaris matches; the model reads the result.** A model cannot read 10 000 rows in its window, cannot be trusted to count them (rule 95(c)), and the rows are the owner's inventory — sending them all to a hosted model would ship the list for no gain. So the match runs server-side once per upload (and once per `rematch_sheet`), and the model is given the totals in a leading system message (`SHEET_GUIDANCE` + `sheetPromptNote`, one note per sheet of the conversation, on every turn — not on the turn that attached it, so a sheet uploaded ten turns ago is still known after its turn left the history). It reads rows through `sheet_matches`, which filters by result / matched-on kind / asset status / a column containing text and is a `create_report` source.
2. **An .xlsx reader library, not a hand-rolled one** — `read-excel-file` (and `write-excel-file` for the download), both small and maintained; `exceljs` (last release 2024, nine dependencies) and the stale npm `xlsx` were passed over. CSV is read without a library (`parseCsv`, RFC 4180, `,` / `;` / tab, UTF-8 else Windows-1252). The old binary `.xls` is refused with "save it as .xlsx or .csv".
3. **Normalized exact matches, plus a separate Partial result** — a short name against the asset's full name or DNS name, or an address the asset held (`AssetIpHistory`). Partial counts only when no identifier hit exactly.
4. **Totals in chat, the full annotated sheet as a download** — the conversation's existing report-card frame shows the totals and the columns used; Excel / CSV downloads carry every row (not a report's 5 000) with Polaris result, Matched on, Polaris hostname / IP / type / status and Notes appended, plus a link column only when `POLARIS_PUBLIC_URL` is set (a relative link means nothing inside Excel).

**How a row is decided.** Each identifier column gives the set of assets holding that value. The sets that are non-empty are intersected: one asset left → **found**; several → **ambiguous** (two assets named `printer`); none → **conflict** (the hostname names one asset, the serial another). A second identifier can therefore settle an ambiguous first. Partial hits resolve the same way. A row with no usable identifier value — blank, `N/A`, a malformed MAC, a vendor placeholder serial such as "To be filled by O.E.M." — is **no_identifier**, not "not found". A found row notes every identifier the asset holds differently ("Serial in Polaris: …"), which is the audit half of the question.

**Column detection.** A column whose sampled values are ≥ 80 % addresses or MACs is taken by its values whatever its header; a header hint needs ≥ 50 % agreement for IP / MAC / hostname and is enough alone for serial and asset tag (a serial / asset-tag header wins over hex-looking values). Headers naming something else (owner, location, model, notes…) are never identifiers. When nothing is recognized the note says so and the model asks, then calls `rematch_sheet`.

**Scale.** One upload costs four narrow reads (`loadAssetIndex`) at 100 assets or 20 000; matching is in memory. Measured 2026-12-03: a 10 000-row, 8-column workbook parses in ~170 ms and matches against 2 000 assets in ~60 ms; its stored cells are ~1.2 MB of JSON.

**Safety.** The file type comes from the leading bytes; a zip's central directory is summed first and a workbook declaring more than 200 MB inflated, more than 5 000 entries, or ZIP64 sizes is refused before it is unpacked. The CSV download prefixes a leading `= + - @` with `'`. Every read is owner-scoped through message → conversation → user (404 otherwise), like rule 95(d); the asset facts in rows and downloads are read at request time and need `assets` read.

**Rejected.** Sending the rows to the model; matching in the browser (the inventory would have to be shipped to it); a fuzzy hostname distance (false positives in a list meant to prove existence); cutting an over-cap upload silently.

**Not done (yet).** Attaching from the phone — the Chat tab shows the card and its downloads only. No design canvas was drawn for the card: it reuses the report card's frame.
