import { useQuery } from "@tanstack/react-query";
import { useState, useRef } from "react";
import { Link, useSearchParams } from "react-router-dom";
import FleetActions from "../components/FleetActions";
import { useAuth } from "../contexts/AuthContext";
import api, { adminHostsAPI } from "../utils/api";
import { patchingAPI } from "../utils/patchingApi";
import "./fleet.css";

const defaults = {
	label: "Review",
	hour: 2,
	day: -1,
	scope: "off",
	auto: false,
	wave: 1,
	exclude: [],
};
const clock = (t) => (t ? new Date(t).toLocaleString() : "—");
export function csvCell(v) {
	let s = String(v ?? "");
	if (/^[\s]*[=+@-]/.test(s)) s = "'" + s;
	return '"' + s.replaceAll('"', '""') + '"';
}
function download(rows, keys) {
	const url = URL.createObjectURL(
		new Blob(
			[
				[keys, ...rows.map((h) => keys.map((k) => h[k]))]
					.map((r) => r.map(csvCell).join(","))
					.join("\r\n"),
			],
			{ type: "text/csv" },
		),
	);
	const a = document.createElement("a");
	a.href = url;
	a.download = "fleet.csv";
	a.click();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function rangePick(list, selected, last, id, shift) {
	const start = list.indexOf(last),
		end = list.indexOf(id);
	const range =
		shift && start >= 0 && end >= 0
			? list.slice(Math.min(start, end), Math.max(start, end) + 1)
			: [id];
	return selected.includes(id)
		? selected.filter((x) => !range.includes(x))
		: [...new Set([...selected, ...range])];
}
const initialColumns = [
	"guest",
	"groups",
	"os",
	"security",
	"regular",
	"docker",
	"reboot",
	"backup",
	"policy",
];
const extras = [
	"ip",
	"status",
	"last_update",
	"agent_version",
	"kernel_version",
	"installed_kernel_version",
	"system_uptime",
	"reboot_reason",
	"boot_time",
	"vlan",
	"wave",
];
const tabs = [
	"Inventory",
	"Approvals",
	"Policies",
	"Reboots",
	"Docker",
	"Risks",
	"Discovery",
	"Activity",
];
const names = {
	security: "Security",
	regular: "Other updates",
	docker: "Docker",
	reboot: "Reboot",
	backup: "Backup",
	guest: "Guest",
	last_update: "Last report",
};
function read(key, fallback) {
	try {
		return JSON.parse(localStorage.getItem(key)) ?? fallback;
	} catch {
		return fallback;
	}
}
function Table({ keys, rows }) {
	return (
		<div className="flow">
			<table>
				<thead>
					<tr>
						{keys.map((k) => (
							<th key={k}>{k.replaceAll("_", " ")}</th>
						))}
					</tr>
				</thead>
				<tbody>
					{rows.map((row, i) => (
						<tr key={row.id || i}>
							{keys.map((k) => (
								<td key={k}>{row[k] ?? "—"}</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
			{!rows.length && <p>No entries to display.</p>}
		</div>
	);
}
export default function Fleet() {
	const [params, setParams] = useSearchParams(),
		tab = params.get("tab") || "Inventory";
	const { canExportData, user } = useAuth();
	const store = "fleet:" + user?.id;
	const [views, setViews] = useState(() => read(store, [])),
		[columns, setColumns] = useState(initialColumns);
	const [search, setSearch] = useState(""),
		[filter, setFilter] = useState("All"),
		[group, setGroup] = useState(""),
		[picked, setPicked] = useState([]),
		[requests, setRequests] = useState([]),
		[due, setDue] = useState(""),
		[rule, setRule] = useState(defaults),
		[message, setMessage] = useState(""),
		[busy, setBusy] = useState(false),
		[sort, setSort] = useState("name"),
		[desc, setDesc] = useState(false);
	const last = useRef(null);
	const q = useQuery({
		queryKey: ["fleet", user?.id],
		queryFn: async () => (await api.get("/fleet/overview")).data,
		refetchInterval: 15000,
		retry: 1,
	});
	if (!q.data)
		return (
			<p>
				{q.isError
					? "Fleet unavailable. Check admin permissions and server connectivity."
					: "Loading fleet…"}
			</p>
		);
	const { hosts, runs, actions, jobs, evidence, groups = [] } = q.data;
	const ev = evidence.inventory?.data || {},
		guests = ev.guests || [],
		findings = evidence.risks?.data || [],
		stacks = evidence.portainer?.data || [];
	const fresh = Date.now() - Date.parse(ev.checked) < 7200000;
	const data = hosts.map((h) => {
		const g = guests.find((x) => x.host === h.id);
		return {
			...h,
			guest: g ? g.type + " " + g.id + " · " + g.node : "Unmapped",
			vlan: g?.vlan,
			groups: [...h.groups, ...(g?.tags || [])].join(", "),
			policy: h.rule.label
				? h.rule.label + (h.overridden ? " · host" : " · group")
				: "Unassigned",
			wave: h.rule.wave || 1,
			backup: !fresh || !g ? "Unknown" : g.verified ? "Verified" : "Review",
			power: g?.power,
			critical: findings.some(
				(f) => f.host === h.id && (f.severity === "CRITICAL" || f.kev),
			),
		};
	});
	const groupInfo = groups.find((g) => g.id === group);
	const members = data.filter((h) => h.memberships?.includes(group));
	const byId = new Map(data.map((h) => [h.id, h])),
		name = (id) => byId.get(id)?.name || id;
	const pending = runs.filter((r) => r.status === "pending_approval"),
		active = runs.filter((r) =>
			["queued", "running", "pending_validation"].includes(r.status),
		);
	const filters = {
		All: () => true,
		Critical: (h) => h.critical,
		Security: (h) => h.security > 0,
		General: (h) => h.regular > 0,
		Docker: (h) => h.docker > 0,
		Reboots: (h) => h.reboot,
		Offline: (h) => h.power !== "stopped" && h.status !== "active",
		Failed: (h) =>
			runs.find((r) => r.host_id === h.id && !r.dry_run)?.status === "failed",
		"Backup review": (h) => h.backup !== "Verified",
	};
	const visible = data
		.filter(
			(h) =>
				(tab !== "Reboots" || h.reboot) &&
				filters[filter](h) &&
				[
					h.name,
					h.hostname,
					h.os,
					h.version,
					h.ip,
					h.groups,
					h.guest,
					h.vlan,
					h.policy,
					h.status,
				]
					.join(" ")
					.toLowerCase()
					.includes(search.toLowerCase()),
		)
		.sort(
			(a, b) =>
				(desc ? -1 : 1) *
				String(a[sort]).localeCompare(String(b[sort]), undefined, {
					numeric: true,
				}),
		);
	const ids = visible.map((h) => h.id),
		chosen = ids.filter((id) => picked.includes(id)),
		selected = pending.filter((r) => requests.includes(r.id));
	const ready = Date.now() - Date.parse(evidence.worker?.at) < 180000;
	function go(t) {
		setParams({ tab: t });
		setPicked([]);
		setRequests([]);
		setFilter("All");
		setSearch("");
		setMessage("");
		last.current = null;
	}
	async function run(fn) {
		if (busy) return;
		setBusy(true);
		setMessage("Working…");
		try {
			const msg = await fn();
			setMessage(msg || "Saved");
			setRequests([]);
		} catch (e) {
			setMessage(
				e.response?.data?.error ||
					e.message ||
					"Check activity before retrying.",
			);
		} finally {
			await q.refetch();
			setBusy(false);
		}
	}
	function change(kind, targets, summary) {
		if (!targets.length || busy) return;
		if (
			!window.confirm(
				summary +
					"\n\n" +
					targets
						.map(
							(id) =>
								groups.find((g) => g.id === id)?.name ||
								name(pending.find((r) => r.id === id)?.host_id || id),
						)
						.join("\n"),
			)
		)
			return;
		run(async () => {
			const { data } = await api.post("/fleet/change", {
				kind,
				ids: targets,
				confirm: kind,
				rule: {
					...rule,
					exclude: rule.exclude.map((s) => s.trim()).filter(Boolean),
				},
				due: due ? new Date(due).toISOString() : new Date().toISOString(),
			});
			return (
				data.changed +
				" of " +
				targets.length +
				" saved. Review Activity for execution."
			);
		});
	}
	const queue = selected.map((r) => r.id);
	const schedule = (
		<label>
			Start locally{" "}
			<input
				type="datetime-local"
				value={due}
				onChange={(e) => setDue(e.target.value)}
			/>{" "}
			{due ? "" : "Next worker cycle"}{" "}
		</label>
	);
	const shown =
		tab === "Reboots"
			? [
					"reboot_reason",
					"kernel_version",
					"installed_kernel_version",
					"boot_time",
					"system_uptime",
					"backup",
				]
			: columns;
	const activity = [
		...runs.map((r) => ({
			id: r.id,
			time: r.updated_at,
			target: name(r.host_id),
			operation: r.patch_type,
			status: r.status,
			detail: r.package_names?.join(", ") || r.package_name,
		})),
		...actions.map((a) => ({
			id: a.id,
			time: a.updated_at,
			target: name(a.host_id),
			operation: a.action,
			status: a.status,
		})),
		...jobs.map((j) => ({
			id: j.id,
			time: j.changed,
			target: j.targets.length + " selected",
			operation: j.kind,
			status: j.state,
			detail: (
				<>
					{clock(j.due)} · {j.progress}{" "}
					{["scheduled", "running"].includes(j.state) && (
						<button
							onClick={() =>
								change(
									"cancel",
									[j.id],
									"Cancel remaining steps? In-flight work will continue.",
								)
							}
						>
							Cancel remaining
						</button>
					)}
				</>
			),
		})),
	].sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
	return (
		<section className="fleet-page">
			<header>
				<div>
					<h1>Fleet</h1>
					<p>
						{data.length} hosts · {active.length} active patches ·{" "}
						{ready ? "Worker online" : "Worker unavailable"} · Updated{" "}
						{clock(q.dataUpdatedAt)}
					</p>
				</div>
				<button onClick={() => q.refetch()}>Refresh</button>
			</header>
			<nav>
				{tabs.map((t) => (
					<button key={t} aria-pressed={tab === t} onClick={() => go(t)}>
						{t}
						{t === "Approvals" ? " (" + pending.length + ")" : ""}
					</button>
				))}
			</nav>
			{(q.isError || message) && (
				<p role="status">
					{q.isError ? "Refresh failed. Inventory may be stale." : message}
				</p>
			)}
			{["Inventory", "Policies", "Reboots"].includes(tab) && (
				<>
					{tab === "Inventory" && (
						<div className="counts">
							{Object.entries(filters).map(([k, test]) => (
								<button
									key={k}
									aria-pressed={filter === k}
									onClick={() => {
										setFilter(k);
										setPicked([]);
									}}
								>
									<strong>{data.filter(test).length}</strong>
									{k}
								</button>
							))}
						</div>
					)}
					{tab === "Policies" && (
						<article>
							<h2>Scheduled APT requests</h2>
							<p>
								Select hosts below. Assignments replace their fleet rules. Host
								assignments override group rules. Multiple group rules block
								scheduling. Automatic execution requires an operator allowlist,
								verified backup and fresh report. Reboots and Docker always
								require approval.
							</p>
							<div className="tools">
								<label>
									Policy{" "}
									<input
										value={rule.label}
										onChange={(e) =>
											setRule({ ...rule, label: e.target.value })
										}
									/>
								</label>
								<select
									aria-label="Scope"
									value={rule.scope}
									onChange={(e) =>
										setRule({ ...rule, scope: e.target.value, auto: false })
									}
								>
									{["off", "security", "regular", "both"].map((s) => (
										<option key={s}>{s}</option>
									))}
								</select>
								<select
									aria-label="Day"
									value={rule.day}
									onChange={(e) =>
										setRule({ ...rule, day: Number(e.target.value) })
									}
								>
									{[
										"Daily",
										"Sun",
										"Mon",
										"Tue",
										"Wed",
										"Thu",
										"Fri",
										"Sat",
									].map((d, i) => (
										<option key={d} value={i - 1}>
											{d}
										</option>
									))}
								</select>
								<label>
									Hour UTC{" "}
									<input
										type="number"
										min="0"
										max="23"
										value={rule.hour}
										onChange={(e) =>
											setRule({ ...rule, hour: Number(e.target.value) })
										}
									/>
								</label>
								<label>
									Wave{" "}
									<input
										type="number"
										min="1"
										max="100"
										value={rule.wave}
										onChange={(e) =>
											setRule({ ...rule, wave: Number(e.target.value) })
										}
									/>
								</label>
								<label>
									Exclude packages{" "}
									<input
										placeholder="Comma-separated names"
										value={rule.exclude.join(",")}
										onChange={(e) =>
											setRule({ ...rule, exclude: e.target.value.split(",") })
										}
									/>
								</label>
								<label>
									<input
										type="checkbox"
										disabled={rule.scope === "off"}
										checked={rule.auto}
										onChange={(e) =>
											setRule({ ...rule, auto: e.target.checked })
										}
									/>{" "}
									Allow automatic installs
								</label>
								<button
									disabled={!chosen.length || busy}
									onClick={() =>
										change(
											"policy",
											chosen,
											"Apply " +
												rule.label +
												" · " +
												rule.scope +
												" · " +
												(rule.auto
													? "automatic when eligible"
													: "approval required") +
												"?",
										)
									}
								>
									Assign to {chosen.length}
								</button>
								<button
									disabled={!chosen.length || busy}
									onClick={() =>
										change(
											"inherit",
											chosen,
											"Remove host overrides and use the matching group rules?",
										)
									}
								>
									Use group rules
								</button>
								<Link to="/patching?tab=policies">
									PatchMon maintenance policies
								</Link>
							</div>
							<div className="tools">
								<label>
									Group{" "}
									<select
										value={group}
										onChange={(e) => setGroup(e.target.value)}
									>
										<option value="">Choose group</option>
										{groups.map((g) => (
											<option key={g.id} value={g.id}>
												{g.name}
											</option>
										))}
									</select>
								</label>
								{groupInfo && (
									<>
										<button
											disabled={!groupInfo.rule}
											onClick={() =>
												setRule({ ...defaults, ...groupInfo.rule })
											}
										>
											Load group rule
										</button>
										<button
											disabled={busy}
											onClick={() =>
												change(
													"group",
													[group],
													"Apply " +
														rule.label +
														" · " +
														rule.scope +
														" · " +
														(rule.auto
															? "automatic when eligible"
															: "manual approval") +
														" to current and future members of " +
														groupInfo.name +
														"? " +
														members
															.map(
																(h) =>
																	h.name + (h.overridden ? " (override)" : ""),
															)
															.join(", "),
												)
											}
										>
											Assign group rule
										</button>
										<button
											disabled={busy || !groupInfo.rule}
											onClick={() =>
												change(
													"clearGroup",
													[group],
													"Remove rule from " +
														groupInfo.name +
														"? Other group rules may take effect.",
												)
											}
										>
											Remove rule
										</button>
										<button
											disabled={busy || !chosen.length}
											onClick={() => {
												if (
													window.confirm(
														"Add to " +
															groupInfo.name +
															" and inherit any applicable policies? " +
															chosen.map(name).join(", "),
													)
												)
													run(async () => {
														let n = 0;
														for (const id of chosen) {
															const current = byId.get(id).memberships;
															if (!current.includes(group)) {
																await adminHostsAPI.updateGroups(id, [
																	...current,
																	group,
																]);
																n++;
															}
														}
														return n + " memberships added";
													});
											}}
										>
											Add selected to group
										</button>
									</>
								)}
								<Link to="/hosts">Manage groups</Link>
							</div>
							<p>
								{members
									.map((h) => h.name + (h.overridden ? " (override)" : ""))
									.join(" · ")}
							</p>
						</article>
					)}
					<div className="tools">
						<input
							type="search"
							placeholder="Host, IP, OS, group, VLAN…"
							value={search}
							onChange={(e) => {
								setSearch(e.target.value);
								setPicked([]);
							}}
						/>
						<span>{visible.length} matches</span>
						{tab === "Inventory" && (
							<>
								<select
									aria-label="Saved views"
									value=""
									onChange={(e) => {
										const v = views[Number(e.target.value)];
										setSearch(v.search);
										setFilter(v.filter);
										setColumns(v.columns);
										setPicked([]);
									}}
								>
									<option value="" disabled>
										Saved views
									</option>
									{views.map((v, i) => (
										<option key={v.name} value={i}>
											{v.name}
										</option>
									))}
								</select>
								<button
									onClick={() => {
										const n = window.prompt("View name")?.trim();
										if (n) {
											const next = [
												...views.filter((v) => v.name !== n),
												{ name: n, filter, search, columns },
											];
											setViews(next);
											localStorage.setItem(store, JSON.stringify(next));
										}
									}}
								>
									Save view
								</button>
								<details>
									<summary>Columns</summary>
									{[...initialColumns, ...extras].map((k) => (
										<label key={k}>
											<input
												type="checkbox"
												checked={columns.includes(k)}
												onChange={() =>
													setColumns(
														columns.includes(k)
															? columns.filter((c) => c !== k)
															: [...columns, k],
													)
												}
											/>{" "}
											{names[k] || k}{" "}
										</label>
									))}
								</details>
							</>
						)}
						{canExportData() && (
							<button
								onClick={() =>
									download(
										chosen.length
											? visible.filter((h) => chosen.includes(h.id))
											: visible,
										["name", ...shown],
									)
								}
							>
								Export CSV
							</button>
						)}
					</div>
					{chosen.length > 0 && (
						<div className="tools selected">
							<strong>{chosen.length} selected</strong>
							<button onClick={() => setPicked([])}>Clear</button>
							{tab !== "Policies" && (
								<>
									<FleetActions ids={chosen} withDocker />
									<button
										disabled={busy}
										onClick={() =>
											run(async () => {
												await adminHostsAPI.fetchReportBulk(chosen);
												return "Reports requested";
											})
										}
									>
										Fetch reports
									</button>
								</>
							)}
							{tab === "Reboots" && (
								<>
									{schedule}
									<button
										disabled={!ready || busy}
										onClick={() =>
											change(
												"restart",
												chosen,
												"Approve rolling reboots at " +
													(due || "next cycle") +
													"?",
											)
										}
									>
										Schedule rolling reboot
									</button>
								</>
							)}
						</div>
					)}
					<div className="flow">
						<table>
							<thead>
								<tr>
									<th>
										<input
											type="checkbox"
											aria-label="Select all matches"
											checked={!!ids.length && chosen.length === ids.length}
											onChange={() =>
												setPicked(chosen.length === ids.length ? [] : ids)
											}
										/>
									</th>
									{["name", ...shown].map((k) => (
										<th key={k}>
											<button
												onClick={() => {
													setDesc(sort === k && !desc);
													setSort(k);
												}}
											>
												{names[k] || k.replaceAll("_", " ")}
												{sort === k ? (desc ? " ↓" : " ↑") : ""}
											</button>
										</th>
									))}
								</tr>
							</thead>
							<tbody>
								{visible.map((h) => (
									<tr key={h.id} aria-selected={chosen.includes(h.id)}>
										<td>
											<input
												aria-label={"Select " + h.name}
												type="checkbox"
												checked={chosen.includes(h.id)}
												onChange={(e) => {
													setPicked(
														rangePick(
															ids,
															chosen,
															last.current,
															h.id,
															e.nativeEvent.shiftKey,
														),
													);
													last.current = h.id;
												}}
											/>
										</td>
										<td>
											<Link to={"/hosts/" + h.id}>{h.name}</Link>
											<small>
												{h.power === "stopped" ? "Stopped" : h.status} · {h.ip}
											</small>
											{tab === "Policies" && (
												<button
													onClick={() => setRule({ ...defaults, ...h.rule })}
												>
													Load rule
												</button>
											)}
										</td>
										{shown.map((k) => (
											<td key={k}>
												{k === "reboot"
													? h.reboot
														? "Required"
														: "—"
													: k === "os"
														? h.os + " " + h.version
														: k === "boot_time" || k === "last_update"
															? clock(h[k])
															: h[k] || (h[k] === 0 ? "0" : "—")}
											</td>
										))}
									</tr>
								))}
							</tbody>
						</table>
						{!visible.length && <p>No matching hosts.</p>}
					</div>
				</>
			)}
			{tab === "Approvals" && (
				<>
					<p>
						Review package names before approval. APT resolves dependencies at
						installation. Deferred requests remain pending. Rolling jobs stop on
						the first failed health check.
					</p>
					<div className="tools selected">
						<strong>{selected.length} selected</strong>
						<button
							onClick={() =>
								setRequests(
									pending
										.filter((r) => !(Date.parse(r.until_at) > Date.now()))
										.map((r) => r.id),
								)
							}
						>
							Select due
						</button>
						<button onClick={() => setRequests([])}>Clear</button>
						<button
							disabled={!queue.length || busy}
							onClick={() => change("defer", queue, "Defer review seven days?")}
						>
							Defer 7 days
						</button>
						<button
							disabled={!queue.length || busy}
							onClick={() =>
								change("reject", queue, "Reject these patch requests?")
							}
						>
							Reject
						</button>
						{["policy", "immediate"].map((mode) => (
							<button
								key={mode}
								disabled={busy || !queue.length}
								onClick={() => {
									if (
										!window.confirm(
											"Approve " +
												(mode === "policy"
													? "under current maintenance policies"
													: "immediately, bypassing policy delays") +
												"? Hosts may run concurrently.\n" +
												selected
													.map(
														(r) =>
															name(r.host_id) +
															" · " +
															(r.package_names?.join(", ") ||
																r.package_name ||
																r.patch_type),
													)
													.join("\n"),
										)
									)
										return;
									run(async () => {
										let n = 0;
										for (const id of queue) {
											try {
												await patchingAPI.approveRun(id, {
													schedule_override:
														mode === "immediate" ? mode : undefined,
												});
												n++;
											} catch {
												return (
													n +
													" approved. Stopped at first error. Check Runs before retrying."
												);
											}
										}
										return n + " approved";
									});
								}}
							>
								{mode === "policy" ? "Approve by policy" : "Approve now"}
							</button>
						))}
						{schedule}
						<button
							disabled={busy || !queue.length || !ready}
							onClick={() =>
								change(
									"roll",
									queue,
									"Approve sequential package installation at " +
										(due || "next cycle") +
										"? This replaces policy delays.",
								)
							}
						>
							Approve rolling
						</button>
					</div>
					<Table
						keys={[
							"select",
							"host",
							"packages",
							"requested",
							"backup",
							"deferred_until",
						]}
						rows={pending.map((r) => ({
							id: r.id,
							select: (
								<input
									aria-label={"Review " + name(r.host_id)}
									type="checkbox"
									checked={queue.includes(r.id)}
									onChange={() =>
										setRequests(
											queue.includes(r.id)
												? queue.filter((i) => i !== r.id)
												: [...queue, r.id],
										)
									}
								/>
							),
							host: name(r.host_id),
							packages:
								r.package_names?.join(", ") || r.package_name || r.patch_type,
							requested: clock(r.created_at),
							backup: byId.get(r.host_id)?.backup,
							deferred_until: clock(r.until_at),
						}))}
					/>
					<Link to="/patching?tab=runs">Open full run history</Link>
				</>
			)}
			{tab === "Activity" && (
				<>
					<p>
						Patch history for 30 days and the latest 500 service actions and
						schedules. Refreshes every 15 seconds.
					</p>
					<Table
						keys={["time", "target", "operation", "status", "detail"]}
						rows={activity.map((a) => ({ ...a, time: clock(a.time) }))}
					/>
					<Link to="/patching?tab=runs">Inspect run output</Link>
				</>
			)}
			{tab === "Discovery" && (
				<>
					<p>
						Proxmox and PBS · {clock(ev.checked)} ·{" "}
						{fresh ? "Recent" : "Missing or expired evidence"}
					</p>
					<Table
						keys={[
							"id",
							"name",
							"type",
							"node",
							"power",
							"vlan",
							"agent",
							"backup",
							"verification",
							"tags",
						]}
						rows={guests.map((g) => ({
							...g,
							agent: byId.get(g.host)?.name || g.match || "Unmapped",
							tags: g.tags.join(", "),
							backup: clock(g.backup),
						}))}
					/>
				</>
			)}
			{tab === "Docker" && (
				<>
					<div className="tools">
						<FleetActions />
						<FleetActions rollback />
						<Link to="/docker?tab=containers">Manage containers</Link>
						<Link to="/docker?tab=images">Check registries</Link>
					</div>
					<h2>Portainer stacks</h2>
					<p>
						{clock(evidence.portainer?.at)} · Review stack configuration and
						data backups before recreation.
					</p>
					<Table
						keys={["instance", "stack", "endpoint", "manage"]}
						rows={stacks.map((s) => ({
							...s,
							manage: s.url?.startsWith("https://") ? (
								<a href={s.url}>Open Portainer</a>
							) : null,
						}))}
					/>
				</>
			)}
			{tab === "Risks" && (
				<>
					<p>
						Scanner evidence · {clock(evidence.risks?.at)} · Missing reports do
						not establish a clean scan.
					</p>
					<Table
						keys={[
							"host",
							"cve",
							"severity",
							"exploited",
							"package",
							"installed",
							"fixed",
							"target",
							"request",
						]}
						rows={findings.map((f) => ({
							...f,
							host: name(f.host),
							cve: (
								<a
									href={
										"https://nvd.nist.gov/vuln/detail/" +
										encodeURIComponent(f.cve)
									}
								>
									{f.cve}
								</a>
							),
							exploited: f.kev ? "Known" : "—",
							request:
								f.fixed &&
								f.os &&
								byId.get(f.host)?.package_manager === "apt" ? (
									<button
										disabled={busy}
										onClick={() =>
											run(async () => {
												const { data: v } = await api.get(
													"/fleet/packages/" + f.host,
												);
												if (![...v.security, ...v.regular].includes(f.package))
													return "No matching APT update";
												if (
													!window.confirm(
														"Request " +
															f.package +
															" for " +
															name(f.host) +
															"? Verify the fixed version before approval.",
													)
												)
													return "Cancelled";
												await patchingAPI.trigger(
													f.host,
													"patch_package",
													null,
													[f.package],
													{ pending_approval: true },
												);
												return "Requested";
											})
										}
									>
										Request patch
									</button>
								) : null,
						}))}
					/>
				</>
			)}
		</section>
	);
}
