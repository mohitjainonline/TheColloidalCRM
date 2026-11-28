import PDFDocument from 'pdfkit';
import { appBySlug } from '../marketplace/registry.js';

/** Tax invoice for an app fee, rendered only from the stored invoice row (re-rendering always matches what was issued). */
export function renderSaasInvoicePdf(inv: Record<string, unknown>, sellerName: string): Promise<Buffer> {
  const s = (k: string) => (inv[k] === null || inv[k] === undefined ? '' : String(inv[k]));
  const day = (k: string) => (inv[k] ? new Date(inv[k] as string).toISOString().slice(0, 10) : '-');
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40, compress: false, info: { Title: `Invoice ${s('number')}` } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const L = 40, R = 555;
    doc.font('Helvetica-Bold').fontSize(16).text('TAX INVOICE', L, 40);
    doc.font('Helvetica').fontSize(10).text(`Invoice No: ${s('number')}`, 330, 40, { width: R - 330, align: 'right' }).text(`Date: ${day('issued_at')}`, 330, 54, { width: R - 330, align: 'right' });
    doc.font('Helvetica-Bold').text('Sold by', L, 90).font('Helvetica').text(sellerName);
    if (s('seller_gstin')) doc.text(`GSTIN: ${s('seller_gstin')}`);
    if (s('seller_state_code')) doc.text(`State code: ${s('seller_state_code')}`);
    doc.font('Helvetica-Bold').text('Billed to', 320, 90).font('Helvetica').text(s('buyer_name'), 320);
    if (s('buyer_gstin')) doc.text(`GSTIN: ${s('buyer_gstin')}`, 320);
    if (s('buyer_state_code')) doc.text(`State code (place of supply): ${s('buyer_state_code')}`, 320);
    const app = appBySlug(s('app_slug'));
    doc.moveDown(3).font('Helvetica-Bold').text(`${app?.name ?? s('app_slug')} app subscription`, L);
    doc.font('Helvetica').text(`Period: ${day('period_start')} to ${day('period_end')}`);
    doc.moveDown();
    const row = (label: string, v: string) => { const y = doc.y; doc.text(label, L, y).text(`Rs. ${v}`, 400, y, { width: R - 400, align: 'right' }); };
    row('Taxable value', s('taxable_amount'));
    if (Number(inv.igst) > 0) row('IGST 18%', s('igst')); else { row('CGST 9%', s('cgst')); row('SGST 9%', s('sgst')); }
    doc.font('Helvetica-Bold'); row('Total (paid)', s('amount'));
    doc.font('Helvetica').fontSize(8).moveDown(2).text(`Paid online. Payment reference: ${s('provider_payment_id')}`, L);
    doc.end();
  });
}
