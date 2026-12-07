# Cohesity

Discovers a **Cohesity** cluster (DataProtect / DataPlatform) and each of its
**nodes**, and monitors them through the cluster's REST API: capacity, storage
domains, I/O, disk health, open alerts and the last day of protection runs.
Nothing is installed and nothing on the cluster is changed.

One integration per cluster. Add it from **Integrations → + Add Integration →
Cohesity**. It works like the [Proxmox VE](Integration-Proxmox) integration
with no guests: everything it finds is a storage system
([rule 209](Business-Rules#rule-209)).

> Built from Cohesity's API documentation and not yet checked against a live
> cluster. If a figure looks wrong, the [Query API](#query-api) shows what the
> cluster actually returned.

---

## What it discovers

| Object | Becomes |
|---|---|
| **The cluster** | an Asset of type **Storage**, named after the cluster, at the address you configured |
| **Each node** | an Asset of type **Storage**, at the node's own address |

**How Polaris knows it is the same system:** the cluster is always the one
`cluster` record of its integration; a node is matched by its Cohesity node ID,
so a node keeps its asset through an address or name change. A node's serial is
its own, or the chassis serial when the node reports none.

---

## Before you add it: set up Cohesity

1. **Create a read-only user** — *Settings → Access Management → Users → Add*:
   a local user (for example `polaris`) with the **Viewer** role. Viewer reads
   the cluster, nodes, storage, alerts and protection runs and can change
   nothing.
2. **Create an API key for that user** — *Settings → Access Management → API
   Keys → Add API Key*. Copy it straight away; it is shown once. An API key is
   the recommended sign-in: it survives a password change and needs no session.
3. Or sign in with the user's **name and password** (an Active Directory
   account too — give its domain). Polaris exchanges them for an access token
   that lasts 24 hours and signs in again when it expires.
4. Use the cluster's **VIP or FQDN** as the address, so the integration keeps
   working while one node is down.

**Default accounts.** A new cluster's `admin` account has a well-known default
password. Change it, and do not give Polaris an administrator: a Viewer is all
it needs.

---

## Configuration

### General

| Field | What it does |
|---|---|
| **Cluster Address** | the VIP or FQDN. Port **443** unless you changed it |
| **Verify TLS certificate** | on by default. Turn it off only while the cluster still has its self-signed certificate |
| **Sign in with** | **API key** (recommended) or **User name and password** |
| **API Key** / **Password** | stored encrypted; leave blank on Edit to keep the current one |
| **Domain** | blank for a local user (`LOCAL`); the AD domain for a directory account |
| **Auto-Discovery Interval** | 1–24 hours (default 1): how often to look for added or removed nodes. Health and figures are read every monitor tick regardless |

### Test Connection

Names the cluster, its software version and its node count.

### Monitoring

One class card: **Cluster & Nodes**. **Add as monitored** is on by default, so
the cluster and every node are monitored as soon as they are discovered.

---

## What is monitored

The `cohesity` [polling method](Polling-Methods#the-cohesity-and-pure-methods)
reads the cluster's API once per tick for the cluster and every node.

| Stream | Cluster | Node |
|---|---|---|
| Response time | ICMP to the address you configured | ICMP to the node; the cluster's own report when it has no address |
| Storage | cluster capacity and each **storage domain** | the node's capacity |
| Interfaces | — | each network interface: state, speed, traffic, errors and drops |
| Hardware sensors | read and write operations, bytes and latency (the cluster's 30-second window), open critical and warning **alerts**, **failed protection runs** and runs that **missed their SLA** in the last 24 hours | **offline disks**, each disk's health and SSD wear, maintenance mode |

There is no CPU / Memory stream: Cohesity publishes no figure worth charting.

Alerts, protection-run failures and disk problems show as alarms on the asset's
**Hardware Sensors** table, so a [Hardware sensor automation](Automation-Triggers)
can page on them: filter by **sensor name** (for example *Open critical alerts*
or *Failed protection runs*). Storage domains and protection runs are re-read
every five minutes; everything else every tick.

---

## Query API

**Query API** on the integration card sends a read to the cluster with the
stored credentials: GET only, and only cluster, node, alert, storage-domain,
interface, disk and protection-run paths. Every query is recorded as an Event.

---

## Known limits

- Protection jobs and objects (VMs, databases, file shares that are backed up)
  are not inventoried — only the cluster's own health and its run summary.
- Cohesity Helios (the SaaS control plane) is not supported; point the
  integration at each cluster.

## Troubleshooting

| Symptom | Check |
|---|---|
| **"Cohesity rejected the API key"** or **"refused the account's token"** | the key was deleted or the user lost its role; with a password, also check the domain |
| Interfaces empty on every node | the cluster's software does not answer `/public/interface` with statistics — open it in the [Query API](#query-api) |
| A node missing | it is marked for removal, or the user's role cannot see it |
