import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import DesktopPageShell from '../../components/layout/DesktopPageShell';
import TransactionSubNav, { BULK_COLLECTION_PATH } from '../../components/layout/TransactionSubNav';
import { companyService } from '../../services/companyService';
import { localDateText } from '../../utils/bulkBatchHistory';
import BulkCollectionWorkflow from './BulkCollectionWorkflow';
import './wasteCollectionPage.css';
import './bulkCollection.css';

interface CompanyOption {
  id: string;
  companyCode: string;
  companyName: string;
}

/** Create Bulk Collection: the existing workflow on its own page (route /transaction/waste-collection/bulk/new). */
const BulkCollectionCreatePage = () => {
  const navigate = useNavigate();
  const [companies, setCompanies] = useState<CompanyOption[] | null>(null);
  const [attempt, setAttempt] = useState(0); // "Create another batch" starts the workflow again from an empty form

  useEffect(() => {
    let cancelled = false;
    companyService
      .getAllCompanies(true)
      .then((list) => {
        if (!cancelled) setCompanies(list.map((c) => ({ id: c.id, companyCode: c.companyCode, companyName: c.companyName })));
      })
      .catch((err) => {
        if (!cancelled) {
          setCompanies([]);
          toast.error(err instanceof Error ? err.message : 'Failed to load companies');
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <DesktopPageShell title="Create Bulk Collection" subtitle="Collect up to 40 barcodes of one company, HCF and colour in a single batch">
      <div className="wc-page">
        <TransactionSubNav />
        <div className="bk-back">
          <Link to={BULK_COLLECTION_PATH} data-testid="bulk-back">&larr; Back to Bulk Collection</Link>
        </div>
        {companies === null ? (
          <div className="bk-note" data-testid="bulk-loading">Loading...</div>
        ) : (
          <BulkCollectionWorkflow
            key={attempt}
            companies={companies}
            defaultDate={localDateText()}
            onExit={() => navigate(BULK_COLLECTION_PATH)}
            onViewBatch={(batchId) => navigate(`${BULK_COLLECTION_PATH}/${batchId}`)}
            onCreateAnother={() => setAttempt((n) => n + 1)}
          />
        )}
      </div>
    </DesktopPageShell>
  );
};

export default BulkCollectionCreatePage;
