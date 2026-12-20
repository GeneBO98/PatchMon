import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import Docker from "../../pages/Docker";
import api from "../../utils/api";
vi.mock("../../contexts/AuthContext", () => ({
	useAuth: () => ({ canManageDocker: () => true }),
}));
vi.mock("../../contexts/ToastContext", () => ({ useToast: () => ({}) }));
vi.mock("../../hooks/usePageRefresh", () => ({ usePageRefresh: () => ({}) }));
vi.mock("../../utils/api", () => ({
	default: { get: vi.fn(), post: vi.fn() },
	dockerAPI: {},
	formatRelativeTime: () => "now",
	formatError: () => "",
}));
afterEach(cleanup);
it("selects matching outdated containers across hosts and resets selection on search", async () => {
	HTMLDialogElement.prototype.showModal = function () {
		this.open = true;
	};
	HTMLDialogElement.prototype.close = function () {
		this.open = false;
	};
	const rows = ["web", "worker", "blocked", "current"].map((id) => ({
		id,
		name: id,
		host_id: id,
		status: "running",
		image_name: id,
		image_tag: "stable",
	}));
	api.get.mockImplementation(async (path) => ({
		data: path.startsWith("/docker/containers")
			? { containers: rows }
			: path === "/fleet/images"
				? rows.slice(0, 3).map((r) => ({
						...r,
						host: r.id,
						blocked: r.id === "blocked" ? "Not authorized" : "",
						container: r.name,
						image: r.name + ":latest",
					}))
				: {},
	}));
	render(
		<MemoryRouter initialEntries={["/docker?tab=containers"]}>
			<QueryClientProvider client={new QueryClient()}>
				<Docker />
			</QueryClientProvider>
		</MemoryRouter>,
	);
	await screen.findByText(/Select all matching updates \(2\)/);
	const [mobile, desktop] = screen.getAllByLabelText("Select web on web");
	expect(
		screen.getAllByLabelText("Select blocked on blocked")[0].disabled,
	).toBe(true);
	fireEvent.click(mobile);
	expect(desktop.checked).toBe(true);
	expect(
		screen.getAllByLabelText("Select current on current")[0].disabled,
	).toBe(true);
	fireEvent.click(screen.getByLabelText("Select all matching updates"));
	fireEvent.click(screen.getByText("Update selected (2)"));
	await screen.findByText("worker:latest");
	expect(screen.getByText("web:latest")).toBeTruthy();
	fireEvent.click(screen.getByText("Cancel"));
	fireEvent.change(screen.getByPlaceholderText("Search containers..."), {
		target: { value: "web" },
	});
	expect(screen.queryByText(/Update selected/)).toBeNull();
	fireEvent.click(screen.getByLabelText("Select all matching updates"));
	expect(screen.getByText("Update selected (1)")).toBeTruthy();
	expect(api.post).not.toHaveBeenCalled();
});
