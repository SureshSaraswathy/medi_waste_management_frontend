import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import toast from 'react-hot-toast';
import DesktopPageShell from '../../components/layout/DesktopPageShell';
import TransactionSubNav, { BULK_COLLECTION_PATH } from '../../components/layout/TransactionSubNav';
import { useAuth } from '../../hooks/useAuth';
import { hasPermission } from '../../utils/permissions';
import { companyService, CompanyResponse } from '../../services/companyService';
import { hcfService, HcfResponse } from '../../services/hcfService';
import { bulkCollectionService, BulkBatchListItem, BulkBatchStatus } from '../../services/bulkCollectionService';
import { historyRangeProblem, localDateText } from '../../utils/bulkBatchHistory';
import { describeBulkError, formatKg } from '../../utils/bulkCollectionLogic';
import { companyOptionLabel } from '../../utils/companyLabel';
import { BulkCancelDialog } from './BulkBatchParts';
import './wasteCollectionPage.css';
import './bulkCollection.css';

const PAGE_SIZE = 25;
const DEFAULT_DAYS = 7; // the history opens on the last 7 days; the range can be widened
const SEARCH_DELAY_MS = 350;

const statusBadge = (status: BulkBatchStatus) =>
  status === 'Pending'
    ? 'wc-status-badge--pending'
    : status === 'Collected'
      ? 'wc-status-badge--collected'
      : status === 'Cancelled'
        ? 'bk-badge-cancelled'
        : 'wc-status-badge--in-transit';

/**
 * Bulk Collection (route /transaction/waste-collection/bulk): batch history with search and filters, and the entry to
 * Create Bulk Collection. The batches come from GET /waste-collections/bulk: the server groups, filters, counts and paginates
 * them, and cancelled batches stay in the history. Each batch opens on its own detail page.
 */
