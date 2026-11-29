import PDFDocument from 'pdfkit';

/**
 * GST invoice PDF, rendered ONLY from the immutable invoice snapshot (seller/buyer snapshots, invoice lines, stored totals),
 * so a re-render always matches what was issued. Amounts are strings straight from the database (no recomputation).
 * Standard PDF fonts have no rupee glyph, so amounts are printed as "Rs.".
 */
interface InvoiceForPdf {
  invoice_no: string; status: string; issue_date: Date | string; due_date: Date | string | null; place_of_supply: string | null;
  taxable_value: string; cgst: string; sgst: string; igst: string; shipping_charge: string; total: string;
  seller_snapshot: { name?: string; gstin?: string | null; state?: string; address?: unknown } | null;
  buyer_snapshot: { name?: string; code?: string; gstin?: string | null; state?: string; phone?: string | null } | null;
  lines: { line_no: number; description: string; hsn_sac: string | null; qty: string; unit_price: string; taxable_value: string; tax_rate: string; cgst: string; sgst: string; igst: string; line_total: string }[];
}

const day = (d: Date | string | null) => (d ? (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10) : '-');
const num = (s: string, dp = 2) => Number(s).toFixed(dp);
const addressText = (a: unknown) => (a && typeof a === 'object' ? Object.values(a as Record<string, unknown>).filter((v) => typeof v === 'string' && v).join(', ') : '');

export function renderInvoicePdf(inv: InvoiceForPdf): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40, compress: false, info: { Title: `Invoice ${inv.invoice_no}` } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const seller = inv.seller_snapshot ?? {};
    const buyer = inv.buyer_snapshot ?? {};
    const L = 40, R = 555;

    doc.font('Helvetica-Bold').fontSize(16).text('TAX INVOICE', L, 40);
    doc.font('Helvetica').fontSize(10).text(`Invoice No: ${inv.invoice_no}`, 380, 40, { width: R - 380, align: 'right' })
      .text(`Date: ${day(inv.issue_date)}`, 380, 54, { width: R - 380, align: 'right' })
      .text(`Due: ${day(inv.due_date)}`, 380, 68, { width: R - 380, align: 'right' });

    doc.moveDown(1.5);
    const topY = 95;
    doc.font('Helvetica-Bold').fontSize(10).text('Sold by', L, topY).font('Helvetica').text(seller.name ?? '', L, topY + 14);
    if (seller.gstin) doc.text(`GSTIN: ${seller.gstin}`, L, doc.y);
    const addr = addressText(seller.address);
    if (addr) doc.text(addr, L, doc.y, { width: 240 });
    doc.font('Helvetica-Bold').text('Billed to', 310, topY).font('Helvetica').text(buyer.name ?? '', 310, topY + 14);
    if (buyer.gstin) doc.text(`GSTIN: ${buyer.gstin}`, 310, doc.y);
    doc.text(`Place of supply: ${inv.place_of_supply ?? '-'}`, 310, doc.y);

    // ---- line table
    const cols = [
      { h: '#', x: 40, w: 18 }, { h: 'Description', x: 58, w: 120 }, { h: 'HSN', x: 178, w: 42 }, { h: 'Qty', x: 220, w: 34 },
      { h: 'Rate', x: 254, w: 48 }, { h: 'Taxable', x: 302, w: 54 }, { h: 'GST%', x: 356, w: 34 },
      { h: 'CGST', x: 390, w: 40 }, { h: 'SGST', x: 430, w: 40 }, { h: 'IGST', x: 470, w: 40 }, { h: 'Total', x: 510, w: 45 }
    ];
    const header = (y: number) => {
      doc.rect(L, y - 3, R - L, 16).fill('#eeeeee').fillColor('black').font('Helvetica-Bold').fontSize(8);
      for (const c of cols) doc.text(c.h, c.x, y, { width: c.w, align: c.h === 'Description' || c.h === '#' || c.h === 'HSN' ? 'left' : 'right' });
      doc.font('Helvetica').fontSize(8);
      return y + 18;
    };
    let y = header(Math.max(doc.y + 20, 185));
    for (const l of inv.lines) {
      if (y > 740) { doc.addPage(); y = header(40); }
      const cells = [String(l.line_no), l.description, l.hsn_sac ?? '-', num(l.qty, 3).replace(/\.?0+$/, ''), num(l.unit_price), num(l.taxable_value), num(l.tax_rate, 1), num(l.cgst), num(l.sgst), num(l.igst), num(l.line_total)];
      const h = Math.max(12, doc.heightOfString(l.description, { width: cols[1]!.w }));
      cols.forEach((c, i) => doc.text(cells[i]!, c.x, y, { width: c.w, align: i <= 2 ? 'left' : 'right' }));
      y += h + 4;
    }

    // ---- totals
    if (y > 690) { doc.addPage(); y = 40; }
    y += 8;
    doc.moveTo(L, y).lineTo(R, y).stroke();
    y += 8;
    const row = (label: string, value: string, bold = false) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 11 : 9).text(label, 340, y, { width: 120 }).text(value, 460, y, { width: R - 460, align: 'right' });
      y += bold ? 18 : 14;
    };
    row('Taxable value', `Rs. ${num(inv.taxable_value)}`);
    if (Number(inv.cgst) > 0) row('CGST', `Rs. ${num(inv.cgst)}`);
    if (Number(inv.sgst) > 0) row('SGST', `Rs. ${num(inv.sgst)}`);
    if (Number(inv.igst) > 0) row('IGST', `Rs. ${num(inv.igst)}`);
    if (Number(inv.shipping_charge) > 0) row('Shipping', `Rs. ${num(inv.shipping_charge)}`);
    row('Total', `Rs. ${num(inv.total)}`, true);

    doc.font('Helvetica').fontSize(8).fillColor('#666666').text('This is a computer generated invoice.', L, 780, { width: R - L, align: 'center' });

    if (inv.status === 'void') {
      doc.save().rotate(-30, { origin: [300, 420] }).fillColor('#cc0000').opacity(0.25).font('Helvetica-Bold').fontSize(110).text('VOID', 120, 340).restore();
    }
    doc.end();
  });
}
