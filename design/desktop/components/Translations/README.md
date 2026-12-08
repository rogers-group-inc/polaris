# Translations

The asset slide-over's **Translations** tab on a FortiGate (business rule 215): the gate's
own VIPs and virtual servers, as the last discovery run read them, drawn by
`public/js/assets-network.js` (`_renderAssetTranslations`) from
`GET /assets/:id/translations`.

- **When.** Drawn only on a firewall discovered by FortiManager or a standalone FortiGate
  whose read returned at least one translation; sits after IPsec in the tab strip.
- **Strip.** `_currentStateStripHTML`: "Translations (6 VIPs · 1 virtual server)", an
  "every discovery run" chip, the freshness stamp. No Poll button: the data is read by
  discovery, not polled.
- **Note.** The `.empty-state` box under the strip names the source (FortiManager or the
  FortiGate) and says which columns are Polaris's own lookups.
- **Table.** Name (a `.row-menu-trigger` when the row has a device or network to open; a
  VDOM other than root as a second line) · Type ("VIP" / "Virtual server", the second line
  port forward / static NAT / range, or the server type and load-balance method) ·
  External (`ip:port` on a port forward) · Interface · Protocol · Maps to · Device ·
  Network · Comment. A VIP with several mapped ranges stacks one line per range in Maps
  to, Device and Network.
- **Lookups.** Device is the inventory asset at the mapped address (an `.asset-link`), or
  "N devices" across a small range. Network is the IP-management network holding it,
  chosen gate-aware; an address no network holds reads **Not in IP management** in
  `--color-warning`. Without `subnets:read` the Network column is not drawn at all.
- **Virtual servers.** A ▶ / ▼ toggle before the name opens the real servers, nested with
  the tree elbow; each shows `ip:port`, its status as a badge (`.badge-monitored` active,
  `.badge-monitor-passive` disabled), and its own Device and Network. Closed at first; the
  open set is remembered per user per asset. Sorting or filtering flattens the table and
  each real server names its server on a second line.
- **Row menu.** Open device (primary when there is one), Open network.
- **Phone.** The phone's page is [TranslationsPage](../../../mobile/components/TranslationsPage/README.md).
