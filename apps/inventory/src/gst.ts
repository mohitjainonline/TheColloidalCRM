/**
 * GST helpers. Legal thresholds/rates are NOT hard-coded here: rates come from product.tax_rate,
 * and e-invoicing / e-way bill applicability must be verified against current rules before launch.
 */
export const stateCodeFromGstin = (gstin?: string | null): string | null =>
  gstin && /^\d{2}[A-Z0-9]{13}$/.test(gstin.trim().toUpperCase()) ? gstin.trim().slice(0, 2) : null;

/** Intra-state supply => CGST + SGST (half each); inter-state => IGST. Rounding remainder goes to SGST so parts always sum to the tax. */
export function splitTax(tax: bigint, intraState: boolean): { cgst: bigint; sgst: bigint; igst: bigint } {
  if (!intraState) return { cgst: 0n, sgst: 0n, igst: tax };
  const cgst = tax / 2n;
  return { cgst, sgst: tax - cgst, igst: 0n };
}
