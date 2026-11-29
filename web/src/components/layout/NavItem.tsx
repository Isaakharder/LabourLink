import { LucideIcon } from "lucide-react";
import { NavLink, useLocation } from "react-router-dom";
import { useUnsavedChangesGuard } from "../../context/UnsavedChangesContext";

interface NavItemProps {
  to: string;
  // Omitted for a child entry inside an expandable group (Sidebar NavGroup).
  icon?: LucideIcon;
  label: string;
  // Also shown as active anywhere under this path (an entry that links to
  // one tab of a section, such as Setup).
  activePrefix?: string;
}

export function NavItem({ to, icon: Icon, label, activePrefix }: NavItemProps) {
  const { confirmNavigation } = useUnsavedChangesGuard();
  const { pathname } = useLocation();
  const inSection = activePrefix !== undefined && (pathname === activePrefix || pathname.startsWith(`${activePrefix}/`));

  return (
    <NavLink
      to={to}
      // Lets a page tell "opened from the main navigation" apart from its own
      // URL updates — Inputs restarts at today on it, even when re-clicked
      // while already open (see InputsPage).
      state={{ fromMainNav: true }}
      className={({ isActive }) => `nav-item${Icon ? "" : " nav-item-child"}${isActive || inSection ? " active" : ""}`}
      onClick={(e) => {
        if (!confirmNavigation()) e.preventDefault();
      }}
    >
      {Icon && <Icon size={18} className="nav-item-icon" />}
      <span className="nav-item-label">{label}</span>
    </NavLink>
  );
}
