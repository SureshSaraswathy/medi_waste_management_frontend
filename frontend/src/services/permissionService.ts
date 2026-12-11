import { User } from '../context/AuthContext';
import { API_BASE_URL } from './apiBaseUrl';

export interface MenuConfig {
  dashboard: { visible: boolean; permission: string };
  transaction: { visible: boolean; permission: string };
  finance: { visible: boolean; permission: string };
  commercialAgreements: { visible: boolean; permission: string };
  complianceTraining: { visible: boolean; permission: string };
  master: {
    visible: boolean;
    permission: string;
    submenus: {
      [key: string]: { visible: boolean; permission: string };
    };
  };
  report: { visible: boolean; permission: string };
}

export interface PermissionResponse {
  success: boolean;
  data: {
    userId: string;
    permissions: string[];
    isSuperAdmin: boolean;
  };
  message: string;
}

export interface MenuConfigResponse {
  success: boolean;
  data: MenuConfig;
  message: string;
}

// NOTE:
// Do not hardcode role names on the frontend.
// Use permissions returned by the backend (`*` wildcard indicates full access).

/** The backend refused the token itself (401): the session is over, which is not the same as "this user has no permissions". */
export class SessionExpiredError extends Error {
  constructor() {
    super('Session expired');
    this.name = 'SessionExpiredError';
  }
}

/**
 * Fetch user permissions from backend
 */
export const fetchUserPermissions = async (token: string): Promise<string[]> => {
  try {
    // IMPORTANT:
    // Use /auth/permissions first because it always reloads permissions from DB.
    // /permissions/me may return permissions embedded in JWT (can become stale after role changes until re-login).
    const tryFetch = async (url: string) => {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
      });
      if (response.status === 401) throw new SessionExpiredError(); // the token itself was refused: no point trying the fallback
      if (!response.ok) throw new Error('Failed to fetch permissions');
      return response.json();
    };

    try {
      const result = await tryFetch(`${API_BASE_URL}/auth/permissions`);
      // { success, data: { userId, permissions: string[], isSuperAdmin } }
      const perms = result?.data?.permissions;
      return (Array.isArray(perms) ? perms : []) as string[];
    } catch (e) {
      if (e instanceof SessionExpiredError) throw e;
      // Fallback to /permissions/me (flat list) if needed
    }

    const response = await fetch(`${API_BASE_URL}/permissions/me`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
    });

    if (response.status === 401) throw new SessionExpiredError();
    if (!response.ok) {
      throw new Error('Failed to fetch permissions');
    }

    const result = await response.json();
    return (result?.data || []) as string[];
  } catch (error) {
    if (error instanceof SessionExpiredError) throw error;
    console.error('Error fetching permissions:', error);
    return [];
  }
};

/**
 * Fetch menu configuration from backend
 */
export const fetchMenuConfig = async (token: string): Promise<MenuConfig | null> => {
  try {
    const response = await fetch(`${API_BASE_URL}/auth/menu-config`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
    });

    if (!response.ok) {
      throw new Error('Failed to fetch menu config');
    }

    const result: MenuConfigResponse = await response.json();
    return result.data;
  } catch (error) {
    console.error('Error fetching menu config:', error);
    return null;
  }
};

/**
 * Check if user has a specific permission
 */
export const hasPermission = (permissions: string[], requiredPermission: string): boolean => {
  // SUPER_ADMIN has all permissions (wildcard)
  if (permissions.includes('*')) {
    return true;
  }

  const req = (requiredPermission || '').trim();
  if (!req) return false;

  // Support FEATURE.ACTION <-> FEATURE_ACTION for backward compatibility
  const variants = new Set<string>([req]);
  if (req.includes('.')) variants.add(req.replace(/\./g, '_'));
  if (req.includes('_')) variants.add(req.replace(/_/g, '.'));

  for (const v of variants) {
    if (permissions.includes(v)) return true;
  }

  return false;
};

/**
 * Check if user can access a menu item
 */
export const canAccessMenu = (
  menuConfig: MenuConfig | null,
  menuKey: keyof MenuConfig,
  submenuKey?: string,
): boolean => {
  if (!menuConfig) return false;
  
  const menu = menuConfig[menuKey];
  if (!menu) return false;

  // Check submenu if provided
  if (submenuKey && 'submenus' in menu && menu.submenus) {
    const submenu = menu.submenus[submenuKey];
    return submenu ? submenu.visible : false;
  }

  return menu.visible;
};
