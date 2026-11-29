// @vitest-environment jsdom
//
// Setup no longer has a Devices tab: /setup (the old Setup > Devices) and
// /setup/devices redirect to the Devices page, and Setup keeps Greenhouse
// Layout, Messages and Row Review unchanged.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../context/AuthContext", () => ({
  useAuth: () => ({ employee: { id: "me", firstName: "Isaak", lastName: "Harder", securityRole: "Administrator" }, logout: vi.fn() }),
}));
vi.mock("./setup/MessagesTab", () => ({ MessagesTab: () => <p>messages tab</p> }));
vi.mock("./setup/RowReviewTab", () => ({ RowReviewTab: () => <p>row review tab</p> }));
vi.mock("./setup/GreenhouseLayoutTab", () => ({ GreenhouseLayoutTab: () => <p>layout editor</p> }));

import { SetupPage } from "./SetupPage";

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/setup/*" element={<SetupPage />} />
        <Route path="/devices" element={<p>devices page</p>} />
      </Routes>
      <Where />
    </MemoryRouter>
  );
}

afterEach(cleanup);

describe("Setup", () => {
  it.each(["/setup", "/setup/", "/setup/devices", "/setup/devices/anything"])("%s redirects to the Devices page", (path) => {
    renderAt(path);
    expect(screen.getByText("devices page")).toBeInTheDocument();
    expect(screen.getByTestId("where")).toHaveTextContent("/devices");
  });

  it("has Greenhouse Layout, Messages and Row Review, and no Devices tab", () => {
    renderAt("/setup/messages");
    expect(screen.getByText("messages tab")).toBeInTheDocument();
    const tabs = screen.getAllByRole("link").map((a) => [a.textContent, a.getAttribute("href")]);
    expect(tabs).toEqual([
      ["Greenhouse Layout", "/setup/layout"],
      ["Messages", "/setup/messages"],
      ["Row Review", "/setup/row-review"],
    ]);
    expect(screen.queryByRole("link", { name: "Devices" })).not.toBeInTheDocument();
  });

  it("no longer describes itself as managing phones", () => {
    renderAt("/setup/messages");
    const description = screen.getByText(/Build the greenhouse layout/);
    expect(description.textContent).not.toMatch(/phone|device|pair/i);
  });

  it("keeps Row Review and the full-screen layout editor", () => {
    renderAt("/setup/row-review");
    expect(screen.getByText("row review tab")).toBeInTheDocument();
    cleanup();
    renderAt("/setup/layout");
    expect(screen.getByText("layout editor")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Messages" })).not.toBeInTheDocument();
  });

  it("an unknown Setup tab goes to Messages", () => {
    renderAt("/setup/nope");
    expect(screen.getByTestId("where")).toHaveTextContent("/setup/messages");
  });
});
