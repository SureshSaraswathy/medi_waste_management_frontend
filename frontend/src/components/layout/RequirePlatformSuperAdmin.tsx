import React from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useEntitlements } from '../../context/EntitlementsContext';
import { isPlatformSuperAdmin } from '../../utils/entitlements';

/**
 * UI gate for screens that only the platform SuperAdmin may use (Customer Entitlements).
 * The decision is the backend's `isSuperAdmin` from GET /entitlements/me, never the wildcard permission, a role name or a
 * user name. It is false until entitlements have loaded and after any load failure, so an error or a slow response can
 * never open the screen. (UI-only: the API enforces the same rule with its own guard.)
 * ProtectedRoute already waits for the entitlement load before rendering its children, so a legitimate SuperAdmin is
 * not bounced while the answer is on its way.
 */
export default function RequirePlatformSuperAdmin({ children }: { children: React.ReactNode }) {
  useEntitlements(); // re-render when the entitlement snapshot changes
  const location = useLocation();
  if (!isPlatformSuperAdmin()) {
    return <Navigate to="/not-authorized" replace state={{ from: location.pathname }} />;
  }
  return <>{children}</>;
}
