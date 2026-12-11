import { useMemo, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { HcfResponse } from '../../services/hcfService';
import { CompanyResponse } from '../../services/companyService';
import {
  barcodeLabelService,
  BagCheckResponse,
  BarcodeLabelResponse,
} from '../../services/barcodeLabelService';
import './generateBagModal.css';
import { companyOptionLabel } from '../../utils/companyLabel';

type ColorBlock = 'Yellow' | 'Red' | 'White' | 'Blue';
type BarcodeType = 'Barcode' | 'QR Code';

// Same limits the backend enforces (the backend is authoritative; these only give instant feedback).
const MAX_BAG_RANGE = 100;
const MAX_SEQUENCE_NUMBER = 2147483647;
const BARCODE_WIDTH = 13;

const ROLE_LABEL = { START: 'start barcode', END: 'end barcode', INTERMEDIATE: 'inside the range' } as const;

const COLORS: { value: ColorBlock; label: string; hex: string }[] = [
  { value: 'White', label: 'WHITE', hex: '#FFFFFF' },
  { value: 'Red', label: 'RED', hex: '#FF0000' },
  { value: 'Yellow', label: 'YELLOW', hex: '#FFFF00' },
  { value: 'Blue', label: 'BLUE', hex: '#0000FF' },
];

interface GenerateBagModalProps {
  companies: CompanyResponse[];
  hcfs: HcfResponse[];
  onClose: () => void;
  /** Called after the backend saved the range. The page shows the existing preview / print modal. */
  onGenerated: (labels: BarcodeLabelResponse[], hcf: HcfResponse, company: CompanyResponse) => void | Promise<void>;
}

/** Instant client-side check of the typed or scanned pair. Returns an error text, or the parsed range. */
function parseRange(startRaw: string, endRaw: string): { error: string } | { start: number; end: number; count: number } {
  const start = startRaw.trim();
  const end = endRaw.trim();
  if (!start || !end) return { error: '' }; // nothing to report yet
  for (const [label, text] of [['Start', start], ['End', end]] as const) {
    if (!/^\d+$/.test(text)) return { error: `${label} barcode must contain digits only.` };
    if (text.length > BARCODE_WIDTH) return { error: `${label} barcode cannot be longer than ${BARCODE_WIDTH} digits.` };
    const value = Number(text);
    if (value < 1) return { error: `${label} barcode must be greater than zero.` };
    if (value > MAX_SEQUENCE_NUMBER) return { error: `${label} barcode is too large.` };
  }
  const s = Number(start);
  const e = Number(end);
  if (e < s) return { error: 'End barcode must be greater than or equal to the start barcode.' };
  const count = e - s + 1;
  if (count > MAX_BAG_RANGE) return { error: `A maximum of ${MAX_BAG_RANGE} barcodes can be generated at a time (requested ${count}).` };
  return { start: s, end: e, count };
}

const GenerateBagModal = ({ companies, hcfs, onClose, onGenerated }: GenerateBagModalProps) => {
  const [companyId, setCompanyId] = useState('');
  const [hcfId, setHcfId] = useState('');
  const [startBarcode, setStartBarcode] = useState('');
  const [endBarcode, setEndBarcode] = useState('');
  const [barcodeType, setBarcodeType] = useState<BarcodeType>('Barcode');
  const [colorBlock, setColorBlock] = useState<ColorBlock>('White');

  const [checking, setChecking] = useState(false);
  const [generating, setGenerating] = useState(false);
  // The result of the last availability check, tied to the exact inputs it was run for.
  const [checkResult, setCheckResult] = useState<{ signature: string; data: BagCheckResponse } | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const endInputRef = useRef<HTMLInputElement>(null);

  const filteredHcfs = useMemo(() => (companyId ? hcfs.filter((h) => h.companyId === companyId) : []), [companyId, hcfs]);
  const parsed = parseRange(startBarcode, endBarcode);
  const rangeError = 'error' in parsed ? parsed.error : '';
  const range = 'error' in parsed ? null : parsed;

  const signature = `${companyId}|${hcfId}|${startBarcode.trim()}|${endBarcode.trim()}|${barcodeType}|${colorBlock}`;
  // Any change after a check makes the result stale: Generate Bag stays disabled until the check is repeated.
  const currentCheck = checkResult && checkResult.signature === signature ? checkResult.data : null;
  const canValidate = !!companyId && !!hcfId && !!range && !checking && !generating;
  const canGenerate = canValidate && !!currentCheck && currentCheck.available;

  const previewValue = (range ? range.start : startBarcode.trim() && /^\d+$/.test(startBarcode.trim()) ? Number(startBarcode.trim()) : 0)
    .toString()
    .padStart(BARCODE_WIDTH, '0');
  const swatch = COLORS.find((c) => c.value === colorBlock)!;

  const request = () => ({
    companyId,
    hcfId,
    startBarcode: startBarcode.trim(),
    endBarcode: endBarcode.trim(),
    barcodeType,
    colorBlock,
  });

  const runCheck = async (): Promise<BagCheckResponse | null> => {
    setErrorText(null);
    setChecking(true);
    try {
      const data = await barcodeLabelService.checkBagRange(request());
      setCheckResult({ signature, data });
      return data;
    } catch (err) {
      setCheckResult(null);
      setErrorText(err instanceof Error ? err.message : 'Failed to validate the barcode range');
      return null;
    } finally {
      setChecking(false);
    }
  };

  const handleGenerate = async () => {
    if (!canGenerate) return;
    const hcf = filteredHcfs.find((h) => h.id === hcfId);
    const company = companies.find((c) => c.id === companyId);
    if (!hcf || !company) {
      setErrorText('Invalid company or HCF selection.');
      return;
    }
    setErrorText(null);
    setGenerating(true);
    try {
      // The backend checks the whole range again inside a locked transaction; the check above is only for the user.
      const labels = await barcodeLabelService.generateBag(request());
      await onGenerated(labels, hcf, company);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to generate bag barcodes';
      setErrorText(message);
      toast.error(`Error: ${message}`, { duration: 5000 });
      // Someone else may have created barcodes in the range: refresh the availability panel,
      // then keep the reason generation was stopped visible (the refresh clears the message).
      await runCheck();
      setErrorText(message);
    } finally {
      setGenerating(false);
    }
  };

  // A scanner types the code and presses Enter: Enter in Start moves to End, Enter in End validates. Never submits the form.
  const onStartKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      endInputRef.current?.focus();
    }
  };
  const onEndKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (canValidate) void runCheck();
    }
  };

  return (
    <div className="modal-overlay bg-generate-modal-overlay" onClick={onClose}>
      <div className="modal-content bg-generate-modal" onClick={(e) => e.stopPropagation()}>
        <div className="bg-generate-modal-header">
          <div className="bg-generate-modal-titlewrap">
            <div className="bg-generate-icon" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M6 7h12l1 13H5L6 7z"></path>
                <path d="M9 7a3 3 0 0 1 6 0"></path>
              </svg>
            </div>
            <div>
              <h2 className="bg-generate-modal-title">Generate Bag</h2>
              <p className="bg-generate-modal-subtitle">Create labels for a scanned or entered barcode range</p>
            </div>
          </div>
          <button className="bg-generate-close" onClick={onClose} aria-label="Close" type="button">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </div>

        <form className="bg-generate-form" onSubmit={(e) => { e.preventDefault(); void handleGenerate(); }}>
          <div className="bg-generate-form-section">
            <label className="bg-generate-form-label">
              LABEL TYPE <span className="bg-required">*</span>
            </label>
            <div className="bg-label-type-options">
              {(['Barcode', 'QR Code'] as BarcodeType[]).map((t) => (
                <button
                  key={t}
                  type="button"
                  className={`bg-label-type-btn ${barcodeType === t ? 'bg-label-type-btn--active' : ''}`}
                  onClick={() => setBarcodeType(t)}
                >
                  {t}
                </button>
              ))}
            </div>
          </div>

          <div className="bg-generate-form-section">
            <div className="bg-generate-form-grid">
              <div className="bg-generate-form-group">
                <label className="bg-generate-form-label">
                  COMPANY <span className="bg-required">*</span>
                </label>
                <select
                  value={companyId}
                  onChange={(e) => { setCompanyId(e.target.value); setHcfId(''); }}
                  className="bg-generate-select"
                >
                  <option value="">Select Company</option>
                  {companies.map((c) => (
                    <option key={c.id} value={c.id}>{companyOptionLabel(c)}</option>
                  ))}
                </select>
              </div>
              <div className="bg-generate-form-group">
                <label className="bg-generate-form-label">
                  HCF NAME <span className="bg-required">*</span>
                </label>
                <select
                  value={hcfId}
                  onChange={(e) => setHcfId(e.target.value)}
                  disabled={!companyId}
                  className="bg-generate-select"
                >
                  <option value="">Select HCF</option>
                  {filteredHcfs.map((h) => (
                    <option key={h.id} value={h.id}>{h.hcfName}</option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          <div className="bg-generate-form-section">
            <div className="bg-generate-form-grid">
              <div className="bg-generate-form-group">
                <label className="bg-generate-form-label">
                  START SEQUENCE BARCODE <span className="bg-required">*</span>
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  autoFocus
                  value={startBarcode}
                  onChange={(e) => setStartBarcode(e.target.value)}
                  onKeyDown={onStartKeyDown}
                  placeholder="Scan or type start barcode"
                  className="bg-generate-input"
                />
              </div>
              <div className="bg-generate-form-group">
                <label className="bg-generate-form-label">
                  END SEQUENCE BARCODE <span className="bg-required">*</span>
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  ref={endInputRef}
                  value={endBarcode}
                  onChange={(e) => setEndBarcode(e.target.value)}
                  onKeyDown={onEndKeyDown}
                  placeholder="Scan or type end barcode"
                  className="bg-generate-input"
                />
              </div>
            </div>
            {rangeError ? (
              <div className="gbag-field-error">{rangeError}</div>
            ) : (
              <div className="gbag-help-text">Up to {MAX_BAG_RANGE} barcodes at a time. Press Enter after scanning.</div>
            )}
          </div>

          <div className="bg-generate-form-section">
            <label className="bg-generate-form-label">
              COLOR BLOCK <span className="bg-required">*</span>
            </label>
            <div className="bg-color-block-options">
              {COLORS.map((c) => (
                <button
                  key={c.value}
                  type="button"
                  className={`bg-color-block-btn ${colorBlock === c.value ? 'bg-color-block-btn--active' : ''}`}
                  onClick={() => setColorBlock(c.value)}
                >
                  <div
                    className="bg-color-block-swatch"
                    style={{ backgroundColor: c.hex, border: c.value === 'White' ? '1px solid #e2e8f0' : undefined }}
                  ></div>
                  <span>{c.label}</span>
                  <span className="bg-color-block-hex">{c.hex}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="bg-generate-form-section">
            <label className="bg-generate-form-label">PREVIEW</label>
            <div className="bg-preview-box">
              <div className="bg-preview-content">
                <div
                  className="bg-preview-color-swatch"
                  style={{ backgroundColor: swatch.hex, border: colorBlock === 'White' ? '1px solid #e2e8f0' : 'none' }}
                ></div>
                <div className="bg-preview-barcode-value">{previewValue}</div>
              </div>
              <div className="bg-preview-count">
                {range ? `${range.count} ${barcodeType} label(s) will be generated` : 'Enter the start and end barcodes'}
              </div>
            </div>
          </div>

          {/* Availability result */}
          {currentCheck && currentCheck.available && (
            <div className="gbag-status gbag-status--ok" role="status">
              All {currentCheck.count} barcode(s) from {currentCheck.startBarcode} to {currentCheck.endBarcode} are available.
              {currentCheck.aboveLastSequence && (
                <div className="gbag-status-note">
                  This range is above the last generated sequence ({currentCheck.lastSequence}). The next Generate Labels run
                  will continue after {currentCheck.endBarcode}.
                </div>
              )}
            </div>
          )}
          {currentCheck && !currentCheck.available && (
            <div className="gbag-status gbag-status--error" role="alert">
              <strong>
                {currentCheck.firstConflict
                  ? `Generation stopped: barcode ${currentCheck.firstConflict.barcodeValue} (${ROLE_LABEL[currentCheck.firstConflict.role]}) already exists.`
                  : 'Generation stopped: barcodes already exist.'}
              </strong>
              <div className="gbag-status-note">
                {currentCheck.duplicateCount} barcode(s) in this range already exist. Nothing will be saved.
              </div>
              <ul className="gbag-duplicate-list">
                {currentCheck.duplicates.map((d) => (
                  <li key={d.barcodeValue + d.sequenceNumber}>
                    <span className="gbag-duplicate-value">{d.barcodeValue}</span>
                    <span className="gbag-duplicate-meta">
                      {ROLE_LABEL[d.role]} · {d.isDeleted ? 'previously deleted' : d.status}
                    </span>
                  </li>
                ))}
              </ul>
              {currentCheck.duplicateCount > currentCheck.duplicates.length && (
                <div className="gbag-status-note">
                  Showing {currentCheck.duplicates.length} of {currentCheck.duplicateCount}.
                </div>
              )}
            </div>
          )}
          {errorText && !(currentCheck && !currentCheck.available) && (
            <div className="gbag-status gbag-status--error" role="alert">{errorText}</div>
          )}

          <div className="bg-generate-modal-footer">
            <button type="button" className="bg-generate-btn bg-generate-btn--cancel" onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="bg-generate-btn bg-generate-btn--cancel gbag-validate-btn"
              disabled={!canValidate}
              onClick={() => void runCheck()}
            >
              {checking ? 'Validating...' : 'Validate Availability'}
            </button>
            <button
              type="submit"
              className="bg-generate-btn bg-generate-btn--primary gbag-generate-btn"
              disabled={!canGenerate || generating}
              title={!currentCheck ? 'Validate availability first' : undefined}
            >
              {generating ? 'Generating...' : 'Generate Bag'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default GenerateBagModal;
