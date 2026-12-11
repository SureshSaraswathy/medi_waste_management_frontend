/**
 * Text shown for a company in a dropdown: "Name (CODE)". Company names are not unique in the data (two companies can share a
 * name) but the company code is, so the code is what tells such entries apart.
 */
export function companyOptionLabel(company: { companyName: string; companyCode?: string | null }): string {
  const code = (company.companyCode || '').trim();
  return code ? `${company.companyName} (${code})` : company.companyName;
}
