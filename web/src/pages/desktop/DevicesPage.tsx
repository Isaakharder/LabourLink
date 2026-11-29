import { PageHeader } from "../../components/layout/PageHeader";
import { DeviceManagement } from "./devices/DeviceManagement";

export function DevicesPage() {
  return (
    <>
      <PageHeader
        title="Devices"
        description="Approve pairing requests, assign phones to employees, and manage paired devices."
      />
      <DeviceManagement />
    </>
  );
}
