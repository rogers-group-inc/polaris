# Address in use

The Conflicts card for business rule 218: a table-with-history row whose widget ticks
**Reserve addresses** (a load balancer's virtual server) wants an address that another
reservation already holds. Drawn by `public/js/events.js` (`renderAddressClaimCard`) for a
conflict that carries `addressClaim`.

- **Header.** A `.badge-source-device` "Virtual server" badge, the address (click to copy),
  the network, and a `.badge-level-warning` "Address in use" badge on the right.
- **Why.** One `.hint` line under the header says which virtual server on which load
  balancer wants the address.
- **Table.** Field · Held by now · Virtual server. Source (the holder's source label, plus
  "pushed to <gate>" when it was pushed; the virtual server's load balancers and widget),
  Hostname, then MAC when the holder has one and Port when the row reports one.
- **Takeable holder** (manual, DHCP reservation, DHCP lease). Reject and Accept, with a hint
  saying what Accept does: it releases the holder (unpushing it from the gate when it was
  pushed), then reserves the address for the virtual server.
- **Device's own address** (interface IP, an external IPAM's row). Dismiss only. The text
  says to fix the device: discovery would write the address back.
- **Rejected or dismissed.** Not raised again for that holder.
