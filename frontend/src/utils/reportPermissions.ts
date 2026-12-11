import { routeCode } from './entitlements';

/**
 * Role permission the BACKEND requires for the data of a report, keyed by the report's entitlement code (the same code the route
 * map in routeEntitlements.generated.ts uses, so every alias path of a report shares one entry). The values come from the endpoint
 * mapping in the entitlement seed (migrations/entitlements_002_catalogue_seed.sql, column permission_code):
 *   - reports with their own API rows: /reports/invoices -> INVOICE_VIEW, /reports/route-trip -> WASTE_COLLECTION_VIEW, ...
 *   - Bulk ZIP Download Report: its page calls GET /invoices/pdf/bulk-downloads, which requires INVOICE_VIEW.
 * A report that is NOT listed has no single known permission and is left exactly as before (the backend still decides).
 *
 * This only decides what the UI shows (hub card) and which URL opens; it never grants anything. The backend keeps enforcing.
 */
const REPORT_PERMISSION_BY_CODE: Readonly<Record<string, string>> = {
  'REPORTS.FINANCE_BILLING.INVOICE_REPORT': 'INVOICE_VIEW',
  'REPORTS.FINANCE_BILLING.HCF_LEDGER_STATEMENT': 'INVOICE_VIEW',
  'REPORTS.FINANCE_BILLING.BULK_ZIP_REPORT': 'INVOICE_VIEW',
  'REPORTS.FINANCE_BILLING.COST_ANALYSIS_REPORT': 'WASTE_COLLECTION_VIEW',
  'REPORTS.OPERATIONS_LOGISTICS.ROUTE_TRIP_REPORT': 'WASTE_COLLECTION_VIEW',
  'REPORTS.OPERATIONS_LOGISTICS.MISSED_ROUTE_REPORT': 'WASTE_COLLECTION_VIEW',
  'REPORTS.OPERATIONS_LOGISTICS.HCF_COLLECTION_HISTORY': 'WASTE_COLLECTION_VIEW',
  'REPORTS.OPERATIONS_LOGISTICS.COLLECTION_SUMMARY': 'WASTE_COLLECTION_VIEW',
  'REPORTS.COMPLIANCE_REPORTS.OPERATOR_PCB_REPORT': 'WASTE_COLLECTION_VIEW',
  'REPORTS.COMPLIANCE_REPORTS.PCB_COMPLIANCE_REPORT': 'WASTE_COLLECTION_VIEW',
};

/** The role permission a report path needs, or null when it is not a report with a known permission. */
export function reportPermissionFor(path: string): string | null {
  const code = routeCode(path);
  return (code && REPORT_PERMISSION_BY_CODE[code]) || null;
}

/** Same matching rule as hasPermission (FEATURE_ACTION and FEATURE.ACTION are the same permission; '*' is everything). */
const holds = (permissions: string[], required: string): boolean => {
  if (permissions.includes('*')) return true;
  const variants = new Set<string>([required, required.replace(/\./g, '_'), required.replace(/_/g, '.')]);
  return [...variants].some((v) => permissions.includes(v));
};

/** False only when the path is a report whose permission is known and the user does not hold it. */
export function canOpenReportPath(permissions: string[] | null | undefined, path: string): boolean {
  const required = reportPermissionFor(path);
  if (!required) return true;
  return holds(Array.isArray(permissions) ? permissions : [], required);
}
