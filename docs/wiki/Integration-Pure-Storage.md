# Pure Storage

Discovers **Pure Storage FlashArray** and **FlashBlade** systems and monitors
each one as a storage asset: capacity, data reduction, I/O and latency,
controller and hardware health, network ports and open alerts. Nothing is
installed and nothing on an array is changed.

Add it from **Integrations → + Add Integration → Pure Storage**, and choose how
Polaris connects ([rule 209](Business-Rules#rule-209)):

| Connect through | Reads | Needs |
|---|---|---|
| **The array's REST API** | **one** array per integration, live | Polaris must reach the array's management address |
| **The Pure1 cloud API** | **every** array in your Pure1 organization, through one integration | only outbound HTTPS to `api.pure1.purestorage.com`; readings lag the arrays by a few minutes |

You can switch an integration between the two later. An array is known by its
**name** on both, so switching keeps the same assets.

> Built from Pure's API documentation and not yet checked against a live array
> or Pure1 organization. If a figure looks wrong, the [Query API](#query-api)
> shows what Pure actually returned.

---

## What it discovers

| Object | Becomes |
|---|---|
| **An array** (FlashArray or FlashBlade) | an Asset of type **Storage**, at its management address, with its model, Purity version and capacity |

---

## Before you add it

### The array's REST API

1. **Create a read-only user** on the array — *Settings → Users and Policies →
   Users → Create User* (FlashArray) or *Settings → Users* (FlashBlade), role
   **readonly**.
2. **Create an API token** for that user (its menu → **Create API Token**, or
   `pureadmin create --api-token polaris` from the array's CLI). Copy it.
3. Use the array's **management VIP** as the address. Purity//FA 6.x or
   Purity//FB 3.x or later is needed (REST 2.x); Polaris picks the newest
   version the array offers.

### The Pure1 cloud API

1. **Make a key pair** on any machine with OpenSSL:

   ```
   openssl genrsa -aes256 -out pure1-private.pem 2048
   openssl rsa -in pure1-private.pem -outform PEM -pubout -out pure1-public.pem
   ```

   Leave out `-aes256` for a key with no passphrase.
2. **Register Polaris** in Pure1 — *Administration → API Registration →
   Register Application*: paste the **public** key and give it the **Viewer**
   role. Copy the **Application ID** (`pure1:apikey:…`).
3. Paste the Application ID, the **private** key and its passphrase into
   Polaris. The key is stored encrypted and never leaves the Polaris server:
   Polaris signs a short-lived token with it.

---

## Configuration

| Field | Transport | What it does |
|---|---|---|
| **Array Address**, **Port**, **Verify TLS certificate** | array | where the array answers (port 443) |
| **API Token** | array | stored encrypted; blank on Edit keeps the current one |
| **Application ID** | Pure1 | the `pure1:apikey:…` ID from API Registration |
| **Private Key (PEM)**, **Key Passphrase** | Pure1 | stored encrypted; blank on Edit keeps the current ones |
| **Include / Exclude these arrays** | Pure1 | array-name filter with wildcards (`fa-prod-*`); include wins. An array the filter drops is left as it is, never decommissioned |
| **Auto-Discovery Interval** | both | 1–24 hours (default 1) |

Changing **Connect through** points the stored secrets somewhere else, so
Polaris asks you to enter them again ([rule 111](Business-Rules#rule-111)).

**Test Connection** names the array and its Purity version (array), or the
arrays Pure1 lists (Pure1).

**Monitoring** has one class card, **Arrays**, with **Add as monitored** on by
default.

---

## What is monitored

The `pure` [polling method](Polling-Methods#the-cohesity-and-pure-methods)
reads every array of the integration in one pass.

| Stream | What it reads |
|---|---|
| Response time | the array answering (array), or Pure1 having current data for it (Pure1) |
| Storage | the array's capacity and space used |
| Interfaces | each Ethernet port: configured state, link health and speed, address |
| Hardware sensors | read and write IOPS, latency and bandwidth, data reduction; each controller's mode and health; fans, power supplies and temperatures; failed or missing drives (FlashArray) or unhealthy blades (FlashBlade); open critical and warning **alerts**; on Pure1, the minutes since Pure1 last heard from the array |

There is no CPU / Memory stream. Alerts, failed parts and an offline controller
are alarms on the **Hardware Sensors** table, so a
[Hardware sensor automation](Automation-Triggers) can page on them by **sensor
name**.

### When Pure1 is the path

- Pure1 is read at most **every five minutes** (its data moves no faster).
- **If Pure1 itself cannot be reached**, the arrays are **not** marked down:
  their checks are skipped until Pure1 answers again, as when vCenter is
  unreachable.
- **An array Pure1 has heard nothing from for over an hour reads offline**, with
  a reason saying so — it may be down, or no longer sending data to Pure1.

---

## Query API

**Query API** on the integration card sends a read with the stored credentials:
GET only, and only array, space, performance, controller, hardware, drive,
alert, port and volume resources (plus `/metrics` on Pure1). Paths are under
the API version the transport uses. Every query is recorded as an Event.

---

## Known limits

- Volumes, hosts and protection groups on the array are not inventoried.
- Port traffic counters are not read; a port shows state and speed only.
- Pure1 reports the figures it keeps; a metric your organization's Pure1 does
  not carry is left out rather than shown as zero.

## Troubleshooting

| Symptom | Check |
|---|---|
| **"did not list a REST 2.x version"** | the array runs Purity older than FA 6.x / FB 3.x |
| **"Pure1 refused the application"** | the Application ID is wrong, or the private key does not match the public key registered in Pure1 |
| **"private key could not be read"** | paste the whole PEM including the `-----BEGIN` and `-----END` lines, and the passphrase if it is encrypted |
| Every array **offline** on Pure1 | they stopped sending data to Pure1 (phone-home blocked) — check one directly |
