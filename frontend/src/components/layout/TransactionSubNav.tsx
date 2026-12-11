import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../../hooks/useAuth';
import { useEntitlements } from '../../context/EntitlementsContext';
import { hasPermission } from '../../services/permissionService';
import { isRouteEntitled } from '../../utils/entitlements';
import './transactionSubNav.css';

/** The two Waste Collection pages of the Transaction module. Each is shown only to users who may open it and whose customer is licensed. */
export const WASTE_COLLECTION_PATH = '/transaction/waste-collection';
export const BULK_COLLECTION_PATH = '/transaction/waste-collection/bulk';

const ANY_OF = ['WASTE_COLLECTION_VIEW', 'WASTE_COLLECTION_CREATE', 'WASTE_COLLECTION_EDIT']; // the same permissions the routes require

/**
 * Tab strip "Waste Collection | Bulk Collection" shown at the top of both pages, so the two submenu items sit side by side and the
 * current one is highlighted. (The Transaction hub page offers the same two entries as cards.)
 */
const TransactionSubNav = () => {
  useEntitlements();
  const { permissions } = useAuth();
  const { pathname } = useLocation();
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const perms = Array.isArray(permissions) ? permissions : [];
  const mayOpen = perms.includes('*') || ANY_OF.some((p) => hasPermission(perms, p));

  const items = [
    { label: 'Waste Collection', path: WASTE_COLLECTION_PATH, active: normalized === WASTE_COLLECTION_PATH },
    { label: 'Bulk Collection', path: BULK_COLLECTION_PATH, active: normalized === BULK_COLLECTION_PATH || normalized.startsWith(`${BULK_COLLECTION_PATH}/`) },
  ].filter((item) => mayOpen && isRouteEntitled(item.path));

  if (items.length === 0) return null;

  return (
    <nav className="tx-subnav" aria-label="Transaction" data-testid="tx-subnav">
      <span className="tx-subnav-title">Transaction</span>
      {items.map((item) => (
        <Link
          key={item.path}
          to={item.path}
          className={`tx-subnav-link${item.active ? ' tx-subnav-link--active' : ''}`}
          aria-current={item.active ? 'page' : undefined}
          data-testid={`tx-subnav-${item.label.toLowerCase().replace(/\s+/g, '-')}`}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
};

export default TransactionSubNav;
