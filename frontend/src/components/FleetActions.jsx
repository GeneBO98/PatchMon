import { Container, RotateCw, ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useAuth } from "../contexts/AuthContext";
import api from "../utils/api";
import { patchingAPI } from "../utils/patchingApi";
import ModalPortal from "./ui/ModalPortal";

const titles = {
	patch: "Request patches",
	reboot: "Reboot hosts",
	deploy: "Pull & deploy",
	rollback: "Roll back image",
};
const scopes = {
	security: "Security only",
	regular: "Other updates",
	both: "Both",
};
export function batches(row, scope) {
	const names = [
		...new Set(
			scope === "both" ? [...row.security, ...row.regular] : row[scope],
		),
	];
	const pages = [];
	for (let i = 0; i < names.length; i += 100)
		pages.push(names.slice(i, i + 100));
	return pages;
}
async function targets(kind, ids) {
	if (kind === "deploy" || kind === "rollback")
		return (
			await api.get(kind === "rollback" ? "/fleet/rollback" : "/fleet/images")
		).data.filter((row) => !ids.length || ids.includes(row.host));
	const rows = [];
	for (const id of ids) {
		try {
			const path = kind === "patch" ? "/fleet/packages/" : "/fleet/reboot/";
			const { data } = await api.get(path + encodeURIComponent(id));
			rows.push({
				id,
				host: id,
				name: data.friendly_name || data.name,
				blocked: data.blocked,
				security: data.security,
				regular: data.regular,
			});
		} catch (e) {
			rows.push({
				id,
				name: id,
				error: e.response?.data?.error || "Unable to load host",
			});
		}
	}
	return rows;
}
async function action(kind, row, scope, progress) {
	if (kind === "patch") {
		const parts = batches(row, scope);
		let done = 0;
		for (const names of parts) {
			try {
				const result = await patchingAPI.trigger(
					row.id,
					"patch_package",
					null,
					names,
					{ pending_approval: true },
				);
				if (!result.pending_approval) throw Error();
				done++;
				progress(`${done}/${parts.length} submitted`);
			} catch {
				return `${done}/${parts.length} confirmed. Check Runs & History before retrying.`;
			}
		}
		return "Awaiting approval";
	}
	const { data } = await api.post(`/fleet/${kind}`, {
		host: row.host,
		target: kind === "deploy" || kind === "rollback" ? row.id : "",
		confirm: kind,
		...(kind === "reboot" ? { manual: true } : {}),
	});
	for (let i = 0; i < 245; i++) {
		await new Promise((resolve) => setTimeout(resolve, 3000));
		const { data: result } = await api.get(`/fleet/${data.id}/status`);
		if (result.status === "sent" || result.status === "running") {
			progress(result.status);
			continue;
		}
		if (kind === "reboot") {
			if (result.status === "disabled")
				return "Reboot blocked by the local agent policy";
			if (result.status === "reboot-requested")
				return "Restart requested. Reconnection has not been verified.";
			if (result.status === "unknown")
				return "No confirmation received. Check uptime before retrying.";
		}
		return result.status;
	}
	return "unknown";
}