const BulkCollectionPage = () => {
  const { permissions } = useAuth();
  const mayCreate = hasPermission(permissions, 'WASTE_COLLECTION_CREATE');
  const mayCancel = hasPermission(permissions, 'WASTE_COLLECTION_DELETE');

  const defaultFrom = localDateText(new Date(), -(DEFAULT_DAYS - 1));
  const defaultTo = localDateText();

  const [companies, setCompanies] = useState<CompanyResponse[]>([]);
  const [filterHcfs, setFilterHcfs] = useState<HcfResponse[]>([]);
  const [from, setFrom] = useState(defaultFrom);
  const [to, setTo] = useState(defaultTo);
  const [companyId, setCompanyId] = useState('');
  const [hcfId, setHcfId] = useState('');
  const [status, setStatus] = useState<'all' | BulkBatchStatus>('all');
  const [searchInput, setSearchInput] = useState(''); // what is typed
  const [search, setSearch] = useState(''); // what is sent (after a short pause)
  const [page, setPage] = useState(1);

  const [items, setItems] = useState<BulkBatchListItem[]>([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const [cancelTarget, setCancelTarget] = useState<BulkBatchListItem | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const cancellingRef = useRef(false);
  const loadRun = useRef(0);
  const mountedRef = useRef(true);

  const rangeProblem = historyRangeProblem(from, to);
  const dateRangeValid = rangeProblem === null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    companyService
      .getAllCompanies(true)
      .then((list) => {
        if (!cancelled) setCompanies(list);
      })
      .catch((err) => {
        if (!cancelled) toast.error(err instanceof Error ? err.message : 'Failed to load companies');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // the HCF filter lists the HCFs of the selected company
  useEffect(() => {
    if (!companyId) {
      setFilterHcfs([]);
      return;
    }
    let cancelled = false;
    hcfService
      .getAllHcfs(companyId, true)
      .then((list) => {
        if (!cancelled) setFilterHcfs(list.filter((h) => h.companyId === companyId));
      })
      .catch(() => {
        if (!cancelled) setFilterHcfs([]);
      });
    return () => {
      cancelled = true;
    };
  }, [companyId]);

  // typing in the search box: wait for a short pause, then search from page 1
  useEffect(() => {
    if (searchInput === search) return;
    const timer = setTimeout(() => {
      setSearch(searchInput);
      setPage(1);
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [searchInput, search]);

  // one request per change of a filter, the page, or Refresh; only the most recent one may update the screen
  useEffect(() => {
    if (!dateRangeValid) {
      setItems([]);
      setTotal(0);
      setTotalPages(1);
      setLoadError(null);
      setLoading(false);
      return;
    }
    const run = ++loadRun.current;
    setLoading(true);
    bulkCollectionService
      .listBatches({
        fromDate: from,
        toDate: to,
        companyId: companyId || undefined,
        hcfId: hcfId || undefined,
        status: status === 'all' ? undefined : status,
        search: search.trim() || undefined,
        page,
        limit: PAGE_SIZE,
      })
      .then((result) => {
        if (!mountedRef.current || run !== loadRun.current) return; // a newer request is running: drop this stale answer
        if (result.items.length === 0 && result.total > 0 && page > result.totalPages) {
          setPage(result.totalPages); // the last page emptied (e.g. after a cancellation): go to the new last page
          return;
        }
        setItems(result.items);
        setTotal(result.total);
        setTotalPages(result.totalPages);
        setLoadError(null);
        setLoading(false);
      })
      .catch((err) => {
        if (!mountedRef.current || run !== loadRun.current) return;
        setItems([]);
        setTotal(0);
        setTotalPages(1);
        setLoadError(describeBulkError(err, 'load'));
        setLoading(false);
      });
  }, [from, to, companyId, hcfId, status, search, page, dateRangeValid, reloadTick]);

  const filtersActive = searchInput !== '' || status !== 'all' || companyId !== '' || hcfId !== '' || from !== defaultFrom || to !== defaultTo;

  const clearFilters = () => {
    setSearchInput('');
    setSearch('');
    setStatus('all');
    setCompanyId('');
    setHcfId('');
    setFrom(defaultFrom);
    setTo(defaultTo);
    setPage(1);
  };

  const reload = useCallback(() => setReloadTick((n) => n + 1), []);

  const confirmCancel = async () => {
    if (!cancelTarget || cancellingRef.current) return;
    cancellingRef.current = true;
    setCancelling(true);
    try {
      const outcome = await bulkCollectionService.cancelBatch(cancelTarget.batchId);
      if (!mountedRef.current) return;
      setCancelTarget(null);
      toast.success(`Batch cancelled (${outcome.cancelledCount} record${outcome.cancelledCount === 1 ? '' : 's'})`);
      reload(); // the batch stays in the history, now as Cancelled
    } catch (err) {
      if (!mountedRef.current) return;
      setCancelTarget(null);
      toast.error(describeBulkError(err, 'cancel'));
      reload(); // the backend decides eligibility: show the list as it is now
    } finally {
      cancellingRef.current = false;
      if (mountedRef.current) setCancelling(false);
    }
  };

  const goTo = (n: number) => setPage(Math.min(Math.max(1, n), totalPages));
  const currentPage = Math.min(page, totalPages);

  return (
    <DesktopPageShell title="Bulk Collection" subtitle="Collect many barcodes of one HCF in a single batch">
      <div className="wc-page">
        <TransactionSubNav />

        <div className="wc-page-header">
          <div className="wc-header-left">
            <div className="wc-header-icon">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <rect x="3" y="3" width="7" height="7"></rect>
                <rect x="14" y="3" width="7" height="7"></rect>
                <rect x="3" y="14" width="7" height="7"></rect>
                <rect x="14" y="14" width="7" height="7"></rect>
              </svg>
            </div>
            <h1 className="wc-page-title">Bulk Collection</h1>
          </div>
          <div className="wc-header-actions">
            {mayCreate && (
              <Link to={`${BULK_COLLECTION_PATH}/new`} className="wc-btn wc-btn--bulk bk-link-btn" data-testid="bulk-create">
                + Create Bulk Collection
              </Link>
            )}
          </div>
        </div>

        {/* ---- filters */}
        <div className="bk-filters" data-testid="bulk-filters">
          <label className="bk-field">
            <span className="bk-label">From</span>
            <input type="date" value={from} max={to} onChange={(e) => { setFrom(e.target.value); setPage(1); }} data-testid="hist-from" />
          </label>
          <label className="bk-field">
            <span className="bk-label">To</span>
            <input type="date" value={to} min={from} onChange={(e) => { setTo(e.target.value); setPage(1); }} data-testid="hist-to" />
          </label>
          <label className="bk-field">
            <span className="bk-label">Company</span>
            <select value={companyId} onChange={(e) => { setCompanyId(e.target.value); setHcfId(''); setPage(1); }} data-testid="hist-company">
              <option value="">All companies</option>
              {companies.map((c) => (
                <option key={c.id} value={c.id}>{companyOptionLabel(c)}</option>
              ))}
            </select>
          </label>
          <label className="bk-field">
            <span className="bk-label">HCF</span>
            <select value={hcfId} onChange={(e) => { setHcfId(e.target.value); setPage(1); }} disabled={!companyId} data-testid="hist-hcf">
              <option value="">{companyId ? 'All HCFs' : 'Select a company first'}</option>
              {filterHcfs.map((h) => (
                <option key={h.id} value={h.id}>{h.hcfCode} - {h.hcfName}</option>
              ))}
            </select>
          </label>
          <label className="bk-field">
            <span className="bk-label">Status</span>
            <select value={status} onChange={(e) => { setStatus(e.target.value as 'all' | BulkBatchStatus); setPage(1); }} data-testid="hist-status">
              <option value="all">All</option>
              <option value="Pending">Pending</option>
              <option value="Collected">Collected</option>
              <option value="Partly Collected">Partly Collected</option>
              <option value="Cancelled">Cancelled</option>
            </select>
          </label>
          <label className="bk-field bk-field--search">
            <span className="bk-label">Search</span>
            <input type="text" value={searchInput} maxLength={100} placeholder="Batch reference, barcode, company, HCF..." onChange={(e) => setSearchInput(e.target.value)} data-testid="hist-search" />
          </label>
          <div className="bk-filter-actions">
            {filtersActive && <button type="button" className="bk-btn bk-btn--secondary" onClick={clearFilters} data-testid="hist-clear">Clear filters</button>}
            <button type="button" className="bk-btn bk-btn--secondary" onClick={reload} disabled={loading} data-testid="hist-refresh">Refresh</button>
          </div>
        </div>
        {!dateRangeValid && <div className="bk-error" role="alert" data-testid="hist-range-error">{rangeProblem}</div>}
        {loadError && <div className="bk-error-banner" role="alert" data-testid="hist-error">{loadError}</div>}

        {/* ---- batch history */}
        <div className="wc-table-container bk-scroll-x">
          <table className="wc-table" data-testid="hist-table">
            <thead>
              <tr>
                <th>COLLECTION DATE</th>
                <th>BATCH REFERENCE</th>
                <th>COMPANY</th>
                <th>HCF</th>
                <th className="bk-num">BARCODES</th>
                <th className="bk-num">ORIGINAL TOTAL (KG)</th>
                <th className="bk-num">CURRENT TOTAL (KG)</th>
                <th>STATUS</th>
                <th>ACTIONS</th>
              </tr>
            </thead>
            <tbody>
              {items.length === 0 ? (
                <tr>
                  <td colSpan={9} className="wc-empty-message" data-testid="hist-empty">
                    {loading ? 'Loading...' : search !== '' || status !== 'all' || companyId !== '' ? 'No batches match the search or filters.' : 'No bulk batches in this period. Widen the date range, or create a new bulk collection.'}
                  </td>
                </tr>
              ) : (
                items.map((row) => {
                  const [y, m, d] = row.collectionDate.split('-');
                  const countText = row.activeCount !== row.originalBarcodeCount ? `${row.activeCount} of ${row.originalBarcodeCount}` : String(row.activeCount);
                  const company = row.companyName ? companyOptionLabel({ companyName: row.companyName, companyCode: row.companyCode }) : '';
                  const hcf = row.hcfCode || row.hcfName ? `${row.hcfCode ?? ''} - ${row.hcfName ?? ''}` : '';
                  return (
                    <tr key={row.batchId} data-testid="hist-row" className={row.status === 'Cancelled' ? 'bk-row--cancelled' : ''}>
                      <td>{`${d}/${m}/${y}`}</td>
                      <td><span className="wc-barcode-display bk-nowrap" data-testid="hist-ref">{row.batchReference}</span></td>
                      <td>{company || '-'}</td>
                      <td>{hcf || '-'}</td>
                      <td className="bk-num">{countText}</td>
                      <td className="bk-num">{formatKg(row.originalTotalKg)}</td>
                      <td className="bk-num">{formatKg(row.currentTotalKg)}</td>
                      <td><span className={`wc-status-badge ${statusBadge(row.status)}`} data-testid="hist-status-badge">{row.status.toUpperCase()}</span></td>
                      <td>
                        <div className="wc-action-buttons">
                          <Link className="wc-action-btn wc-action-btn--view" to={`${BULK_COLLECTION_PATH}/${row.batchId}`} title="View batch" aria-label={`View batch ${row.batchReference}`} data-testid="hist-view">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>
                              <circle cx="12" cy="12" r="3"></circle>
                            </svg>
                          </Link>
                          {row.status === 'Pending' && mayCancel && (
                            <button type="button" className="wc-action-btn wc-action-btn--delete" title="Cancel batch" aria-label={`Cancel batch ${row.batchReference}`} onClick={() => setCancelTarget(row)} data-testid="hist-cancel">
                              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                <circle cx="12" cy="12" r="10"></circle>
                                <line x1="15" y1="9" x2="9" y2="15"></line>
                                <line x1="9" y1="9" x2="15" y2="15"></line>
                              </svg>
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        <div className="wc-table-footer bk-table-footer">
          <span data-testid="hist-count">Showing {items.length} of {total} batches</span>
          {totalPages > 1 && (
            <span className="bk-pager">
              <button type="button" className="bk-btn bk-btn--secondary" onClick={() => goTo(currentPage - 1)} disabled={currentPage <= 1 || loading} data-testid="hist-prev">Previous</button>
              <span data-testid="hist-page">Page {currentPage} of {totalPages}</span>
              <button type="button" className="bk-btn bk-btn--secondary" onClick={() => goTo(currentPage + 1)} disabled={currentPage >= totalPages || loading} data-testid="hist-next">Next</button>
            </span>
          )}
        </div>

        {cancelTarget && (
          <BulkCancelDialog reference={cancelTarget.batchReference} activeCount={cancelTarget.activeCount} cancelling={cancelling} onConfirm={confirmCancel} onKeep={() => setCancelTarget(null)} />
        )}
      </div>
    </DesktopPageShell>
  );
};

export default BulkCollectionPage;
