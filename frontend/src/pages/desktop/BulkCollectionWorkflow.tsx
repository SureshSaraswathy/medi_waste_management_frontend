import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { hcfService, HcfResponse } from '../../services/hcfService';
import {
  bulkCollectionService,
  BulkApiError,
  BulkCreateResponse,
  BulkValidateResponse,
} from '../../services/bulkCollectionService';
import {
  barcodeMessage,
  checkWeightText,
  describeBulkError,
  formatKg,
  kgToCents,
  MAX_BULK_BARCODES,
  ScanQueue,
  shouldRecheckBarcodes,
  sumKg,
} from '../../utils/bulkCollectionLogic';
import './bulkCollection.css';
import { companyOptionLabel } from '../../utils/companyLabel';

interface CompanyOption {
  id: string;
  companyCode: string;
  companyName: string;
}

interface BulkCollectionWorkflowProps {
  companies: CompanyOption[];
  /** The collection date the form starts with (YYYY-MM-DD). */
  defaultDate: string;
  /** Leave the page (Cancel, discard, or Back after a save). */
  onExit: () => void;
  /** Open the saved batch on its detail page. */
  onViewBatch: (batchId: string) => void;
  /** Start again with an empty form. */
  onCreateAnother: () => void;
  /** Called right after the backend saved the batch. */
  onSaved?: (result: BulkCreateResponse) => void | Promise<void>;
}

type Colour = 'Yellow' | 'Red' | 'White' | 'Blue';

interface ScanItem {
  barcode: string;
  valid: boolean;
  message?: string;
}

interface Rejection {
  key: number;
  barcode: string;
  message: string;
}

/** The result of the last preview request, tied to the exact barcodes and total it was calculated for. */
interface PreviewState {
  signature: string;
  response?: BulkValidateResponse;
  error?: string;
}

const isRealDate = (text: string): boolean => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return false;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.getFullYear() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]);
};

const MAX_REJECTIONS_SHOWN = 20;

/**
 * The Bulk Collection workflow as a full page: batch details, scanning, total weight and server-calculated allocation preview, save
 * confirmation and the success summary. (It was a modal on the Waste Collection page; the logic is unchanged.)
 */
