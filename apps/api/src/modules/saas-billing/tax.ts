/**
 * GST on app fees. Prices in the registry exclude GST; customers are charged price + 18 % (the Razorpay plan amount).
 * Intra-state (same state code as the platform) = CGST + SGST, otherwise IGST. All maths in integer paise.
 * The SAC code and the rate must be confirmed by a CA before issuing invoices to paying customers.
 */
export const GST_PERCENT = 18;

export const priceWithGstPaise = (priceInr: number): number => Math.round((Math.round(priceInr * 100) * (100 + GST_PERCENT)) / 100);

/** Splits a GST-inclusive total into taxable value and tax parts that always add up to the total. */
export function splitInclusive(totalPaise: number, intraState: boolean): { taxable: number; cgst: number; sgst: number; igst: number } {
  const taxable = Math.round((totalPaise * 100) / (100 + GST_PERCENT));
  const tax = totalPaise - taxable;
  if (!intraState) return { taxable, cgst: 0, sgst: 0, igst: tax };
  const cgst = Math.floor(tax / 2);
  return { taxable, cgst, sgst: tax - cgst, igst: 0 };
}

export const rupees = (paise: number): string => (paise / 100).toFixed(2);

/** Indian financial year (April to March) of a moment, in IST: '2026-27'. */
export function financialYear(d: Date): string {
  const ist = new Date(d.getTime() + 330 * 60_000);
  const y = ist.getUTCMonth() >= 3 ? ist.getUTCFullYear() : ist.getUTCFullYear() - 1;
  return `${y}-${String((y + 1) % 100).padStart(2, '0')}`;
}

export const stateFromGstin = (gstin: string | null | undefined): string | null => (gstin && /^\d{2}/.test(gstin) ? gstin.slice(0, 2) : null);
