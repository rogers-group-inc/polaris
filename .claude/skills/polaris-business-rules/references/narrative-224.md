# Business rule 224 — full narrative

<a id="rule-224"></a>

## Rule 224 — An Arc onboarding run may install the agent, and only on a machine whose script finished with exit 0, over the managed SSH key

**Why (2026-12-17, owner).** The Arc machine picker ran the SSH onboarding script, which authorizes the Polaris deployment key, and stopped there. The operator then had to find each machine on the assets page and press Deploy Agent, which was the obvious next step every time. The owner asked for the install to follow on its own.

**What was built.** `POST /server-settings/agents/script-publish/arc` takes `installAgent`. With it, `arcPublishService.runOnboardingOnMachines` starts an in-process follow-up over the dispatched machines (`followAndInstall`). Every 15 s it reads each machine's run command (`readRunCommandResult`, four at a time). When the script is terminal with `executionState` Succeeded **and** `exitCode` 0, the follow-up resolves the machine to its asset through the `arc` AssetSource (the same lowercased-ARM-id join as the picker's Agent column) and hands it to `agentInstallService.bulkInstallAgents`. There is one call per platform, and each call passes that platform's managed SSH deployment credential (`getOnboardingState().credentialIds`), which is the key the script just authorized. The follow-up never passes a WinRM credential.

**What it inherits from bulk install, unchanged.** The eligibility rules (source-kind compatibility, no hypervisor or container, a reachable address), the failed-row retry, the skip of a row that is in flight or active (so a machine whose agent is already **active** is left alone), and the 5-wide install pool. That pool is one per process (`agentInstallService → withBulkInstallSlot`), so the follow-up's separate calls, one per platform on every pass that finds a finished script, never add up to more than five installs at once. Before 2026-12-17 each `bulkInstallAgents` call started its own pool, and a large run could stack them. Every install it starts writes the ordinary `agent.install_kickoff` / `agent.install_retry` Event and ManagedAgent row, and the asset's Agent card is where the operator follows it.

**Gates.**
- The flag needs `agentDeploy` Read-Write (rule 43a) on top of the dispatch route's chained `serverSettingsSystem:write` + `integrations:fullwrite`. The route checks it before anything runs. The picker offers the box (ticked by default) only to a caller who holds the key.
- `agentInstallPreflight` (TLS cert pin, callback URL, built binaries) runs before dispatch. A server that cannot install says so in the dispatch response (`agentInstall.reason`), and the script still runs. The operator learns it at once, not when the scripts finish.

**Never installs on a failed script.** Failed / TimedOut / Canceled, a Succeeded state with a non-zero exit, or a run-command resource that failed to provision all mark the machine *skipped* with the state and exit code. A script still unfinished after 30 minutes is marked skipped with "deploy the agent from the asset".

**State is in-process and advisory.** The per-machine state (`waiting` / `installing` / `skipped` + why) lives in a map keyed by integration + lowercased ARM id, and `GET …/arc/result` returns it beside the run-command result. The Run results dialog's Agent column reads it, and a row stays polled until the install is decided. A newer dispatch to the same machine takes the entry over, so an older batch never installs off a run command it no longer owns. A restart drops the follow-up. The scripts still ran, and the assets page deploys as before. Finished entries are pruned after two hours. One `arc.onboarding_agent_install` info Event summarizes each follow-up (started / skipped / not attempted).

**Rejected.**
- *Letting the dialog drive the install when a row turns green.* Closing the dialog would cancel the install, and the operator asked for the install to happen, not to be watched.
- *A pg-boss job.* It would be durable across restarts, but it needs a table and a ticking job for a one-shot operator action that the assets page already recovers from.
- *WinRM for Windows.* The onboarding authorized an SSH key and nothing else, and the managed credential is key-only.