const BulkCollectionWorkflow = ({ companies, defaultDate, onExit, onViewBatch, onCreateAnother, onSaved }: BulkCollectionWorkflowProps) => {
  // ---- batch details
  const [companyId, setCompanyId] = useState(companies.length === 1 ? companies[0].id : '');
  const [hcfs, setHcfs] = useState<HcfResponse[]>([]);
  const [hcfsLoading, setHcfsLoading] = useState(false);
  const [hcfId, setHcfId] = useState('');
  const [collectionDate, setCollectionDate] = useState(defaultDate);

  // ---- scanning
  const [items, setItems] = useState<ScanItem[]>([]);
  const [rejected, setRejected] = useState<Rejection[]>([]);
  const [colour, setColour] = useState<Colour | null>(null);
  const [scanText, setScanText] = useState('');
  const [scanNote, setScanNote] = useState('');
  const [pendingScans, setPendingScans] = useState(0);

  // ---- weight and preview
  const [totalText, setTotalText] = useState('');
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [previewing, setPreviewing] = useState(false);

  // ---- save
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [result, setResult] = useState<BulkCreateResponse | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);

  // ---- refs: the latest values for the asynchronous scan loop (state is only for rendering)
  const itemsRef = useRef<ScanItem[]>([]);
  const totalRef = useRef('');
  const ctxRef = useRef({ companyId: '', hcfId: '' });
  const queueRef = useRef(new ScanQueue(MAX_BULK_BARCODES));
  const epochRef = useRef(0); // bumped whenever the batch is reset: answers that belong to an older epoch are dropped
  const runningRef = useRef(false);
  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const rejectionKey = useRef(0);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scanInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);

  const filteredHcfs = hcfs; // already limited to the selected company by the request
  const company = companies.find((c) => c.id === companyId) || null;
  const hcf = filteredHcfs.find((h) => h.id === hcfId) || null;
  const dateValid = isRealDate(collectionDate);
  const detailsReady = !!companyId && !!hcfId && dateValid;
  const weight = useMemo(() => checkWeightText(totalText), [totalText]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      queueRef.current.reset();
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  const commitItems = (next: ScanItem[]) => {
    itemsRef.current = next;
    setItems(next);
  };

  const syncPending = () => {
    if (mountedRef.current) setPendingScans(queueRef.current.waiting + (queueRef.current.current ? 1 : 0));
  };

  const addRejection = (barcode: string, message: string) => {
    rejectionKey.current += 1;
    const entry = { key: rejectionKey.current, barcode, message };
    setRejected((prev) => [entry, ...prev].slice(0, MAX_REJECTIONS_SHOWN));
  };

  /** Server answers are authoritative: update every row that is in the batch from the per-barcode results. */
  const applyServerStatuses = (response: BulkValidateResponse): ScanItem[] => {
    const byBarcode = new Map(response.barcodes.map((b) => [b.barcode, b] as const));
    const next = itemsRef.current.map((it) => {
      const check = byBarcode.get(it.barcode);
      if (!check) return it;
      return check.valid ? { barcode: it.barcode, valid: true } : { barcode: it.barcode, valid: false, message: barcodeMessage(check) };
    });
    commitItems(next);
    return next;
  };

  // ------------------------------------------------------------------ the single-flight request loop
  const processScan = async (barcode: string) => {
    const epoch = epochRef.current;
    const { companyId: cId, hcfId: hId } = ctxRef.current;
    const current = itemsRef.current.map((i) => i.barcode);
    try {
      const response = await bulkCollectionService.validate({ companyId: cId, hcfId: hId, barcodes: [...current, barcode] });
      if (epoch !== epochRef.current || !mountedRef.current) return; // the batch was reset while we waited
      const updated = applyServerStatuses(response);
      const check = response.barcodes.find((b) => b.barcode === barcode);
      if (check && check.valid) {
        commitItems([...updated, { barcode, valid: true }]);
      } else {
        addRejection(barcode, barcodeMessage(check || {}));
      }
      setColour(itemsRef.current.length ? response.wasteColor : null);
      if (checkWeightText(totalRef.current).state === 'ok') dirtyRef.current = true; // the split depends on the number of barcodes
    } catch (err) {
      if (epoch !== epochRef.current || !mountedRef.current) return;
      addRejection(barcode, `${describeBulkError(err, 'validate')} The barcode was not added: scan it again.`);
    }
  };

  const runPreview = async () => {
    const epoch = epochRef.current;
    const barcodes = itemsRef.current.map((i) => i.barcode);
    if (barcodes.length === 0) {
      setPreview(null);
      setColour(null);
      return;
    }
    const w = checkWeightText(totalRef.current);
    const signature = `${barcodes.join(',')}|${w.state === 'ok' ? w.text : ''}`;
    if (mountedRef.current) setPreviewing(true);
    try {
      const response = await bulkCollectionService.validate({
        companyId: ctxRef.current.companyId,
        hcfId: ctxRef.current.hcfId,
        barcodes,
        ...(w.state === 'ok' ? { totalWeightKg: w.text } : {}),
      });
      if (epoch !== epochRef.current || !mountedRef.current) return;
      applyServerStatuses(response);
      setColour(response.wasteColor);
      setPreview({ signature, response });
    } catch (err) {
      if (epoch !== epochRef.current || !mountedRef.current) return;
      setPreview({ signature, error: describeBulkError(err, 'validate') });
    } finally {
      if (mountedRef.current && epoch === epochRef.current) setPreviewing(false);
    }
  };

  const pump = useCallback(async () => {
    if (runningRef.current) return; // one request at a time: scans can never overlap
    runningRef.current = true;
    try {
      for (;;) {
        const next = queueRef.current.take();
        if (next) {
          syncPending();
          try {
            await processScan(next);
          } finally {
            queueRef.current.done();
            syncPending();
          }
          continue;
        }
        if (dirtyRef.current) {
          dirtyRef.current = false;
          await runPreview();
          continue;
        }
        break;
      }
    } finally {
      runningRef.current = false;
      if (mountedRef.current) scanInputRef.current?.focus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const requestPreview = () => {
    dirtyRef.current = true;
    void pump();
  };

  // ------------------------------------------------------------------ batch reset
  const resetBatch = (reason?: string) => {
    epochRef.current += 1;
    queueRef.current.reset();
    dirtyRef.current = false;
    commitItems([]);
    setRejected([]);
    setColour(null);
    setPreview(null);
    setPreviewing(false);
    setPendingScans(0);
    setSaveError(null);
    setScanNote(reason || '');
  };

  const handleCompanyChange = (id: string) => {
    if (id === companyId) return;
    const had = itemsRef.current.length > 0;
    setCompanyId(id);
    setHcfId('');
    setHcfs([]);
    ctxRef.current = { companyId: id, hcfId: '' };
    resetBatch(had ? 'The company changed, so the scanned barcodes were cleared.' : '');
  };

  const handleHcfChange = (id: string) => {
    if (id === hcfId) return;
    const had = itemsRef.current.length > 0;
    setHcfId(id);
    ctxRef.current = { companyId, hcfId: id };
    resetBatch(had ? 'The HCF changed, so the scanned barcodes were cleared.' : '');
  };

  useEffect(() => {
    ctxRef.current = { companyId, hcfId };
  }, [companyId, hcfId]);

  // the scan field is ready as soon as the batch details are complete
  useEffect(() => {
    if (detailsReady) scanInputRef.current?.focus();
  }, [detailsReady]);

  // HCFs of the selected company (one request per company change)
  useEffect(() => {
    if (!companyId) return;
    let cancelled = false;
    setHcfsLoading(true);
    hcfService
      .getAllHcfs(companyId, true)
      .then((list) => {
        if (!cancelled) setHcfs(list.filter((h) => h.companyId === companyId));
      })
      .catch((err) => {
        if (!cancelled) {
          setHcfs([]);
          toast.error(err instanceof Error ? err.message : 'Failed to load HCFs');
        }
      })
      .finally(() => {
        if (!cancelled) setHcfsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [companyId]);

  // ------------------------------------------------------------------ scanning input
  const submitScan = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!detailsReady || result) return;
    const raw = scanText;
    setScanText(''); // cleared at once: a scanner sends the next barcode straight away
    const outcome = queueRef.current.enqueue(raw, itemsRef.current.map((i) => i.barcode));
    switch (outcome) {
      case 'empty':
        return;
      case 'duplicate-in-batch':
        setScanNote('That barcode is already in this batch.');
        addRejection(raw.trim(), 'Already scanned in this batch.');
        return;
      case 'duplicate-pending':
        return; // the same barcode is already being checked (repeated scanner Enter)
      case 'limit-reached':
        setScanNote(`A batch can contain at most ${MAX_BULK_BARCODES} barcodes.`);
        return;
      default:
        setScanNote('');
        syncPending();
        void pump();
    }
  };

  const removeItem = (barcode: string) => {
    if (saving) return;
    commitItems(itemsRef.current.filter((i) => i.barcode !== barcode));
    setSaveError(null);
    if (itemsRef.current.length === 0) {
      setColour(null);
      setPreview(null);
    } else if (checkWeightText(totalRef.current).state === 'ok') {
      requestPreview();
    }
    scanInputRef.current?.focus();
  };

  // ------------------------------------------------------------------ total weight
  const handleTotalChange = (text: string) => {
    setTotalText(text);
    totalRef.current = text;
    setSaveError(null);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    const w = checkWeightText(text);
    if (w.state !== 'ok') {
      setPreview(null); // never preview (or round) something that is not a valid weight
      return;
    }
    debounceRef.current = setTimeout(() => {
      if (itemsRef.current.length > 0) requestPreview();
    }, 350);
  };

  // ------------------------------------------------------------------ derived state for the screen
  const barcodes = items.map((i) => i.barcode);
  const currentSignature = `${barcodes.join(',')}|${weight.state === 'ok' ? weight.text : ''}`;
  const currentPreview = preview && preview.signature === currentSignature ? preview : null;
  const allocations = currentPreview?.response?.allocations ?? null;
  const allocatedTotal = allocations ? sumKg(allocations.map((a) => a.weightKg)) : null;
  const totalsMatch =
    !!allocations && allocatedTotal !== null && weight.state === 'ok' && kgToCents(allocatedTotal) === weight.cents && allocations.length === barcodes.length;
  const weightProblem =
    weight.state === 'invalid'
      ? weight.message
      : currentPreview?.response?.weightError
        ? currentPreview.response.weightError.message
        : currentPreview?.error || '';
  const allValid = items.length > 0 && items.every((i) => i.valid);
  const validating = pendingScans > 0 || previewing;
  const canSave =
    detailsReady &&
    allValid &&
    weight.state === 'ok' &&
    !!currentPreview?.response?.canSave &&
    totalsMatch &&
    !validating &&
    !saving &&
    !result;
  const atLimit = items.length >= MAX_BULK_BARCODES;

  // ------------------------------------------------------------------ save
  const handleConfirmSave = async () => {
    if (savingRef.current || !canSave || weight.state !== 'ok') return; // double-click and stale-button guard
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      const response = await bulkCollectionService.create({
        companyId,
        hcfId,
        collectionDate,
        barcodes: itemsRef.current.map((i) => i.barcode), // scan order
        totalWeightKg: weight.text, // text, exactly as typed: the server calculates the split
      });
      if (!mountedRef.current) return;
      setResult(response);
      setConfirmOpen(false);
      toast.success(`Bulk collection ${response.batchReference} saved`);
      try {
        if (onSaved) await onSaved(response);
      } catch {
        // the list refresh is the page's job; a failure there must not hide the saved batch
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setConfirmOpen(false);
      const message = describeBulkError(err, 'save');
      setSaveError(message); // the batch stays exactly as it was: the operator can fix it and retry
      toast.error(message);
      const code = err instanceof BulkApiError ? err.code : null;
      if (shouldRecheckBarcodes(code)) {
        requestPreview(); // find out which barcode changed and mark it in the table
      }
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  const requestClose = () => {
    if (saving) return;
    if (!result && items.length > 0) {
      setDiscardOpen(true);
      return;
    }
    onExit();
  };

  // ------------------------------------------------------------------ render
  const colourClass = colour ? colour.toLowerCase() : '';

  return (
    <div className="bk-workflow" data-testid="bulk-workflow">
      <div className="bk-page-card">
        {result ? (
          <div className="bk-body" data-testid="bulk-success">
            <div className="bk-success-banner">
              <strong>Bulk collection saved</strong>
              <span>All records were saved as Pending.</span>
            </div>
            <dl className="bk-summary">
              <div><dt>Batch reference</dt><dd data-testid="bulk-result-reference">{result.batchReference}</dd></div>
              <div><dt>Barcodes</dt><dd data-testid="bulk-result-count">{result.barcodeCount}</dd></div>
              <div><dt>Total weight</dt><dd data-testid="bulk-result-total">{formatKg(result.totalWeightKg)} KG</dd></div>
              <div><dt>Collection date</dt><dd>{result.collectionDate}</dd></div>
              <div><dt>Colour</dt><dd>{result.wasteColor}</dd></div>
            </dl>
            <div className="bk-table-wrap">
              <table className="bk-table">
                <thead><tr><th>#</th><th>Barcode</th><th className="bk-num">Weight (KG)</th><th>Status</th></tr></thead>
                <tbody>
                  {result.records.map((r, i) => (
                    <tr key={r.id}>
                      <td>{i + 1}</td>
                      <td className="bk-mono">{r.barcode}</td>
                      <td className="bk-num">{formatKg(r.weightKg)}</td>
                      <td><span className="bk-pill bk-pill--pending">{r.status}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="bk-footer">
              <button type="button" className="bk-btn bk-btn--secondary" onClick={onExit} data-testid="bulk-done">Back to Bulk Collection</button>
              <button type="button" className="bk-btn bk-btn--secondary" onClick={onCreateAnother} data-testid="bulk-create-another">Create another batch</button>
              <button type="button" className="bk-btn bk-btn--primary" onClick={() => onViewBatch(result.batchId)} data-testid="bulk-view-batch">View batch</button>
            </div>
          </div>
        ) : (
          <>
            <div className="bk-body">
              {/* ---- Step 1: batch details */}
              <section className="bk-section">
                <h3 className="bk-section-title">1. Batch details</h3>
                <div className="bk-grid">
                  <label className="bk-field">
                    <span className="bk-label">Company <em>*</em></span>
                    <select value={companyId} onChange={(e) => handleCompanyChange(e.target.value)} disabled={saving} data-testid="bulk-company">
                      <option value="">Select company</option>
                      {companies.map((c) => (
                        <option key={c.id} value={c.id}>{companyOptionLabel(c)}</option>
                      ))}
                    </select>
                  </label>
                  <label className="bk-field">
                    <span className="bk-label">HCF <em>*</em></span>
                    <select value={hcfId} onChange={(e) => handleHcfChange(e.target.value)} disabled={!companyId || hcfsLoading || saving} data-testid="bulk-hcf">
                      <option value="">{!companyId ? 'Select a company first' : hcfsLoading ? 'Loading HCFs...' : 'Select HCF'}</option>
                      {filteredHcfs.map((h) => (
                        <option key={h.id} value={h.id}>{h.hcfCode} - {h.hcfName}</option>
                      ))}
                    </select>
                  </label>
                  <label className="bk-field">
                    <span className="bk-label">Collection date <em>*</em></span>
                    <input type="date" value={collectionDate} onChange={(e) => setCollectionDate(e.target.value)} disabled={saving} data-testid="bulk-date" />
                    {!dateValid && <span className="bk-error">Enter a valid date.</span>}
                  </label>
                </div>
              </section>

              {/* ---- Step 2: scanning */}
              <section className="bk-section">
                <h3 className="bk-section-title">2. Scan barcodes</h3>
                <form className="bk-scan-row" onSubmit={submitScan}>
                  <input
                    ref={scanInputRef}
                    type="text"
                    className="bk-scan-input"
                    value={scanText}
                    onChange={(e) => setScanText(e.target.value)}
                    placeholder={detailsReady ? 'Scan or enter barcode...' : 'Select company, HCF and date first'}
                    disabled={!detailsReady || atLimit || saving}
                    autoFocus
                    autoComplete="off"
                    inputMode="text"
                    data-testid="bulk-scan-input"
                  />
                  <button type="submit" className="bk-btn bk-btn--secondary" disabled={!detailsReady || atLimit || saving || !scanText.trim()} data-testid="bulk-add">
                    Add
                  </button>
                </form>
                <div className="bk-status-row">
                  <span className="bk-count" data-testid="bulk-count">Scanned: {items.length} / {MAX_BULK_BARCODES}</span>
                  {colour && (
                    <span className="bk-colour" data-testid="bulk-colour">
                      Batch colour: <span className={`bk-swatch bk-swatch--${colourClass}`} /> {colour}
                    </span>
                  )}
                  {pendingScans > 0 && <span className="bk-checking" data-testid="bulk-checking">Checking {pendingScans} barcode{pendingScans > 1 ? 's' : ''}...</span>}
                  {atLimit && <span className="bk-note">Maximum of {MAX_BULK_BARCODES} barcodes reached.</span>}
                </div>
                {scanNote && <div className="bk-note" role="status" data-testid="bulk-note">{scanNote}</div>}

                <div className="bk-table-wrap">
                  <table className="bk-table bk-items" data-testid="bulk-items">
                    <thead>
                      <tr><th>#</th><th>Barcode</th><th>Colour</th><th>HCF</th><th>Company</th><th>Validation</th><th aria-label="Remove" /></tr>
                    </thead>
                    <tbody>
                      {items.length === 0 ? (
                        <tr><td colSpan={7} className="bk-empty">No barcodes scanned yet.</td></tr>
                      ) : (
                        items.map((it, i) => (
                          <tr key={it.barcode} className={it.valid ? '' : 'bk-row--bad'}>
                            <td>{i + 1}</td>
                            <td className="bk-mono">{it.barcode}</td>
                            <td>{colour ? <><span className={`bk-swatch bk-swatch--${colourClass}`} /> {colour}</> : '-'}</td>
                            <td>{hcf ? `${hcf.hcfCode}` : '-'}</td>
                            <td>{company ? company.companyName : '-'}</td>
                            <td>{it.valid ? <span className="bk-ok">Valid</span> : <span className="bk-error">{it.message || 'Not valid'}</span>}</td>
                            <td>
                              <button type="button" className="bk-remove" onClick={() => removeItem(it.barcode)} aria-label={`Remove ${it.barcode}`} disabled={saving}>&times;</button>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                {rejected.length > 0 && (
                  <div className="bk-rejected" data-testid="bulk-rejected">
                    <div className="bk-rejected-head">
                      <strong>Not added ({rejected.length})</strong>
                      <button type="button" className="bk-link" onClick={() => setRejected([])}>Clear</button>
                    </div>
                    <ul>
                      {rejected.map((r) => (
                        <li key={r.key}><span className="bk-mono">{r.barcode}</span> <span className="bk-error">{r.message}</span></li>
                      ))}
                    </ul>
                  </div>
                )}
              </section>

              {/* ---- Step 3: total weight and preview */}
              <section className="bk-section">
                <h3 className="bk-section-title">3. Total weight</h3>
                <label className="bk-field bk-field--weight">
                  <span className="bk-label">Total Waste Weight (KG)</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={totalText}
                    onChange={(e) => handleTotalChange(e.target.value)}
                    placeholder={items.length ? 'e.g. 1.20' : 'Scan a barcode first'}
                    disabled={items.length === 0 || saving}
                    autoComplete="off"
                    data-testid="bulk-total"
                  />
                </label>
                {weightProblem && <div className="bk-error bk-weight-error" role="alert" data-testid="bulk-weight-error">{weightProblem}</div>}
                {previewing && weight.state === 'ok' && <div className="bk-note">Calculating...</div>}

                {allocations && currentPreview?.response && (
                  <div className="bk-table-wrap" data-testid="bulk-preview">
                    <table className="bk-table">
                      <thead><tr><th>#</th><th>Barcode</th><th className="bk-num">Allocated Weight (KG)</th></tr></thead>
                      <tbody>
                        {allocations.map((a, i) => (
                          <tr key={a.barcode}>
                            <td>{i + 1}</td>
                            <td className="bk-mono">{a.barcode}</td>
                            <td className="bk-num" data-testid="bulk-alloc">{formatKg(a.weightKg)}</td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot>
                        <tr>
                          <td colSpan={2}><strong>Allocated total</strong></td>
                          <td className="bk-num"><strong data-testid="bulk-alloc-total">{allocatedTotal ?? '-'}</strong></td>
                        </tr>
                        <tr>
                          <td colSpan={2}>Entered total</td>
                          <td className="bk-num" data-testid="bulk-entered-total">{formatKg(currentPreview.response.totalWeightKg)}</td>
                        </tr>
                      </tfoot>
                    </table>
                    <div className={totalsMatch ? 'bk-ok' : 'bk-error'} data-testid="bulk-totals-check">
                      {totalsMatch ? 'The allocated weights add up exactly to the total.' : 'The allocated weights do not add up to the total. The batch cannot be saved.'}
                    </div>
                  </div>
                )}
              </section>

              {saveError && (
                <div className="bk-error-banner" role="alert" data-testid="bulk-save-error">{saveError}</div>
              )}
            </div>

            <div className="bk-footer">
              <button type="button" className="bk-btn bk-btn--secondary" onClick={requestClose} disabled={saving} data-testid="bulk-cancel">Cancel</button>
              <button type="button" className="bk-btn bk-btn--primary" onClick={() => setConfirmOpen(true)} disabled={!canSave} data-testid="bulk-save">
                {saving ? 'Saving...' : 'Save Bulk Collection'}
              </button>
            </div>
          </>
        )}

        {/* ---- confirmation summary */}
        {confirmOpen && weight.state === 'ok' && (
          <div className="bk-confirm-overlay" data-testid="bulk-confirm">
            <div className="bk-confirm">
              <h3>Confirm Bulk Collection</h3>
              <dl className="bk-summary">
                <div><dt>Company</dt><dd>{company?.companyName}</dd></div>
                <div><dt>HCF</dt><dd>{hcf ? `${hcf.hcfCode} - ${hcf.hcfName}` : ''}</dd></div>
                <div><dt>Collection date</dt><dd>{collectionDate}</dd></div>
                <div><dt>Colour</dt><dd>{colour}</dd></div>
                <div><dt>Barcodes</dt><dd>{items.length}</dd></div>
                <div><dt>Total weight</dt><dd>{formatKg(weight.text)} KG</dd></div>
              </dl>
              <p className="bk-note">The records are saved as Pending. A collected barcode can never be used again.</p>
              <div className="bk-footer bk-footer--tight">
                <button type="button" className="bk-btn bk-btn--secondary" onClick={() => setConfirmOpen(false)} disabled={saving}>Back</button>
                <button type="button" className="bk-btn bk-btn--primary" onClick={handleConfirmSave} disabled={saving} data-testid="bulk-confirm-save">
                  {saving ? 'Saving...' : 'Confirm and Save'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ---- discard confirmation */}
        {discardOpen && (
          <div className="bk-confirm-overlay" data-testid="bulk-discard">
            <div className="bk-confirm">
              <h3>Discard this batch?</h3>
              <p>{items.length} scanned barcode{items.length > 1 ? 's' : ''} will be lost. Nothing has been saved.</p>
              <div className="bk-footer bk-footer--tight">
                <button type="button" className="bk-btn bk-btn--secondary" onClick={() => setDiscardOpen(false)}>Keep scanning</button>
                <button type="button" className="bk-btn bk-btn--danger" onClick={onExit} data-testid="bulk-discard-confirm">Discard</button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default BulkCollectionWorkflow;