function Review({ kind, ids, containerIds, close }) {
	const dialog = useRef(null);
	const [items, setItems] = useState(null),
		[scope, setScope] = useState("security"),
		[chosen, setChosen] = useState(containerIds || []),
		[confirm, setConfirm] = useState(false),
		[phase, setPhase] = useState("review"),
		[status, setStatus] = useState({}),
		[error, setError] = useState("");
	const patch = kind === "patch",
		deploy = kind === "deploy" || kind === "rollback",
		busy = phase === "working",
		locked = phase !== "review";
	useEffect(() => {
		const element = dialog.current;
		element.showModal();
		let ignore = false;
		targets(kind, ids)
			.then((rows) => {
				if (!ignore)
					setItems(
						containerIds
							? rows.filter((row) => containerIds.includes(row.id))
							: rows,
					);
			})
			.catch(() => {
				if (!ignore)
					setError(
						"Could not load inventory. Check permissions and connectivity.",
					);
			});
		return () => {
			ignore = true;
			element.close();
		};
	}, [kind, ids, containerIds]);
	const selected = (items || []).filter(
		(r) =>
			!r.error &&
			!r.blocked &&
			(deploy ? chosen.includes(r.id) : !patch || batches(r, scope).length),
	);
	async function submit() {
		if (locked || !selected.length || (!patch && !confirm)) return;
		setPhase("working");
		for (const row of selected) {
			const update = (value) =>
				setStatus((prev) => ({ ...prev, [row.id]: value }));
			update("Sending…");
			try {
				update(await action(kind, row, scope, update));
			} catch (e) {
				update(
					e.response?.data?.error || "Unknown result. Verify before retrying.",
				);
			}
		}
		setPhase("done");
	}
	return (
		<ModalPortal>
			<dialog
				aria-label={titles[kind]}
				ref={dialog}
				onCancel={(e) => {
					e.preventDefault();
					if (!busy) close();
				}}
				className="m-auto w-[min(92vw,42rem)] rounded-xl p-0 bg-white text-secondary-900 shadow-xl backdrop:bg-black/60 dark:bg-secondary-800 dark:text-white"
			>
				<div className="flex max-h-[85vh] flex-col">
					<header className="border-b border-secondary-300 p-5 dark:border-secondary-600">
						<h2 className="text-xl font-semibold">{titles[kind]}</h2>
						<p className="my-2 text-sm">
							{patch
								? "Review APT packages below. Each request needs approval in Patching. Lists over 100 are split into multiple requests."
								: kind === "rollback"
									? "Only opted-in services with a matching local checkpoint can roll back. This recreates the service and does not reverse migrations or restore data. Verify compatibility and backups first."
									: deploy
										? "Keep this window open until the batch finishes. Services run one at a time. Deployment can cause downtime. Verify application health afterward."
										: "Each eligible Linux agent will request an immediate restart. Requests are sent in sequence without waiting for hosts to return."}
						</p>
						{patch && (
							<div className="flex flex-wrap gap-2">
								{Object.entries(scopes).map(([key, label]) => (
									<button
										key={key}
										type="button"
										disabled={locked}
										aria-pressed={scope === key}
										className={scope === key ? "btn-primary" : "btn-outline"}
										onClick={() => setScope(key)}
									>
										{label}
									</button>
								))}
							</div>
						)}
					</header>
					<div
						className="overflow-y-auto px-5 py-2 divide-y divide-secondary-200 dark:divide-secondary-600"
						aria-live="polite"
					>
						{error ||
							(!items
								? "Loading inventory…"
								: !items.length
									? kind === "rollback"
										? "No running containers."
										: "No running containers with pending updates."
									: null)}
						{deploy &&
							items &&
							containerIds &&
							items.length !== containerIds.length && (
								<p role="status">
									Some selected containers are no longer eligible. Review the
									remaining list.
								</p>
							)}
						{deploy && items && items.length > 0 && (
							<div className="py-2 flex gap-3 items-center">
								<strong>
									{selected.length} selected ·{" "}
									{items.filter((r) => r.blocked).length} blocked
								</strong>
								<button
									type="button"
									disabled={locked}
									onClick={() => {
										setConfirm(false);
										setChosen(items.filter((r) => !r.blocked).map((r) => r.id));
									}}
								>
									Select all available
								</button>
								<button
									type="button"
									disabled={locked}
									onClick={() => {
										setConfirm(false);
										setChosen([]);
									}}
								>
									Clear
								</button>
							</div>
						)}
						{items?.map((r) => (
							<div key={r.id} className="py-3 text-sm break-words">
								{deploy ? (
									<label className="flex gap-3 items-center">
										<input
											type="checkbox"
											disabled={locked || !!r.blocked}
											checked={!r.blocked && chosen.includes(r.id)}
											onChange={(e) => {
												setConfirm(false);
												setChosen(
													e.target.checked
														? [...chosen, r.id]
														: chosen.filter((id) => id !== r.id),
												);
											}}
										/>
										<span>
											<strong>
												{r.name} · {r.container}
											</strong>
											<br />
											{r.image}
											{r.blocked && (
												<span className="block text-amber-700 dark:text-amber-300">
													{r.blocked}
												</span>
											)}
										</span>
									</label>
								) : (
									<>
										<strong>{r.name}</strong>
										{kind === "reboot" && !r.error && !status[r.id] && (
											<p>
												{r.blocked ||
													(busy
														? "Waiting to send"
														: "Eligible for manual restart")}
											</p>
										)}
									</>
								)}
								{r.error ||
									(patch && (
										<details>
											<summary className="cursor-pointer">
												{batches(r, scope).flat().length} packages
											</summary>
											{batches(r, scope).flat().join(", ")}
										</details>
									))}
								{status[r.id] && (
									<p className="mt-1 font-medium">{status[r.id]}</p>
								)}
							</div>
						))}
					</div>
					<footer className="p-5 border-t border-secondary-300 dark:border-secondary-600 space-y-3">
						{!patch && !locked && (
							<label className="flex gap-2 text-sm">
								<input
									type="checkbox"
									checked={confirm}
									onChange={(e) => setConfirm(e.target.checked)}
								/>
								I approve{" "}
								{deploy
									? "recreating the selected services"
									: "restarting the eligible hosts"}{" "}
								now.
							</label>
						)}
						<div className="flex flex-wrap justify-end gap-2">
							{patch && phase === "done" && (
								<a href="/patching?tab=runs" className="btn-primary">
									Runs &amp; History
								</a>
							)}
							<button
								type="button"
								disabled={busy}
								onClick={close}
								className="btn-outline"
							>
								{phase === "done" ? "Close" : "Cancel"}
							</button>
							{phase !== "done" && (
								<button
									type="button"
									className={patch ? "btn-primary" : "btn-danger"}
									disabled={busy || !selected.length || (!patch && !confirm)}
									onClick={submit}
								>
									{busy
										? "Working…"
										: (patch ? "Submit for approval" : titles[kind]) +
											" (" +
											selected.length +
											")"}
								</button>
							)}
						</div>
					</footer>
				</div>
			</dialog>
		</ModalPortal>
	);
}
export default function FleetActions({
	ids,
	containerId,
	containerIds,
	withDocker = false,
	rollback = false,
}) {
	const { canManagePatching, canManageHosts, canManageDocker } = useAuth();
	const [review, setReview] = useState(null);
	function button(kind, Icon) {
		return (
			<button
				type="button"
				className="btn-outline inline-flex items-center gap-2"
				onClick={() =>
					setReview({
						kind,
						containerIds: containerId
							? [containerId]
							: containerIds
								? [...containerIds]
								: undefined,
						ids: ids ? [...new Set(ids)] : [],
					})
				}
			>
				<Icon size={16} />
				{containerId
					? "Update"
					: containerIds
						? "Update selected (" + containerIds.length + ")"
						: titles[kind]}
			</button>
		);
	}
	return (
		<>
			{ids && canManagePatching() && button("patch", ShieldCheck)}
			{ids &&
				canManagePatching() &&
				canManageHosts() &&
				button("reboot", RotateCw)}
			{(!ids || withDocker) &&
				canManageDocker() &&
				button(
					rollback ? "rollback" : "deploy",
					rollback ? RotateCw : Container,
				)}
			{review && <Review {...review} close={() => setReview(null)} />}
		</>
	);
}
