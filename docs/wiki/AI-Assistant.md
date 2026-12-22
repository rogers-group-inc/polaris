# AI Assistant

A chat assistant in the bottom-right corner of every page, backed by a language
model **you run** — Ollama, LM Studio, vLLM, the llama.cpp server, LocalAI or
Open WebUI — or an **Azure AI Foundry** deployment (GPT or Claude). Ask it about your devices, alerts, networks and events, have it build
a report you can download, ask it to help correlate an outage, or ask how
something in Polaris works.

> **It sees only what you can see.** Every lookup the assistant makes runs with
> **your** permissions — the assistant can never show you more than your role
> already can. It can only look things up: it never changes, acknowledges,
> pushes or deletes anything. See [rule 95](Business-Rules#rule-95).

---

## Turning it on

1. **Integrations → + Add Integration → AI Assistant.**
2. Fill in the model server:

| Field | |
|---|---|
| Assistant name | what people see in the chat window — its title, the button's tooltip and the greeting (blank = "Assistant"). The model is told to answer to it |
| Provider | **Local / OpenAI-compatible** (the default) for a server you run, or **Azure AI Foundry** — see [Azure AI Foundry](#azure-ai-foundry) below for that form |
| Host / IP, Port | where the model server listens — Ollama's default port is `11434` |
| API path | `/v1` for Ollama, LM Studio, vLLM and llama.cpp; `/api` for Open WebUI |
| Use HTTPS / Verify TLS | for a server behind TLS; untick Verify for a self-signed lab certificate |
| API key | only if the server requires one; stored encrypted |
| Model | pick from the server's own list — **Load models** (or Test Connection) fills it. Each model is marked **✓ tool calling**, **✗ no tool calling** or **tool calling unverified**. Leave it on **Auto** to use the server's first tool-calling model |
| Allow loopback | tick only when the model server runs **on the Polaris host itself** (`localhost`). In a container, use the host's LAN address instead |
| Accepts images | tick when the model can read images, so people can [paste screenshots](#screenshots) into the chat — a vision model such as `qwen2.5vl` or `llama3.2-vision` on Ollama, GPT-4o or later, or any Claude model. A text-only model refuses them. Ticked by default for a Claude deployment |

3. **Test Connection**, then **Create**.

Pick a model that supports **tool calling** — for example Qwen 2.5 / 3,
Llama 3.1 or newer, or Mistral Small. A model without it can chat, but cannot
look anything up. Larger models follow instructions and choose lookups better;
on modest hardware a 7–14B model is a reasonable start.

**How Polaris knows which models call tools.** The model list itself never
says. On **Ollama**, Polaris reads each model's reported capabilities, so the
marks are the server's own answer, and embedding-only models are left out of
the list. On other servers every model starts as *unverified*; **Check tool
calling** asks the selected model, once, to call a dummy tool and records
whether it did. That costs one model request, so it runs only when you ask.

**Every save checks it for you.** After you create or save the integration,
Polaris asks the model it will actually use (the one you picked, or the Auto
choice) to call a dummy tool, then shows the result in a notification and on
the card's **Tool Calling** row: **✓ Verified**, **✗ Not supported — chat
only, no lookups**, or **Could not tell**, with the model's name and when it
was checked. Changing the provider, host, port, API path or model clears the
result until the next save checks again.

### Azure AI Foundry

Choose **Azure AI Foundry** as the Provider to use a **GPT** deployment from an
Azure OpenAI or Foundry resource, or a **Claude** deployment (Claude Haiku,
Sonnet or Opus from the Foundry model catalog). The form then shows:

| Field | |
|---|---|
| Endpoint | the resource's endpoint from its **Keys and Endpoint** page, e.g. `https://my-resource.openai.azure.com` (a `…services.ai.azure.com` endpoint works too). For Claude, paste the deployment's **Target URI**. Paste it whole — anything from `/openai` or `/anthropic` on is ignored |
| API shape | for GPT, **v1** (the default — `/openai/v1`, no API version needed) or **Deployments** for the older dated path, which also asks for an **API version** such as `2024-10-21`. For a Claude deployment choose **Claude (Anthropic Messages API)** |
| Authentication | **API key** — Key 1 or Key 2 from Keys and Endpoint — or **Entra ID app**: the app registration's Tenant ID, Client ID and Client secret. Give the app's service principal the **Cognitive Services OpenAI User** role on the resource (for Claude, **Foundry User** or **Cognitive Services User**). Keys and secrets are stored encrypted. **Token scope** is advanced; leave it blank for the default (`https://cognitiveservices.azure.com/.default` for GPT, `https://ai.azure.com/.default` for Claude) |
| Deployment name | the name **you gave the deployment** in Foundry, not the model's name |
| Omit temperature | GPT only: tick for reasoning models (o-series, gpt-5), which refuse it. If you forget, Polaris retries once without it. Claude never gets a temperature, so the box is hidden |
| Context window | under **Assistant Behaviour** — set it to the deployment's window: `1000000` for Claude Haiku, Sonnet or Opus 5.5. Left blank, Polaris uses 200000 for a Claude deployment and 128000 for a GPT one. A **model-router** deployment picks a different model for each request, some with smaller windows, so Polaris budgets it at 128000 whatever you enter |

**Test Connection** sends one short chat message to the deployment, the only way
to prove the endpoint, the credential and the deployment name are all right. It
runs only when you click it — nothing re-tests the integration in the background,
so it costs tokens only then. Everything else — lookups as the
person asking, read-only, the role and token it creates — is the same as for a
local server.

### What creating it also does

Creating an AI Assistant integration also creates, for the **model server's own
use**:

- a **read-only role** named `llm-<integration name>` — it reads inventory,
  networks, alerts, events and maps, and **cannot** read credentials, API
  tokens, users, roles, sign-in settings, automation scripts or server settings;
- an **API token** bound to that role.

The token is shown **once**, with the Polaris API base URL. Give both to the
model server if you want it to call Polaris itself (an Open WebUI tool, an MCP
server, a script — see [REST API](API)). The chat in Polaris does **not** use
this token. Use **Regenerate Token** on the integration card if it leaks;
deleting the integration deletes the token and the role.

Because it creates a role and a token, adding an AI Assistant integration needs
**Read-Write on Roles and on API Tokens** as well as on Integrations.

### Who sees the button

Anyone whose role has **AI Assistant** at Read (every built-in role does, the
read-only role included) — once at least one AI Assistant integration is enabled.
To hide it from a role, set **AI Assistant** to None under
[Users → Roles](Users-Roles-and-Permissions).

The same people get a **Chat** tab in the [phone app](Mobile-and-Dash), in the
slot Networks otherwise takes (Networks moves to More). It opens the same
conversations as the desktop.

---

## Using it

Click the round button in the bottom-right corner. The chat window opens:

- **Move** it by dragging the title bar; **resize** it from the top-left
  corner. **Double-click** the title bar to send it back to the corner, or the
  top-left corner to restore the default size. Its top edge stops just below
  the page's top bar, so the title bar and the corner are always in reach; a
  window too tall for the space is shortened to fit. Like the rest of the page
  it stays inside the [Layout](Navigation-and-Account#layout) column (16:9, 16:10 or
  Auto), and a window you moved keeps its place relative to that column, so it
  follows when you change the layout.
- It stays put when you change page, and an answer that is still being written
  carries on — the next page shows *Still answering…* and then the answer.
  **Stop** is the only thing that stops it.
- **Esc** or the **–** button collapses it back to the button. If an answer
  finishes while it is collapsed, the button shows a dot.
- **Enter** sends; **Shift+Enter** starts a new line.
- Answers appear as they are written. While it works you see what it is doing —
  *looked up assets*, *checked alerts*, *searched the Polaris help*. **Stop**
  cuts an answer off; what was written so far is kept.
- Before the first word, the reply shows how long it has been working —
  *Thinking… · 12s*. A **thinking model** (Qwen 3, DeepSeek-R1 and similar)
  reasons privately before it answers, which can take a minute on modest
  hardware; while it does, the line reads *Reasoning… 2,340 characters · 25s*
  so you can see it is making progress. The reasoning itself is never shown or
  saved.

Talk to it normally — follow-up questions use the earlier conversation as
context. Some things to try:

- *What's down right now, and what do those devices hang off?*
- *What else alerted within an hour of fw-nsh-01 going down last night?*
- *Which networks are more than 80% full?*
- *Build a report of every FortiSwitch with its serial and firmware.*
- *Report the highest average memory of the FortiGate-61F firewalls over the last week.*
- *Which servers in my region peaked above 90% CPU yesterday?*
- *What goes down if core-sw-01 goes down?*
- *Which automatic services are stopped on the SQL servers?*
- *Which switch port is 0a:11:22:33:44:55 plugged into?*
- *Which path checks failed from the branch sites this week?*
- *What are the busiest WAN links this week?*
- *How do I set up a maintenance window that repeats monthly?*
- *How many devices are down in my region?*
- *How many FortiGates do we have per region, and on which firmware versions?*
- *Why are the hardware sensors unresolved on our Fortinet profile?*
- *Which object in PowerNet-MIB carries the battery temperature?*
- *Which automation alerts when a firewall's CPU is high?*
- *What API endpoint creates an automation, and what permission does the token need?*

A few kinds of question follow a set procedure, so the answer is built the same way
every time: **why did a device go down** (the device, then alerts and events around
the time it changed, then the device it hangs off), **what changed** since a time,
**is a device healthy**, **which networks are filling up**, **how many devices,
and broken down by what** (counted by Polaris across every match — by model,
region, type, firmware, site and more — never counted from a list), **CPU and memory**
(the ranking for the devices you named, the period it covers, and how many had
no data), **who has an address**
(*look up 203.0.113.25*) — which also finds a device that held the address on
another interface or in the past, and says when, and a firewall whose IPsec
tunnel or VPN peer is at that address — and **manufacturer profiles and MIBs**
(the vendor's profile and whether each row resolves, the MIBs uploaded under its
name, then the vendor's own module to find the right object). Each answer keeps
what the data shows apart from what the assistant infers. A device named in an
answer is a link: click it to open its details.

It can also read **manufacturer profiles** (each row's symbol and whether it
resolves, and why not), the **MIB Database** (the modules uploaded under each
manufacturer, and the objects inside one: OID, type, enum values, which table a
column belongs to), and **automations** (what each one watches, its scope and its
actions; secret headers on API-call actions stay masked). Each needs the matching
permission on your role (Manufacturer Profiles, MIB Database, Automation
Management). When it suggests a profile row or a widget, it names only objects it
found in your uploaded MIB, and it never makes the change: it tells you where to.
See [Manufacturer Profiles](Manufacturer-Profiles).

It can also rank devices by **CPU and memory** — average and peak, over any
period you name (the last 24 hours if you name none), for any set of devices you
can describe the way you would filter the Assets page (a model such as "61F", a
manufacturer, a type, a region). Polaris computes the figures from the same
stored samples the device's CPU / memory chart draws, so the two agree: the raw
samples while they are still kept, the hourly or daily averages for an older
period. A device that reports no CPU or memory (one monitored by ping or SSH
only) is counted, not listed. Each row also shows the device's **uptime** and
when it came up, so *a PDF of the firewalls sorted by uptime, with their memory*
is one report. Ask for a report to get the whole ranking as a download. This
needs **Assets** read.

It can list **services** on devices running the [Polaris Agent](Polaris-Agent)
(systemd units and Windows services): their state, startup type, CPU and memory.
Ask for the ones that *should be running but aren't*: a failed systemd unit, or a
Windows service set to start automatically that is stopped.

It can **find an endpoint** by MAC or IP from what your switches, gateways and
access points have learned: the switch port and VLAN it is plugged into, the
gateway that pairs its IP and MAC, or the access point, SSID and signal of a
wireless client, each with how long ago it was seen. A MAC is learned on every
uplink between it and the core as well as on the port it is really plugged into,
so the assistant leads with the port that holds the fewest MACs. Ask *what is on
port 12 of sw-ctl-02* to see what is connected to a port.

It can report on **interfaces and switch ports**: status, speed, VLAN and PoE for
every interface, and for interfaces selected for monitoring, average and peak
traffic, utilization of the link speed and error counts over a period. Ask for
the busiest WAN links, ports that are down (link down although enabled, not
ports someone shut), ports logging errors, or PoE faults. Traffic is only
recorded for monitored interfaces, so the others show their state only.

It can read **[Path Monitor](Path-Monitor)** results: for each check and each
place it runs from (an agent host or the Polaris server), the availability and
average and peak latency over a period, the last error and when it last failed.
This needs **Path Monitor** read on your role.

It can walk the **dependency tree** around a device: what it hangs off, hop by
hop to the top, and what sits behind it, with how many of those are down or
suppressed right now. When the device is down because something above it is,
it names that device, the same one the alert names.

It can read **everything a device's details page shows**: every address and MAC
it has, its notes and HA role; the switch, access point and firewall it was last
seen behind, its MCLAG peer, the VIPs that publish it and its contacts; its
uptime and when it last restarted; how each
stream is polled and why, the automation that decides it is down, its
maintenance and its last poll errors; its hardware modules, disks, temperatures,
fans and power supplies; LLDP neighbors, wireless radios and clients, SD-WAN
rules and members, IPsec tunnels and VPN users, the MAC and ARP tables,
processes and their connections, installed software, virtual machines and
containers, the Polaris Agent, firmware and reboot state, which integrations
report it, and its active alerts with the automations that apply. Ask *what
temperature is fw-nsh-01 running at* or *which ports on sw-02 have LLDP
neighbors*. Uptime is also on every device list, so *firewalls by uptime* or
*which switches rebooted most recently* is one lookup; a device whose only probe
is ping, SSH or WinRM reports no uptime. It reads what Polaris last collected; it never polls the device,
runs an SNMP walk or looks up DNS. VIPs need **Reservations** read, contacts
**Address Book** read and gate sightings **Asset Quarantine** read, as on the page.

Who is **connected through a FortiGate's IPsec or VPN** is its own lookup, and it can
be a report. Ask for one kind of connection: ADVPN spokes, ADVPN shortcuts, other
dial-up sites, FortiClient IPsec users or SSL-VPN users, or everything except the remote-access users. You can also narrow it to
one tunnel. Each row has the peer's public address, its tunnel address, the device
Polaris matched it to and how long it has been connected. *Export the public IPs of
the ADVPN peers connected to hub-fw-01 as a CSV, not the remote-access users* is one
report. Name several gates and their sessions land in one table. These rows are what
each gate reported at its last full pass, the same data as the asset's **IPsec** tab.

It can open **one network** the way its slide-in does: purpose, VLAN, the
FortiGate and interface serving it, when it was last discovered, how many
addresses are held and by what (reservation, lease, interface, VIP), conflicts,
failed pushes, the first free addresses, and each held address with its
hostname, MAC, owner, notes and the asset on it. Without **Reservations** read
it says which addresses are held but not by whom.

It knows **your role and access**, and the **regions and tags assigned to you**
(from your role, your account and your sign-in groups) — so "my region" means
your regions, and "how do I…" answers say whether your role can do it. That
knowledge only shapes the answer: every lookup is still checked against your
role.

**Decommissioned** assets and **deprecated** (retired) networks are left out of
answers, counts and reports unless you ask about them ("list the decommissioned
switches"). Searching for one by name still finds it.

### Reports

When you ask for a report, list or export, the answer carries a **report card**
with a preview and **CSV**, **PDF** and **Markdown** download buttons. Polaris
runs the query itself (up to **5,000 rows**), so the rows are an extract from the
database, never typed by the model. The report is saved with the conversation:
reopening it later downloads the same figures you saw then.

To narrow a report or lookup to particular devices, name them: *"just those 15
firewalls"* matches each hostname exactly. If you ask for a filter or column
Polaris doesn't have, the assistant says it was left out instead of handing back
an unfiltered table.

A report carries **every column** the lookup has unless you name the ones you want.
*"Export the IPsec sessions"* gives you the gate, tunnel, public IP, tunnel IP,
status, uptime, bytes in and out and the rest. Ask to **remove duplicates**
(*"only unique public IPs"*) and Polaris keeps the first row for each value and
adds a **Duplicates removed** column counting what each kept row stood for. This
works across devices as well: combine two hubs in one report and a spoke connected
to both appears once.

Name a format and you get only that one: *"a PDF of the switches acquired
before 2022"* shows just the **PDF** button. The first PDF in a session takes a
moment to prepare; the card says *Preparing PDF…* until it is ready.

Asset lookups and reports carry each device's **Acquired** date, **warranty
expiry** and **purchase order** from its General tab, so you can ask for
*"firewalls whose warranty expires before 2027"* or *"the 20 oldest switches"*.
The Acquired date is the one the General tab shows: the date entered on the
asset, or — when none was entered — the day Polaris first saw it. The assistant
says which it is, and a report has an **Acquired from** column for the same.

### Help questions

Questions about using or configuring Polaris are answered from this wiki — the
assistant searches it first and links the page it used. If the help has nothing
on it, the assistant says so. Questions about Polaris's REST API (endpoints,
request bodies, the permission a token needs) are answered from the in-app API
reference at `/api`, and link to the endpoint there. An ordinary how-to question
still gets the wiki page for the screen. Links in an answer can only point to a
real page of this wiki or to a page inside Polaris; any other link the model
writes is shown as plain text.

---

## Slash commands

Type **/** in the message box to see them. Keep typing to filter; **↑ / ↓** to
move, **Tab** or **Enter** to pick, **Esc** to close.

| Command | What it does |
|---|---|
| `/clear` | Clear this conversation and start over in the same thread |
| `/new` | Start a new conversation (this one stays in history) |
| `/resume` | Reopen the conversation set aside after a spell without activity |
| `/history` | Open your past conversations |
| `/retry` | Ask for the last answer again |
| `/report <what>` | Build a downloadable report, e.g. `/report switches down in the last 24h` |
| `/docs <question>` | Answer from the Polaris help, e.g. `/docs how do maintenance windows work` |
| `/export [md\|pdf]` | Download this conversation, reports included |
| `/rename <title>` | Rename this conversation |
| `/delete` | Delete this conversation permanently |
| `/model [name]` | Show the model in use, or switch to another AI Assistant integration |
| `/memory` | See and edit what the assistant remembers about you |
| `/remember <text>` | Save something about you for future conversations, e.g. `/remember I look after the Nashville sites` |
| `/help` | List these commands |

---

## Screenshots

When the model can read images (**Accepts images** on the integration), you can
show it what you are looking at:

- **Paste** a screenshot into the message box (**Ctrl+V** after Print Screen or
  the Snipping Tool), or **drag** an image file onto the chat window. It waits
  as a thumbnail above the box; **×** removes it. Up to **4** per message.
- Add a question, or send the screenshot on its own, and the assistant says
  what it shows. Example: paste an asset's **General** tab and ask *"why does
  it say there is no acquired date?"*.
- Large screenshots are shrunk to 1568 pixels on the long side before they are
  sent. PNG, JPEG, WebP and GIF are accepted.
- **A screenshot shows the assistant where to look. It does not tell it what is
  true.** The assistant still looks the facts up with your permissions. If its
  lookup disagrees with the screenshot (an older screen, say), it tells you so
  and goes with the lookup.
- Screenshots are **saved with the conversation**: you see them when you reopen
  it, and follow-up questions can refer to them. They are private to you and
  deleted with the conversation. Only the four most recent are sent with each
  new question.
- **Mind what is on screen.** A screenshot goes to the model server like
  everything else you type. On a hosted model (Azure AI Foundry) it leaves your
  network. Crop out passwords, keys and personal data first.
- A copy from Excel or Word pastes as **text**, not a picture.
- With a text-only model nothing is attached. A note says the model is not set
  to read images.

See [rule 95](Business-Rules#rule-95).

## Checking a spreadsheet of assets

Attach a spreadsheet and ask whether the devices in it are in Polaris: a
purchase list, an audit export, another team's inventory. Polaris checks
**every row** against the whole inventory itself. The assistant does not read
your rows to guess at them, so a 10,000-row list is answered as exactly as a
10-row one.

- Click the **paperclip** beside the message box, or **drag** an `.xlsx` or
  `.csv` file onto the chat window. It waits above the box; **×** removes it.
  One spreadsheet per message, up to **10 MB** and **25,000 rows**. An old
  `.xls` workbook must be saved as `.xlsx` or `.csv` first. In a workbook,
  **every worksheet** that has a table is checked, each as its own list with
  its own card and download. Tabs with only a note or a heading are skipped.
  Up to **10** worksheets, and the 25,000 rows count all of them together.
- Polaris finds the columns that identify a device (**hostname or DNS name,
  IP address, MAC address, serial number, asset tag**) from their headings
  and from what is in them. A column of addresses is used whatever its heading
  says; a **Name** column of people's names is not. Columns such as owner,
  location or model are kept in the download but never used to match.
- Each row gets one result:

  | Result | Meaning |
  |---|---|
  | **Found** | one asset matches. When several identifier columns have a value, they all agree on it |
  | **Partial match** | nothing matched exactly, but a short name matches an asset's full name (`web01` and `web01.corp.local`), or the address is one an asset **held before** |
  | **Ambiguous** | more than one asset fits, e.g. two assets both named `printer`. Another column, such as the serial, can settle it |
  | **Conflict** | the row's identifiers point at different assets, e.g. the hostname names one device and the serial another |
  | **Not found** | no asset has any of the row's identifiers |
  | **No identifier** | the row has no usable hostname, IP, MAC, serial or asset tag. Blanks, `N/A` and placeholder serials such as *To be filled by O.E.M.* do not count |

  A Found row also notes anything Polaris holds **differently**, e.g.
  *Serial in Polaris: FGT60F…*. Decommissioned assets are matched and counted
  separately.
- A card on your message shows the totals and the columns used, with
  **Excel** and **CSV** buttons. The download is your whole spreadsheet with
  **Polaris result**, **Matched on**, the matched asset's hostname, IP, type
  and status, and **Notes** added on the right. A link column to each asset is
  added when the server's public URL is set.
- Ask follow-ups: *"which ones are missing?"*, *"any of them decommissioned?"*,
  *"give me a report of the conflicts"*. If a column was read wrongly, say so,
  e.g. *"the S/N column is the serial, and ignore Owner"*. The assistant
  re-checks the sheet and the card updates.
- Checking a spreadsheet needs **read access to Assets**. The spreadsheet is
  saved with the conversation, private to you, and deleted with it. Only the
  totals and the rows the assistant looks up go to the model server.
- The phone's Chat tab shows the card and its downloads; attach from the
  desktop.

See [rule 205](Business-Rules#rule-205).

## Conversations

- Conversations are **saved** and reopen where you left off. The history button
  (or `/history`) lists them; rename or delete from there.
- Every question and answer shows **when it was sent**: the time for today, the
  date and time for anything older. The assistant sees those times too, along
  with which lookups each earlier answer ran. So when a conversation spans an
  update, it re-checks an older answer before relying on it, rather than
  repeating it or wrongly taking it back.
- After **30 minutes without activity** by default — set it with **Start a fresh
  chat after** on the integration; 0 turns it off — (no question, answer or opened
  conversation in this browser) the window starts a **fresh chat** the next
  time it loads or opens, or within a minute on a page left open. Nothing is
  deleted: `/resume` reopens the conversation it set aside, and it is still in
  History.
- **Conversations follow you between the desktop and the phone.** Opening the
  chat continues the conversation you used most recently on either device, as
  long as it was within that same idle time — unless you have used this device
  more recently since. A chat open on both at once does not update live; reopen
  it, or open it from History.
- They are **private to you** — no other user, administrators included, can
  read them.
- A conversation untouched for **90 days** is deleted automatically. Change
  the period with **Keep conversations for** on the integration (it applies to
  every assistant on the install; changing it needs **Server Settings → System**
  at Read-Write, and is recorded in the event log).
- Only the most recent turns are sent to the model with each question — at most
  *Messages of history sent* (20 by default), and fewer when they would not fit
  the model's **context window** — so a very long conversation forgets its
  beginning; `/new` starts fresh.
- The [event log](Events) records that you asked something and which lookups
  ran — never what you asked or what was answered.

## Memory

The assistant can remember a few short things **about you** between
conversations — your team, the sites you look after, how you like answers — so
you don't have to repeat them.

- **It saves what you tell it.** Say *"I look after the Nashville sites"* or
  *"remember I prefer short tables"* and it saves a note; a line under the
  answer says *Remembered: …*. Say something is wrong or no longer true and it
  removes it (*Forgot: …*).
- **It only saves what you typed in that message.** It cannot save something it
  looked up, or text from a device name or description — so nothing on the
  network can plant a note in your memory.
- **Never** addresses, networks, MAC addresses, links, passwords, keys or
  tokens — Polaris refuses those, whether the assistant or you try to save them.
- **The Memory button** in the chat window's title bar (or `/memory`) lists every
  note, with who saved it. Add one there or with `/remember <text>`, remove one,
  or **Forget everything**. Up to 25 notes of 200 characters each.
- **Remember things about me** in that drawer turns it off: the assistant stops
  reading and saving notes, and the ones you have are kept until you turn it
  back on or remove them.
- Your memory is **private to you** — no other user, administrators included,
  can read it — and is deleted with your account. The [event log](Events)
  records that your memory changed, never what it says.
- Notes are background about you, not facts about your network: the assistant
  still looks up devices, alerts and networks with your permissions every time.
  Notes count against the model's **context window**, so a small window leaves a
  little less room for the conversation.

See [rule 95](Business-Rules#rule-95).

## Tuning (on the integration)

| Field | |
|---|---|
| Temperature | lower = more factual and repeatable; 0.2 is the default |
| Lookup rounds per answer | how many rounds of lookups one answer may take (default 8) |
| Rows per lookup | rows one lookup hands the model (default 200); reports go to 5,000 regardless |
| Messages of history sent | the most earlier turns sent with each question (default 20); older ones are dropped first when they would not fit the context window |
| Context window | the model server's context size in tokens (blank = 8192 for a local server; for Azure see [above](#azure-ai-foundry)) — set it to match the server. When a lookup finds more rows than fit, the model is given whole rows and told how many it got out of how many matched, and counts come from a separate count that Polaris runs in the database. For an Ollama model, **Test Connection** also checks the context Ollama actually loaded the model with and warns when it is smaller than this field, because Ollama would then silently cut off the assistant's instructions. Polaris sizes each question to fit: the conversation, the lookup results (cut down for a small window) and room for the answer. **Ollama uses 4096 unless `OLLAMA_CONTEXT_LENGTH` raises it**, and the assistant's own instructions take about 2,700 of those, so raise it to 8192 or more on the server and here. Test Connection warns below 6000. Below about 32k the CPU / memory, interface, service, Path Monitor, endpoint and dependency lookups are offered only to the questions that need them, so their definitions do not crowd out the rest. On **Azure AI Foundry** use the deployment's window (`1000000` for Claude 5.5 models); history stays capped by *Messages of history sent* and each lookup at 24,000 characters, so a large window does not mean large requests |
| Response timeout | how long the model may go silent before the answer fails |
| Start a fresh chat after | how long a conversation can sit idle before the chat window saves it, sets it aside and opens fresh (default 30 minutes; 0 = never). `/resume` or History brings it back |
| Extra instructions | added to the assistant's instructions — site naming conventions, who to escalate to |
| Keep conversations for | how long a conversation nobody has touched is kept (default 90 days). One setting for every assistant on the install |

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| No button | no **enabled** AI Assistant integration, or your role has AI Assistant set to None |
| "Connected, but model … is not on the server" | the model was removed from the server — pick another with **Load models**, or set it to Auto |
| Loopback refused | tick **Allow loopback**, or use the host's LAN address |
| It chats but never looks anything up | the model does not support tool calling — the card's **Tool Calling** row says ✗; choose one that does |
| It forgets the task, or reasons for minutes and answers off-topic | the model server's context window is too small and is silently cutting the start of the question — raise `OLLAMA_CONTEXT_LENGTH` (or your server's equivalent) and **Context window** to match |
| "Thinking…" counts up with no reasoning shown | a non-thinking model loading or working on slow hardware; the first answer after the model loads is the slowest |
| Answers arrive all at once instead of streaming | a proxy or load balancer in front of Polaris buffers responses; the answer still arrives |
| "Not permitted" in an answer | your role cannot read that area — the assistant is telling you, not failing |
| An answer appears, vanishes and is rewritten | it gave facts without looking anything up, and Polaris asked it again to run the lookups ([rule 95(m)](Business-Rules#rule-95)) |
| Answers on an Azure **model-router** deployment are vague or wrong | open **Events** and look at the *Assistant answered …* entry: it names the model the router picked for each answer. If the poor answers came from a small model, change the router's mode in Foundry (for example from Cost to Quality), or deploy a single model for the assistant |
| Test Connection says "Ollama loaded … with a 4096-token context" | Ollama is running the model with a smaller window than **Context window** says — set `OLLAMA_CONTEXT_LENGTH` on the Ollama server (then restart it), or lower the field to the number shown |
| "Polaris ran no lookup for this answer" under a reply | asked again, the model still looked nothing up — do not trust its figures; ask again naming the device or list you want |
| "Help is not available on this install" | the help files (`docs/wiki`) were not shipped with this install — reinstall or update from a complete release |
| Azure: "refused the API key (HTTP 401)" | the key is wrong or was regenerated — paste Key 1 or Key 2 again |
| Azure: "Entra ID refused the token request … AADSTS…" | the tenant ID, client ID or secret is wrong, or the secret expired; the AADSTS code says which |
| Azure: "refused the app registration (HTTP 403)" | the app has no data-plane access — grant its service principal **Cognitive Services OpenAI User** on the resource (role assignments can take a few minutes to apply) |
| Azure: "Deployment … was not found (HTTP 404)" | **Deployment name** holds the model name instead of the deployment's name, or the resource does not support the chosen API shape — try **Deployments** |
| Azure: "Unsupported parameter: 'temperature'" | a reasoning model; tick **Omit temperature** |
| Azure Claude: refused or not found right after the deployment was created | check **API shape** is **Claude (Anthropic Messages API)** and Deployment name matches the deployment exactly |
| "This model is not set to read images" when pasting | **Accepts images** is off on the integration. Turn it on only if the model really reads images |
| An error naming images or `image_url` after sending a screenshot | **Accepts images** is on for a model that cannot read them. Turn it off, or switch to a vision model |

Rule: [95](Business-Rules#rule-95).
