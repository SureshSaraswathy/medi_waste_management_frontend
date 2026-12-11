import { batchReference, formatKg } from '../../utils/bulkCollectionLogic';
import './bulkCollection.css';

/**
 * Read-only batch information for the Edit and View modals of a record that belongs to a Bulk Collection batch.
 * The values come from the derived fields the backend returns (batchId, batchTotal, batchCount); the system marker itself is
 * never sent to the browser. The ORIGINAL total and count do not change when an individual weight is edited.
 */
export const BatchInfo = ({
  batchId,
  collectionDate,
  batchTotal,
  batchCount,
  flush,
}: {
  batchId: string;
  collectionDate: string;
  batchTotal?: number | null;
  batchCount?: number | null;
  flush?: boolean;
}) => (
  <div className={`wc-batch-info${flush ? ' wc-batch-info--flush' : ''}`} data-testid="batch-info">
    <h4 className="wc-batch-info-title">Bulk batch (read only)</h4>
    <dl>
      <div><dt>Batch reference</dt><dd data-testid="batch-info-reference">{batchReference(batchId, collectionDate)}</dd></div>
      <div><dt>Original batch total</dt><dd data-testid="batch-info-total">{batchTotal != null ? `${formatKg(batchTotal)} KG` : '-'}</dd></div>
      <div><dt>Barcodes in batch</dt><dd data-testid="batch-info-count">{batchCount ?? '-'}</dd></div>
    </dl>
  </div>
);

/** Confirmation before a batch is cancelled. The backend decides whether the batch can be cancelled; this only asks the operator. */
export const BulkCancelDialog = ({
  reference,
  activeCount,
  cancelling,
  onConfirm,
  onKeep,
}: {
  reference: string;
  activeCount: number;
  cancelling: boolean;
  onConfirm: () => void;
  onKeep: () => void;
}) => (
  <div className="bk-confirm-overlay" role="dialog" aria-modal="true" aria-label="Cancel batch" data-testid="batch-cancel-confirm">
    <div className="bk-confirm">
      <h3>Cancel this batch?</h3>
      <p>
        All {activeCount} record{activeCount === 1 ? '' : 's'} of batch <strong>{reference}</strong> will be deleted.
      </p>
      <p className="bk-error">
        The barcodes of a cancelled batch can <strong>never</strong> be collected again. This cannot be undone.
      </p>
      <div className="bk-footer bk-footer--tight">
        <button type="button" className="bk-btn bk-btn--secondary" onClick={onKeep} disabled={cancelling}>Keep batch</button>
        <button type="button" className="bk-btn bk-btn--danger" onClick={onConfirm} disabled={cancelling} data-testid="batch-cancel-confirm-btn">
          {cancelling ? 'Cancelling...' : 'Cancel Batch'}
        </button>
      </div>
    </div>
  </div>
);
