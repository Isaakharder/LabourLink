import { FormEvent, useCallback, useEffect, useState } from "react";
import { api, ApiError } from "../../../lib/api";

interface PairingRequest {
  id: string;
  pairing_code: string;
  device_identifier: string;
  created_at: string;
  expires_at: string;
}

interface Device {
  id: string;
  device_name: string | null;
  is_active: boolean;
  last_seen: string | null;
  date_paired: string | null;
  employee_id: string | null;
  first_name: string | null;
  last_name: string | null;
  // When it became unassigned (only while it has no current assignment).
  unassigned_since: string | null;
  // Unassigned for archiveAfterDays or more: hidden unless "Show archived devices".
  archived: boolean;
}

interface DevicesResponse {
  devices: Device[];
  archivedCount: number;
  archiveAfterDays: number;
}

interface Employee {
  id: string;
  firstName: string;
  lastName: string;
}

const POLL_INTERVAL_MS = 5000;

// Pairing requests, device assignments and the device list (moved here from
// Setup). Every action is Administrator/Manager-only on the server
// (routes/devices.ts); this page adds no access of its own.
export function DeviceManagement() {
  const [requests, setRequests] = useState<PairingRequest[]>([]);
  const [devices, setDevices] = useState<Device[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [approving, setApproving] = useState<string | null>(null);
  const [deviceNameDrafts, setDeviceNameDrafts] = useState<Record<string, string>>({});
  const [employeeDrafts, setEmployeeDrafts] = useState<Record<string, string>>({});
  const [showArchived, setShowArchived] = useState(false);
  const [archivedCount, setArchivedCount] = useState(0);
  const [archiveAfterDays, setArchiveAfterDays] = useState(14);

  const load = useCallback(() => {
    Promise.all([
      api<{ requests: PairingRequest[] }>("/api/devices/pairing-requests"),
      api<DevicesResponse>(showArchived ? "/api/devices?includeArchived=true" : "/api/devices"),
      api<{ employees: Employee[] }>("/api/employees?status=active"),
    ])
      .then(([r, d, e]) => {
        setRequests(r.requests);
        setDevices(d.devices);
        setArchivedCount(d.archivedCount ?? 0);
        if (d.archiveAfterDays) setArchiveAfterDays(d.archiveAfterDays);
        setEmployees(e.employees);
        setError(null);
      })
      .catch((err) => {
        setError(err instanceof ApiError ? err.message : "Could not load devices");
      });
  }, [showArchived]);

  useEffect(() => {
    load();
    const interval = window.setInterval(load, POLL_INTERVAL_MS);
    return () => window.clearInterval(interval);
  }, [load]);

  async function handleApprove(e: FormEvent, requestId: string) {
    e.preventDefault();
    const deviceName = deviceNameDrafts[requestId]?.trim();
    const employeeId = employeeDrafts[requestId];
    if (!deviceName || !employeeId) {
      setError("Enter a device name and choose an employee before approving.");
      return;
    }
    setApproving(requestId);
    setError(null);
    try {
      await api(`/api/devices/pairing-requests/${requestId}/approve`, {
        method: "POST",
        body: JSON.stringify({ deviceName, employeeId }),
      });
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not approve this device");
    } finally {
      setApproving(null);
    }
  }

  async function handleDeactivate(deviceId: string) {
    try {
      await api(`/api/devices/${deviceId}/deactivate`, { method: "POST" });
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not deactivate this device");
    }
  }

  return (
    <>
      {error && <p className="error-text">{error}</p>}

      <section className="setup-section">
        <h2>Pending pairing requests</h2>
        {requests.length === 0 ? (
          <p className="placeholder-page">No devices are waiting to be paired.</p>
        ) : (
          <div className="setup-card-list">
            {requests.map((r) => (
              <form
                key={r.id}
                className="setup-card"
                onSubmit={(e) => handleApprove(e, r.id)}
              >
                <div className="setup-card-code">{r.pairing_code}</div>
                <label>
                  Device name
                  <input
                    type="text"
                    placeholder="e.g. Field Phone 1"
                    value={deviceNameDrafts[r.id] ?? ""}
                    onChange={(e) =>
                      setDeviceNameDrafts((d) => ({ ...d, [r.id]: e.target.value }))
                    }
                    required
                  />
                </label>
                <label>
                  Assign employee
                  <select
                    value={employeeDrafts[r.id] ?? ""}
                    onChange={(e) =>
                      setEmployeeDrafts((d) => ({ ...d, [r.id]: e.target.value }))
                    }
                    required
                  >
                    <option value="" disabled>
                      Choose employee...
                    </option>
                    {employees.map((emp) => (
                      <option key={emp.id} value={emp.id}>
                        {emp.firstName} {emp.lastName}
                      </option>
                    ))}
                  </select>
                </label>
                <button type="submit" disabled={approving === r.id}>
                  {approving === r.id ? "Approving..." : "Approve"}
                </button>
              </form>
            ))}
          </div>
        )}
      </section>

      <section className="setup-section">
        <div className="devices-list-header">
          <h2>Devices</h2>
          <label className="devices-archived-toggle">
            <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
            Show archived devices{archivedCount > 0 ? ` (${archivedCount})` : ""}
          </label>
        </div>
        <p className="field-hint">
          Devices unassigned for {archiveAfterDays} days or more are archived: hidden here, but not deleted or changed.
        </p>
        {devices.length === 0 ? (
          <p className="placeholder-page">
            {archivedCount > 0 && !showArchived ? "No current devices. Archived devices are hidden." : "No devices paired yet."}
          </p>
        ) : (
          <table className="setup-table">
            <thead>
              <tr>
                <th>Device</th>
                <th>Assigned to</th>
                <th>Status</th>
                <th>Last seen</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {devices.map((d) => (
                <tr key={d.id} className={d.archived ? "devices-row-archived" : undefined}>
                  <td>{d.device_name}</td>
                  <td>
                    {d.first_name ? (
                      `${d.first_name} ${d.last_name}`
                    ) : (
                      <>
                        Unassigned
                        {d.unassigned_since && (
                          <span className="devices-unassigned-since"> since {new Date(d.unassigned_since).toLocaleDateString()}</span>
                        )}
                      </>
                    )}
                  </td>
                  <td>
                    {d.is_active ? "Active" : "Deactivated"}
                    {d.archived && <span className="devices-archived-badge">Archived</span>}
                  </td>
                  <td>{d.last_seen ? new Date(d.last_seen).toLocaleString() : "Never"}</td>
                  <td>
                    {d.is_active && (
                      <button type="button" onClick={() => handleDeactivate(d.id)}>
                        Deactivate
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
