// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { ReportsPage } from "./ReportsPage";

let role = "Administrator";
vi.mock("../../context/AuthContext", () => ({ useAuth: () => ({ employee: { securityRole: role } }) }));
vi.mock("../../lib/api", () => ({
  api: async () => ({
    reports: [{ id: "harvest", name: "Harvest", reportType: "payroll", updatedAt: "2025-01-01" }],
  }),
}));
vi.mock("../../components/reports/EditReportModal", () => ({
  EditReportModal: ({ reportId }: { reportId: string }) => <div>Editing {reportId}</div>,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  role = "Administrator";
});

async function setup() {
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={["/reports"]}>
      <Routes>
        <Route path="/reports" element={<ReportsPage />} />
        <Route path="/reports/harvest" element={<h1>Report details</h1>} />
      </Routes>
    </MemoryRouter>
  );
  await screen.findByRole("link", { name: "Harvest" });
  return user;
}

it("opens the report from a non-link cell", async () => {
  const user = await setup();
  expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
  await user.click(screen.getByRole("cell", { name: "Payroll Report" }));
  expect(screen.getByText("Report details")).toBeVisible();
});

it("lets a view-only manager tab to the name and press Enter", async () => {
  role = "Manager";
  const user = await setup();
  expect(screen.queryByRole("button", { name: /Edit|Delete/ })).toBeNull();
  await user.tab(); // Production Audit
  await user.tab();
  expect(screen.getByRole("link", { name: "Harvest" })).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(screen.getByText("Report details")).toBeVisible();
});

it("opens Edit without leaving the list", async () => {
  const user = await setup();
  await user.click(screen.getByRole("button", { name: "Edit" }));
  expect(screen.getByText("Editing harvest")).toBeVisible();
  expect(screen.getByRole("table")).toBeVisible();
});

it.each([false, true])("keeps Delete on the list when confirmation is %s", async confirmed => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(confirmed);
  const user = await setup();
  await user.click(screen.getByRole("button", { name: "Delete" }));
  expect(confirm).toHaveBeenCalledWith('Delete "Harvest"? This cannot be undone.');
  expect(screen.getByRole("table")).toBeVisible();
});
