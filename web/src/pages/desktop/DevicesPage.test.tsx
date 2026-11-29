// @vitest-environment jsdom
//
// The Devices page holds all device management (moved from Setup > Devices):
// pending pairing requests and approval, the device list with assignment,
// status and last seen, deactivation, and the "Show archived devices"
// toggle. Archiving itself is decided by the server
// (server/src/routes/devices.archive.test.ts); this checks the page asks
// for and shows it correctly.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DevicesPage } from "./DevicesPage";
import { api } from "../../lib/api";

const device = (over: Record<string, unknown>) => ({
  id: "d",
  device_name: "Phone",
  is_active: true,
  last_seen: "2026-11-27T15:00:00Z",
  date_paired: "2026-09-01T12:00:00Z",
  employee_id: null,
  first_name: null,
  last_name: null,
  unassigned_since: null,
  archived: false,
  ...over,
});
const current = [
  device({ id: "a1", device_name: "Field Phone 1", employee_id: "e1", first_name: "Ana", last_name: "Lopez" }),
  device({ id: "u1", device_name: "Field Phone 2", unassigned_since: "2026-11-20T15:00:00Z" }),
];
const archived = [device({ id: "x1", device_name: "Old Phone", is_active: false, unassigned_since: "2026-08-01T15:00:00Z", archived: true })];

vi.mock("../../context/AuthContext", () => ({
  useAuth: () => ({ employee: { id: "me", firstName: "Isaak", lastName: "Harder", securityRole: "Administrator" }, logout: vi.fn() }),
}));
let forbidden = false;
vi.mock("../../lib/api", () => {
  class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  }
  return {
    ApiError,
    api: vi.fn((path: string, options?: RequestInit) => {
      const method = options?.method ?? "GET";
      if (forbidden) return Promise.reject(new ApiError(403, "Forbidden"));
      if (path === "/api/devices/pairing-requests") {
        return Promise.resolve({
          requests: [{ id: "p1", pairing_code: "ABC123", device_identifier: "x", created_at: "2026-11-28T15:00:00Z", expires_at: "2026-11-28T15:10:00Z" }],
        });
      }
      if (path === "/api/devices") return Promise.resolve({ devices: current, archivedCount: 1, archiveAfterDays: 14 });
      if (path === "/api/devices?includeArchived=true") return Promise.resolve({ devices: [...current, ...archived], archivedCount: 1, archiveAfterDays: 14 });
      if (path === "/api/employees?status=active") return Promise.resolve({ employees: [{ id: "e2", firstName: "Ben", lastName: "Ito" }] });
      if (path === "/api/devices/pairing-requests/p1/approve" && method === "POST") return Promise.resolve({ deviceId: "new" });
      if (path === "/api/devices/u1/deactivate" && method === "POST") return Promise.resolve(undefined);
      return Promise.reject(new Error(`Unhandled mock api() call in test: ${method} ${path}`));
    }),
  };
});
const apiMock = vi.mocked(api);
const calls = (method: string) => apiMock.mock.calls.filter(([, o]) => (o?.method ?? "GET") === method).map(([p, o]) => [p, o?.body]);

beforeEach(() => {
  forbidden = false;
  apiMock.mockClear();
});
afterEach(cleanup);

describe("Devices page", () => {
  it("shows pending pairing requests and current devices, with archived ones hidden by default", async () => {
    render(<DevicesPage />);
    expect(await screen.findByText("ABC123")).toBeInTheDocument();
    expect(await screen.findByText("Field Phone 1")).toBeInTheDocument();
    expect(screen.getByText("Ana Lopez")).toBeInTheDocument();
    const unassignedRow = screen.getByText("Field Phone 2").closest("tr")!;
    expect(within(unassignedRow).getByText(/Unassigned/)).toBeInTheDocument();
    expect(within(unassignedRow).getByText(/since/)).toBeInTheDocument();
    expect(screen.queryByText("Old Phone")).not.toBeInTheDocument();
    const toggle = screen.getByRole("checkbox", { name: /Show archived devices \(1\)/ });
    expect(toggle).not.toBeChecked();
    expect(apiMock).toHaveBeenCalledWith("/api/devices");
    expect(screen.getByText(/unassigned for 14 days or more are archived/)).toBeInTheDocument();
  });

  it("Show archived devices lists the archived records, marked Archived", async () => {
    render(<DevicesPage />);
    await screen.findByText("Field Phone 1");
    await userEvent.click(screen.getByRole("checkbox", { name: /Show archived devices/ }));
    const row = (await screen.findByText("Old Phone")).closest("tr")!;
    expect(within(row).getByText("Archived")).toBeInTheDocument();
    expect(within(row).getByText(/Deactivated/)).toBeInTheDocument();
    expect(apiMock).toHaveBeenCalledWith("/api/devices?includeArchived=true");
    // Pending requests stay listed either way.
    expect(screen.getByText("ABC123")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("checkbox", { name: /Show archived devices/ }));
    await waitFor(() => expect(screen.queryByText("Old Phone")).not.toBeInTheDocument());
  });

  it("approves a pairing request with a name and employee", async () => {
    render(<DevicesPage />);
    await screen.findByText("ABC123");
    await userEvent.type(screen.getByPlaceholderText("e.g. Field Phone 1"), "Field Phone 9");
    await userEvent.selectOptions(screen.getByRole("combobox"), "e2");
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() =>
      expect(calls("POST")).toContainEqual(["/api/devices/pairing-requests/p1/approve", JSON.stringify({ deviceName: "Field Phone 9", employeeId: "e2" })])
    );
  });

  it("deactivates a device", async () => {
    render(<DevicesPage />);
    const row = (await screen.findByText("Field Phone 2")).closest("tr")!;
    await userEvent.click(within(row).getByRole("button", { name: "Deactivate" }));
    await waitFor(() => expect(calls("POST")).toContainEqual(["/api/devices/u1/deactivate", undefined]));
  });

  it("shows the server's refusal for someone without device access", async () => {
    forbidden = true;
    render(<DevicesPage />);
    expect(await screen.findByText("Forbidden")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
  });
});
