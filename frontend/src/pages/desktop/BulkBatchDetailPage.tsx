import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import DesktopPageShell from '../../components/layout/DesktopPageShell';
import TransactionSubNav, { BULK_COLLECTION_PATH } from '../../components/layout/TransactionSubNav';
import { useAuth } from '../../hooks/useAuth';
import { hasPermission } from '../../utils/permissions';
import { companyService } from '../../services/companyService';
import { hcfService } from '../../services/hcfService';
import { bulkCollectionService, BulkApiError, BulkBatchSummary } from '../../services/bulkCollectionService';
import { batchStatusOf } from '../../utils/bulkBatchHistory';
import { describeBulkError, formatKg } from '../../utils/bulkCollectionLogic';
import { companyOptionLabel } from '../../utils/companyLabel';
import { BulkCancelDialog } from './BulkBatchParts';
import './wasteCollectionPage.css';
import './bulkCollection.css';

const pillClass = (status: string, deleted: boolean) => {
  if (deleted) return 'bk-pill bk-pill--deleted';
  if (status === 'Pending') return 'bk-pill bk-pill--pending';
  if (status === 'Collected') return 'bk-pill bk-pill--collected';
  return 'bk-pill bk-pill--other';
};

/** Batch details (route /transaction/waste-collection/bulk/:batchId): totals, every record with its weight, status and notes, and Cancel Batch. */
const BulkBatchDetailPage = () => {
  const { batchId = '' } = useParams();
  const navigate = useNavigate();
  const { permissions } = useAuth();
  const mayCancel = hasPermission(permissions, 'WASTE_COLLECTION_DELETE');

  const [batch, setBatch] = useState<BulkBatchSummary | null>(null);
  const [companyText, setCompanyText] = useState('');
  const [hcfText, setHcfText] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const cancellingRef = useRef(false);
  const mountedRef = useRef(true);
  const loadRun = useRef(0);

  const load = useCallback(async () => {
    const run = ++loadRun.current;
    setLoading(true);
    try {
      const data = await bulkCollectionService.getBatch(batchId);
      if (!mountedRef.current || run !== loadRun.current) return;
      setBatch(data);
      setError(null);
      // names for the company and the HCF of this batch (one request each; a failure only leaves the name blank)
      const [companies, hcf] = await Promise.all([
        companyService.getAllCompanies(true).catch(() => []),
        hcfService.getHcfById(data.hcfId).catch(() => null),
      ]);
      if (!mountedRef.current || run !== loadRun.current) return;
      const company = companies.find((c) => c.id === data.companyId);
      setCompanyText(company ? companyOptionLabel(company) : '');
      setHcfText(hcf ? `${hcf.hcfCode} - ${hcf.hcfName}` : '');
    } catch (err) {
      if (!mountedRef.current || run !== loadRun.current) return;
      setBatch(null);
      setError(describeBulkError(err, 'load'));
    } finally {
      if (mountedRef.current && run === loadRun.current) setLoading(false);
    }
  }, [batchId]);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
    };
  }, [load]);

  const handleCancel = async () => {
    if (cancellingRef.current) return; // double-click guard
    cancellingRef.current = true;
    setCancelling(true);
    setError(null);
    try {
      const outcome = await bulkCollectionService.cancelBatch(batchId);
      if (!mountedRef.current) return;
      setConfirmOpen(false);
      toast.success(`Batch cancelled (${outcome.cancelledCount} record${outcome.cancelledCount === 1 ? '' : 's'})`);
      await load();
    } catch (err) {
      if (!mountedRef.current) return;
      setConfirmOpen(false);
      const message = describeBulkError(err, 'cancel');
      setError(message);
      toast.error(message);
      // the backend decides eligibility: after a refusal show the batch as it is now
      if (err instanceof BulkApiError && (err.status === 409 || err.status === 404)) await load();
    } finally {
      cancellingRef.current = false;
      if (mountedRef.current) setCancelling(false);
    }
  };

  const activeRecords = batch ? batch.records.filter((r) => !r.isDeleted) : [];
  const status = batch && !batch.cancelled ? batchStatusOf(activeRecords.map((r) => r.status)) : null;

  return (
    <DesktopPageShell title="Batch Details" subtitle={batch ? batch.batchReference : 'Bulk collection batch'}>
      <div className="wc-page">
        <TransactionSubNav />
        <div className="bk-back">
          <Link to={BULK_COLLECTION_PATH} data-testid="batch-back">&larr; Back to Bulk Collection</Link>
        </div>

        {loading && !batch && <p className="bk-note" data-testid="batch-loading">Loading batch...</p>}
        {error && <div className="bk-error-banner" role="alert" data-testid="batch-error">{error}</div>}

        {batch && (
          <div className="bk-page-card" data-testid="batch-detail">
            <div className="bk-body">
              <dl className="bk-summary" style={{ marginTop: 16 }}>
                <div><dt>Batch reference</dt><dd data-testid="batch-reference">{batch.batchReference}</dd></div>
                <div><dt>Company</dt><dd data-testid="batch-company">{companyText || '-'}</dd></div>
                <div><dt>HCF</dt><dd data-testid="batch-hcf">{hcfText || '-'}</dd></div>
                <div><dt>Collection date</dt><dd data-testid="batch-date">{batch.collectionDate}</dd></div>
                <div><dt>Colour</dt><dd>{batch.wasteColor}</dd></div>
                <div>
                  <dt>Status</dt>
                  <dd data-testid="batch-status">
                    {batch.cancelled ? <span className="bk-pill bk-pill--deleted">Cancelled</span> : <span className={pillClass(status as string, false)}>{status}</span>}
                  </dd>
                </div>
                <div><dt>Original total</dt><dd data-testid="batch-original-total">{formatKg(batch.originalTotalKg)} KG</dd></div>
                <div><dt>Current total</dt><dd data-testid="batch-current-total">{formatKg(batch.currentTotalKg)} KG</dd></div>
                <div><dt>Original barcodes</dt><dd data-testid="batch-original-count">{batch.originalBarcodeCount}</dd></div>
                <div><dt>Active records</dt><dd data-testid="batch-active-count">{batch.activeCount}</dd></div>
                {batch.deletedCount > 0 && <div><dt>Deleted records</dt><dd>{batch.deletedCount}</dd></div>}
              </dl>

              {batch.cancelled && (
                <div className="bk-note" data-testid="batch-cancelled" style={{ marginBottom: 10 }}>
                  This batch has been cancelled. Its barcodes can never be collected again.
                </div>
              )}

              <div className="bk-table-wrap">
                <table className="bk-table" data-testid="batch-records">
                  <thead>
                    <tr><th>#</th><th>Barcode</th><th className="bk-num">Weight (KG)</th><th>Status</th><th>Notes</th></tr>
                  </thead>
                  <tbody>
                    {batch.records.map((r, i) => (
                      <tr key={r.id} className={r.isDeleted ? 'bk-row--bad' : ''}>
                        <td>{i + 1}</td>
                        <td className="bk-mono">{r.barcode}</td>
                        <td className="bk-num">{formatKg(r.weightKg)}</td>
                        <td><span className={pillClass(r.status, r.isDeleted)}>{r.isDeleted ? 'Deleted' : r.status}</span></td>
                        <td>{r.notes || '-'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="bk-note" style={{ marginTop: 8 }}>
                Weights are the records' current weights. Each can be edited on its own from the Waste Collection page; the original total above never changes.
              </p>
            </div>

            <div className="bk-footer bk-batch-actions">
              <span className="bk-note" data-testid="batch-cancel-hint">
                {!batch.cancelled && !batch.canCancel ? 'Only a batch whose records are all Pending can be cancelled.' : ''}
              </span>
              <div style={{ display: 'flex', gap: 12 }}>
                <button type="button" className="bk-btn bk-btn--secondary" onClick={() => navigate(BULK_COLLECTION_PATH)} disabled={cancelling}>Close</button>
                {batch.canCancel && mayCancel && (
                  <button type="button" className="bk-btn bk-btn--danger" onClick={() => setConfirmOpen(true)} disabled={cancelling} data-testid="batch-cancel">
                    Cancel Batch
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {confirmOpen && batch && (
          <BulkCancelDialog reference={batch.batchReference} activeCount={batch.activeCount} cancelling={cancelling} onConfirm={handleCancel} onKeep={() => setConfirmOpen(false)} />
        )}
      </div>
    </DesktopPageShell>
  );
};

export default BulkBatchDetailPage;
