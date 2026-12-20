import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import FleetActions, { batches } from "../../components/FleetActions";
import api from "../../utils/api";
import { patchingAPI } from "../../utils/patchingApi";

vi.mock("../../contexts/AuthContext", () => ({
	useAuth: () => ({
		canManagePatching: () => true,
		canManageHosts: () => true,
		canManageDocker: () => true,
	}),
}));
vi.mock("../../utils/api", () => ({
	default: { get: vi.fn(), post: vi.fn() },
}));
vi.mock("../../utils/patchingApi", () => ({
	patchingAPI: { trigger: vi.fn() },
}));
beforeEach(() => {
	HTMLDialogElement.prototype.showModal = function () {
		this.open = true;
	};
	HTMLDialogElement.prototype.close = function () {
		this.open = false;
	};
});
afterEach(() => {
	cleanup();
	vi.resetAllMocks();
});
it("splits names once at the API limit", () => {
	const security = Array.from({ length: 100 }, (_, i) => String(i));
	expect(batches({ security, regular: ["0", "abc"] }, "both")).toEqual([
		security,
		["abc"],
	]);
});
it.each([
	["Security only", ["openssl"]],
	["Other updates", ["nano"]],
	["Both", ["openssl", "nano"]],
])("requests %s separately per host", async (label, names) => {
	api.get.mockImplementation(async (url) => ({
		data: {
			name: url.split("/").pop(),
			security: ["openssl"],
			regular: ["nano"],
		},
	}));
	patchingAPI.trigger.mockResolvedValue({ pending_approval: true });
	render(<FleetActions ids={["first", "second"]} />);
	fireEvent.click(screen.getByText("Request patches"));
	await screen.findByText("second");
	fireEvent.click(screen.getByText(label));
	fireEvent.click(screen.getByText("Submit for approval (2)"));
	await waitFor(() => expect(patchingAPI.trigger).toHaveBeenCalledTimes(2));
	for (const id of ["first", "second"])
		expect(patchingAPI.trigger).toHaveBeenCalledWith(
			id,
			"patch_package",
			null,
			names,
			{ pending_approval: true },
		);
});
it("requires approval for every reboot batch", async () => {
	api.get.mockResolvedValue({ data: { friendly_name: "test-host" } });
	api.post.mockRejectedValue(new Error("test offline"));
	render(<FleetActions ids={["abc"]} />);
	fireEvent.click(screen.getByText("Reboot hosts"));
	await screen.findByText("test-host");
	const button = screen.getByText("Reboot hosts (1)");
	expect(button.disabled).toBe(true);
	fireEvent.click(screen.getByRole("checkbox"));
	fireEvent.click(button);
	expect(api.post).toHaveBeenCalledWith("/fleet/reboot", {
		host: "abc",
		target: "",
		confirm: "reboot",
		manual: true,
	});
	await screen.findByText(/Unknown result/);
});
it("invalidates deployment approval when selection changes", async () => {
	api.get.mockResolvedValue({
		data: [
			{
				id: "c",
				host: "h",
				name: "host",
				container: "web",
				image: "web:latest",
			},
		],
	});
	render(<FleetActions />);
	fireEvent.click(screen.getByText("Pull & deploy"));
	await screen.findByText("web:latest");
	const [target, approval] = screen.getAllByRole("checkbox");
	fireEvent.click(target);
	fireEvent.click(approval);
	fireEvent.click(target);
	expect(approval.checked).toBe(false);
	expect(api.post).not.toHaveBeenCalled();
});
it("limits a row update to the chosen container and requires confirmation", async () => {
	api.get.mockResolvedValue({
		data: ["web", "worker"].map((id) => ({
			id,
			host: "h",
			name: "host",
			container: id,
			image: id + ":latest",
		})),
	});
	render(<FleetActions containerId="web" />);
	fireEvent.click(screen.getByText("Update"));
	await screen.findByText("web:latest");
	expect(screen.queryByText("worker:latest")).toBeNull();
	const [target, approval] = screen.getAllByRole("checkbox");
	expect(target.checked).toBe(true);
	expect(approval.checked).toBe(false);
	expect(api.post).not.toHaveBeenCalled();
});
it("scopes bulk review to picked IDs and excludes blocked agents", async () => {
	api.get.mockResolvedValue({
		data: ["web", "api", "legacy", "other"].map((id) => ({
			id,
			host: id,
			name: id,
			container: id,
			image: id + ":latest",
			blocked: id === "legacy" ? "Requires Fleet" : "",
		})),
	});
	render(<FleetActions containerIds={["api", "web", "legacy"]} />);
	fireEvent.click(screen.getByText("Update selected (3)"));
	await screen.findByText("web:latest");
	expect(screen.queryByText("other:latest")).toBeNull();
	const [web, apiBox, legacy, approval] = screen.getAllByRole("checkbox");
	expect(web.checked && apiBox.checked).toBe(true);
	expect(legacy.disabled).toBe(true);
	expect(legacy.checked).toBe(false);
	fireEvent.click(approval);
	fireEvent.click(screen.getByText("Clear"));
	expect(approval.checked).toBe(false);
	fireEvent.click(screen.getByText("Select all available"));
	expect(screen.getByText("Pull & deploy (2)").disabled).toBe(true);
	expect(api.post).not.toHaveBeenCalled();
});

it("excludes protected systems before confirmation", async () => {
	api.get.mockResolvedValue({
		data: { name: "host1", blocked: "Protected or unverified host" },
	});
	render(<FleetActions ids={["abc"]} />);
	fireEvent.click(screen.getByText("Reboot hosts"));
	await screen.findByText("Protected or unverified host");
	expect(screen.getByText("Reboot hosts (0)").disabled).toBe(true);
	expect(api.post).not.toHaveBeenCalled();
});
