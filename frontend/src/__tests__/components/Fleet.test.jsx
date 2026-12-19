import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { expect, vi, it, afterEach } from "vitest";
import { MemoryRouter } from "react-router-dom";
import Fleet, { rangePick, csvCell } from "../../pages/Fleet";
vi.mock("../../contexts/AuthContext", () => ({
	useAuth: () => ({
		user: { id: "x" },
		canExportData: () => true,
		canManagePatching: () => true,
		canManageDocker: () => true,
		canManageHosts: () => true,
	}),
}));
vi.mock("@tanstack/react-query", () => ({
	useQuery: () => ({
		data: {
			hosts: [
				{ id: "one", name: "first", groups: [], security: 2, rule: {} },
				{ id: "two", name: "second", groups: [], rule: {} },
			],
			actions: [],
			runs: [],
			jobs: [],
			evidence: {},
		},
	}),
}));
afterEach(cleanup);
it("selects visible matches and resets after filtering", () => {
	render(
		<MemoryRouter>
			<Fleet />
		</MemoryRouter>,
	);
	fireEvent.click(screen.getByLabelText("Select all matches"));
	expect(screen.getByText("2 selected")).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: /1.*Security/ }));
	expect(screen.queryByText("second")).toBeNull();
	expect(screen.queryByText("2 selected")).toBeNull();
	fireEvent.click(screen.getByText("Approvals (0)"));
	expect(screen.getByText("Approve now").disabled).toBe(true);
});
it("supports reverse ranges and safe CSV", () => {
	expect(rangePick(["a", "b", "c"], ["c"], "c", "a", true)).toEqual([
		"c",
		"a",
		"b",
	]);
	expect(csvCell(" =2+2")).toBe('"\' =2+2"');
});
