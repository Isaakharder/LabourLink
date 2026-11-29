import { Navigate, NavLink, Route, Routes, useLocation } from "react-router-dom";
import { PageHeader } from "../../components/layout/PageHeader";
import { MessagesTab } from "./setup/MessagesTab";
import { GreenhouseLayoutTab } from "./setup/GreenhouseLayoutTab";
import { RowReviewTab } from "./setup/RowReviewTab";
import { SETUP_HOME } from "./setup/setupHome";

export function SetupPage() {
  // The Greenhouse Layout editor is a full-screen, chrome-free canvas
  // workspace (it manages its own Back control) — the normal Setup
  // title/subtitle/tab nav would just eat viewport space it needs, and
  // aren't reachable anyway once the editor's own toolbar takes over.
  const isLayoutEditor = useLocation().pathname.endsWith("/layout");

  if (isLayoutEditor) {
    return (
      <Routes>
        <Route path="layout" element={<GreenhouseLayoutTab />} />
      </Routes>
    );
  }

  return (
    <Routes>
      {/* Setup > Devices used to be /setup itself: old links and bookmarks
          go to the Devices page, which now holds all device management. */}
      <Route index element={<Navigate to="/devices" replace />} />
      <Route path="devices/*" element={<Navigate to="/devices" replace />} />
      <Route path="*" element={<SetupTabs />} />
    </Routes>
  );
}

function SetupTabs() {
  return (
    <>
      <PageHeader title="Setup" description="Build the greenhouse layout, send messages, and set the Row Review window." />

      <nav className="tabs">
        <NavLink to="/setup/layout" className={({ isActive }) => `tab${isActive ? " tab-active" : ""}`}>
          Greenhouse Layout
        </NavLink>
        <NavLink to="/setup/messages" className={({ isActive }) => `tab${isActive ? " tab-active" : ""}`}>
          Messages
        </NavLink>
        <NavLink to="/setup/row-review" className={({ isActive }) => `tab${isActive ? " tab-active" : ""}`}>
          Row Review
        </NavLink>
      </nav>

      <Routes>
        <Route path="messages" element={<MessagesTab />} />
        <Route path="row-review" element={<RowReviewTab />} />
        <Route path="*" element={<Navigate to={SETUP_HOME} replace />} />
      </Routes>
    </>
  );
}
