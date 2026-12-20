import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { it, expect, vi } from "vitest";
import DockerManagement from "./DockerManagement";
import api from "../../utils/api";
vi.mock("../../contexts/AuthContext", () => ({
	useAuth: () => ({ canManageSettings: () => true }),
}));
vi.mock("../../utils/api", () => ({
	default: { get: vi.fn(), post: vi.fn() },
}));
it("approves only visible unlocked stack members and never dispatches an update", async () => {
	const row = {
		host: "host",
		stack: "app",
		name: "box",
		image: "app:latest",
		blocked: "Review",
		locked: "",
	};
	api.get.mockResolvedValue({
		data: [
			{ ...row, id: "1", container: "web" },
			{ ...row, id: "2", container: "db", locked: "Infrastructure" },
			{ ...row, id: "3", container: "worker" },
		],
	});
	api.post.mockResolvedValue({ data: { changed: 2 } });
	const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
	render(
		<QueryClientProvider client={new QueryClient()}>
			<DockerManagement />
		</QueryClientProvider>,
	);
	fireEvent.click(
		await screen.findByLabelText("Select visible services on box app"),
	);
	expect(screen.getByLabelText("db").disabled).toBe(true);
	fireEvent.click(screen.getByText("Allow updates"));
	await waitFor(() =>
		expect(api.post).toHaveBeenCalledWith("/fleet/management", {
			mode: "approve",
			ids: ["1", "3"],
		}),
	);
	expect(api.post).toHaveBeenCalledTimes(1);
	confirm.mockRestore();
});
