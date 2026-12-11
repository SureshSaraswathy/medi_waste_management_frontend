/**
 * Dashboard Layout Wrapper
 * 
 * Wraps all desktop pages with the shared DashboardShell layout.
 * This ensures consistent sidebar, header, and breadcrumbs across all pages.
 */

import React from 'react';
import { Outlet } from 'react-router-dom';
import DashboardShell from '../dashboard/DashboardShell';
import { useDashboard } from '../../context/DashboardContext';

// Used as a layout route (no children: the matched child route renders through <Outlet />) and as a wrapper that is given its content
// directly (HCFDashboardPage). Children used to be ignored, so a page that wrapped its content in this layout never displayed it.
const DashboardLayout: React.FC<React.PropsWithChildren> = ({ children }) => {
  const { previewMode, exitPreview } = useDashboard();

  return (
    <DashboardShell previewMode={previewMode} onExitPreview={exitPreview}>
      {children ?? <Outlet />}
    </DashboardShell>
  );
};

export default DashboardLayout;
