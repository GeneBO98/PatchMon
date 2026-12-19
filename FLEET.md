# Fleet actions

This AGPL-3.0 fork adds host batch requests, manually confirmed Linux restarts, and Docker Compose rollouts. The changes are on the `fleet-actions` branch. Deploy this branch's server and web UI together. Reboots and deployments also need this branch's agent.

## Using the UI

1. In **Hosts**, select rows, then **Request patches**. Choose **Security only**, **Other updates**, or **Both**. Expand each package list before submitting. The selection uses the last APT inventory and PatchMon's security classification. Refresh stale reports first. APT resolves actual versions and dependencies at execution.
2. Choose **Submit for approval**. Each host gets separate pending requests of up to 100 names apiece. Review these in **Patching → Runs & History**. Inspect existing requests before resubmission, particularly after a partial failure. The wizard does not execute patches or schedule reboots.
3. For a restart, select the hosts in **Hosts**, choose **Reboot hosts**, review the names, then check the approval box and confirm. The operator needs host and patch management permissions. Requests are sequential but guests can be offline at the same time. Select only one member of each redundancy pair. A reboot request is not a health check. Confirm new uptime after reconnection.
4. In **Docker → Images → Pull & deploy**, select running containers with an available update or a stale image. Verify the host and image, then approve the service recreation. This view lists fleet-wide candidates independently of the image table filters. Docker management permission is required. Keep the dialog open during the batch.

## Agent opt-in

Both disruptive operations default to disabled. On a disposable Linux guest running the forked agent, create a root-owned /etc/patchmon/fleet.json with mode 0600. The following example permits only one Compose service and keeps restarts disabled.

```json
{
  "reboot": false,
  "compose": [
    {"project":"lab","service":"web","file":"/opt/lab/compose.yaml"}
  ]
}
```

Set `reboot` to true only where operators should be allowed to request immediate systemd reboots. The agent reads this policy per action. Keep hypervisors, management infrastructure and other sensitive hosts disabled. Restrict the operator roles to trusted accounts, including service accounts. The UI confirmation is a single operator approval.

The Compose file and policy must be regular files with absolute paths. They and their parent directories must be root-owned, free of symlinks, and not writable by group or others. Secure all other inputs including env files, included files, mount paths and registry access. Compose applies the entire current service definition. Review configuration drift and back up persistent data before deployment.

The agent requires Docker CLI and a Compose v2 plugin supporting up --wait. It checks project/service membership against the running container ID, requires a single instance and matching image reference, pulls the service, rechecks identity and uses up --no-deps --no-build --pull never --wait. It verifies the resulting image ID. No inferred run flags, stack deletion, tag changes, digest upgrades, swarm deployment, or automated rollback. Standalone containers and Portainer-only stacks without trusted local Compose definitions need their original deployment tool. A failed rollout may leave a changed service. Recover with the original file and previous image digest.

## Build and test

Use an isolated environment with a fresh database. From the repository root, use the upstream build helper with a local tag and the release base you are testing, for example:

```sh
bash docker/build.sh --tag fleet-actions --version 2.1.9
```

Run the resulting patchmon-server:fleet-actions image in a separate test stack. The image embeds the UI. Migration 65 creates fleet_actions for actor, target and status history. Review migration numbering when merging future upstream versions. Keep separate backups and never attach a staging server to the production database. Pin agent and server builds during the pilot because upstream binaries do not implement these actions.

```sh
npm ci --ignore-scripts
npm run build
(cd frontend && npm run test:run -- Hosts Docker FleetActions PatchWizard)
(cd agent-source-code && go test ./cmd/patchmon-agent/commands ./internal/client)
(cd server-source-code && go test ./internal/handler ./internal/migrate ./internal/server)
```

Set FLEET_DISPOSABLE_DB to an empty disposable PostgreSQL URL to run TestFleetRoundTrip. It runs all migrations and leaves test data. It uses a WebSocket peer that never executes a command. The Docker tests use simulated command responses. Test the real reboot and image replacement on a disposable VM before enabling them elsewhere.

