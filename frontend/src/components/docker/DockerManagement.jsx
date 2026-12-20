import { useState } from "react";
import { useQuery, useQueryClient, useMutation } from "@tanstack/react-query";
import { ShieldCheck } from "lucide-react";
import api from "../../utils/api";
import { useAuth } from "../../contexts/AuthContext";

export default function DockerManagement() {
	const client = useQueryClient();
	const { canManageSettings } = useAuth();
	const edit = canManageSettings();
	const [search, setSearch] = useState("");
	const [filter, setFilter] = useState("all");
	const [picked, setPicked] = useState([]);
	const [notice, setNotice] = useState("");
	const {
		data: rows = [],
		isLoading,
		isError,
	} = useQuery({
		queryKey: ["docker", "management"],
		queryFn: async () => (await api.get("/fleet/management")).data,
		refetchInterval: 30000,
	});
	const visible = rows.filter(
		(r) =>
			[r.name, r.stack, r.container, r.image, r.locked, r.blocked]
				.join(" ")
				.toLowerCase()
				.includes(search.trim().toLowerCase()) &&
			(filter === "all" ||
				(filter === "standalone" && !r.stack) ||
				(filter === "review" && r.blocked && !r.locked) ||
				(filter === "approved" && !r.blocked) ||
				(filter === "locked" && r.locked)),
	);
	const groups = new Map();
	for (const row of visible) {
		const key = JSON.stringify([row.host, row.stack]);
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(row);
	}
	const selected = visible.filter((r) => !r.locked && picked.includes(r.id));
	const save = useMutation({
		mutationFn: async (body) =>
			(await api.post("/fleet/management", body)).data,
		onSuccess: async ({ changed }) => {
			setNotice(
				`Saved permissions for ${changed} containers. No updates were started.`,
			);
			setPicked([]);
			await client.invalidateQueries({ queryKey: ["docker"] });
		},
		onError: (e) =>
			setNotice(
				e.response?.data?.error ||
					"Could not save permissions. Refresh and retry.",
			),
	});
	function apply(mode) {
		const names = selected.map((r) => r.name + " / " + r.container);
		if (
			window.confirm(
				`${mode === "approve" ? "Allow manual updates for" : "Protect"} ${names.length} containers?\n\n${names.slice(0, 10).join("\n")}${names.length > 10 ? "\n…" : ""}\n\nThis only changes permissions.`,
			)
		)
			save.mutate({ mode, ids: selected.map((r) => r.id) });
	}
	function check(items, label) {
		const ids = items.filter((r) => !r.locked).map((r) => r.id);
		const checked = ids.length > 0 && ids.every((id) => picked.includes(id));
		return (
			<input
				type="checkbox"
				aria-label={label}
				disabled={!edit || !ids.length || save.isPending}
				checked={checked}
				ref={(node) => {
					if (node)
						node.indeterminate =
							!checked && ids.some((id) => picked.includes(id));
				}}
				onChange={() => {
					setNotice("");
					setPicked((old) =>
						checked
							? old.filter((id) => !ids.includes(id))
							: [...new Set([...old, ...ids])],
					);
				}}
			/>
		);
	}
	return (
		<section className="card min-h-0 flex-1 flex flex-col overflow-hidden text-sm">
			<div className="p-4 border-b border-secondary-200 dark:border-secondary-600 space-y-3">
				<h2 className="flex items-center gap-2 font-semibold text-lg">
					<ShieldCheck className="w-5 h-5" />
					Docker Management
				</h2>
				<p>
					Running containers appear here after inventory refreshes. Approval
					lets you request an update from Containers. Protection blocks
					deployment and rollback.
				</p>
				<p className="text-xs text-secondary-500 dark:text-secondary-300">
					{edit
						? "Agents verify local Compose files and supported standalone settings before deployment. Stack selection includes only visible, unlocked services."
						: "You need settings permission to change update access."}
				</p>
				<div className="flex flex-wrap items-center gap-3">
					<input
						type="search"
						className="input flex-1 min-w-44"
						aria-label="Search Docker permissions"
						placeholder="Search host, stack or container"
						value={search}
						onChange={(e) => {
							setSearch(e.target.value);
							setPicked([]);
						}}
					/>
					<select
						className="input w-auto"
						aria-label="Permission filter"
						value={filter}
						onChange={(e) => {
							setFilter(e.target.value);
							setPicked([]);
						}}
					>
						<option value="all">All containers</option>
						<option value="review">Needs review or protected</option>
						<option value="standalone">Standalone</option>
						<option value="approved">Approved</option>
						<option value="locked">Locked</option>
					</select>
					<span>{selected.length} selected</span>
					<button
						type="button"
						className="btn-secondary disabled:opacity-50"
						disabled={!selected.length || save.isPending || isError}
						onClick={() => apply("protect")}
					>
						Protect
					</button>
					<button
						type="button"
						className="btn-primary disabled:opacity-50"
						disabled={!selected.length || save.isPending || isError}
						onClick={() => apply("approve")}
					>
						Allow updates
					</button>
				</div>
				{notice && <p role="status">{notice}</p>}
			</div>
			<div className="overflow-auto min-h-0 p-4 space-y-4">
				{isError ? (
					<p role="alert">Cannot load management inventory.</p>
				) : isLoading ? (
					"Loading inventory…"
				) : !visible.length ? (
					"No running containers match."
				) : (
					Array.from(groups, ([key, items]) => {
						const { stack, name } = items[0];
						return (
							<div
								key={key}
								className="border rounded-lg border-secondary-200 dark:border-secondary-600 overflow-hidden"
							>
								<div className="flex items-center gap-3 p-3 font-semibold bg-secondary-100 dark:bg-secondary-700">
									{check(items, `Select visible services on ${name} ${stack}`)}
									{name} / {stack || "Standalone"} · {items.length}
								</div>
								{items.map((r) => (
									<label
										key={r.id}
										className="flex items-center gap-3 p-3 border-t border-secondary-200 dark:border-secondary-600"
									>
										{check([r], r.container)}
										<span className="flex-1 min-w-0 break-all">
											{r.container}
											<small className="block text-secondary-500 dark:text-secondary-300">
												{r.image}
											</small>
										</span>
										<span
											className={
												r.locked || r.blocked
													? "max-w-[48%] text-secondary-600 dark:text-secondary-300"
													: "text-green-700 dark:text-green-400"
											}
										>
											{r.locked || r.blocked || "Approved"}
										</span>
									</label>
								))}
							</div>
						);
					})
				)}
			</div>
		</section>
	);
}