An agent must claim a request with its own credentials within 45 seconds. Older agents can time out. If a connection drops during a reboot or deployment, the result can be unknown. Verify the live host before retrying. Avoid overlapping maintenance and these manual actions.

## Fleet operations (migration 67)

Open /fleet as an administrator with host viewing, host management, settings, Docker and patch management. The pilot is separate from production. Saved views stay in the current browser. Select all applies to filtered hosts, including those outside the visible scroll area. The selection bar includes APT requests, manual reboots and Compose deployment scoped to those hosts. Immediate actions require the dialog to stay open. Activity shows recorded work after navigating away.

Approvals lists pending patch requests. Defer changes the due list and reminder for seven days. Reject cancels the pending request. Approve by policy follows PatchMon's effective delay. Approve now overrides it and can run multiple hosts concurrently. Approve rolling persists a job with one pending named-package request per host. Rolling jobs use the requested time, run by ascending wave number and require recent verified backups. Cancellation stops subsequent steps. An interrupted job needs inspection before resubmission. Reboot recovery uses a newer boot timestamp and report. Immediate reboot and manual approvals do not enforce the worker backup guard.

Fleet policies create daily or weekly named APT requests during a UTC hour. Load a rule to copy its values to another selection. Host assignments override group rules. A single group rule is inherited dynamically. Multiple matching group rules suspend scheduling until an operator resolves the conflict. Exclusions affect named package selection, not APT dependency resolution. The cap is 100 packages per host per day. Automatic installs require the policy checkbox, explicit membership in the local nonproduction allowlist, a matching guest ID, active agent, recent inventory, no pending reboot and the latest PBS snapshot verified within the age limits. Auto runs override native policy delay within the selected hour. Keep hypervisors and production out of the allowlist. Never run two schedulers on the same targets.

### Single-server controller

Deploy fleet/worker.py and fleet/collect.py to /usr/local/lib/patchmon-fleet on the management guest. The systemd service and timer in fleet/ run once per minute. Use a root-only /etc/patchmon-fleet/config.json with these keys.

- database, user and db identify the local PostgreSQL Docker container, database role and database. The API port must identify the same deployment on loopback. The controller needs local Docker access.
- port is the numeric HTTP port, public the HTTPS URL, login a root-only path to JSON with username and password for a dedicated authorized account. The local worker state includes a short-lived token. Protect /var/lib/patchmon-fleet and the configuration directory with mode 0700. Disable the timer if you rotate the account or restore a database.
- bindings maps host UUIDs to numeric Proxmox guest IDs. nonproduction is an array of UUIDs and should begin empty. health optionally maps UUIDs to HTTPS probes. discord optionally names a root-only file containing an approved Discord webhook URL. Enabling this sends summaries and error notices.
- inventory points at JSON generated by fleet/discover.py on Proxmox with configured storage PBS. Transfer it atomically to the controller and run worker.py collect. Evidence expires after two hours. Verification is based on the latest snapshot for that type and ID. Unmapped guests require operator review.
- portainer optionally holds objects with name, origin and keyFile for read-only stack inventory. Only HTTPS origins are accepted. Refresh with worker.py collect. Stack changes remain in Portainer.
- reports optionally holds Trivy JSON inputs with file, host UUID, target and boolean os. kev points to a CISA KEV JSON file. Refresh with worker.py collect. fleet/debian.py provides an alternative for Debian hosts with python3-apt. It compares installed source versions against published Debian fixes, excluding unresolved advisories. These are remediation candidates. Validate before approval.

### Image recovery

With rollback set to true in the Linux agent's root-owned fleet.json, future deployments retain a local tag for the previous image keyed by service and replacement image ID. Fleet → Docker → Roll back image requires confirmation. The agent checks for a local checkpoint before recreating the selected service via an image override. A missing checkpoint is a refusal. Running containers are listed regardless of local opt-in. Restoring an image leaves the Compose source, persistent data and database schema unchanged. Review compatibility first. After rollback reconcile the override with the original Compose project before the next deployment. Image pruning can remove checkpoints. Do not rely on them as backups.
