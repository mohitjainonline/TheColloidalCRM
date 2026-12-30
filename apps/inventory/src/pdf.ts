import PDFDocument from 'pdfkit';
import qrcode from 'qrcode-generator';

/**
 * GST invoice PDF, rendered ONLY from the immutable invoice snapshot (seller/buyer snapshots, invoice lines, stored totals),
 * so a re-render always matches what was issued. Amounts are strings straight from the database (no recomputation).
 * Standard PDF fonts have no rupee glyph, so amounts are printed as "Rs.".
 */
interface InvoiceForPdf {
  invoice_no: string; status: string; type?: string; cess?: string | null; round_off?: string | null; note_reason?: string | null;
  irn?: string | null; ack_no?: string | null; ack_date?: string | null; signed_qr?: string | null; irn_status?: string | null;
  ewb_no?: string | null; vehicle_no?: string | null; transporter_name?: string | null; issue_date: Date | string; due_date: Date | string | null; place_of_supply: string | null;
  taxable_value: string; cgst: string; sgst: string; igst: string; shipping_charge: string; total: string;
  seller_snapshot: { name?: string; gstin?: string | null; state?: string; address?: unknown } | null;
  buyer_snapshot: { name?: string; code?: string; gstin?: string | null; state?: string; phone?: string | null; legal_name?: string | null; line1?: string | null; line2?: string | null; city?: string | null; pincode?: string | null } | null;
  lines: { line_no: number; description: string; hsn_sac: string | null; qty: string; unit_price: string; taxable_value: string; tax_rate: string; cgst: string; sgst: string; igst: string; line_total: string }[];
}

const day = (d: Date | string | null) => (d ? (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10) : '-');
const num = (s: string, dp = 2) => Number(s).toFixed(dp);
const addressText = (a: unknown) => (a && typeof a === 'object' ? Object.values(a as Record<string, unknown>).filter((v) => typeof v === 'string' && v).join(', ') : '');

/** A QR code as filled squares (vector, sharp at any zoom). The signed QR of an e-invoice is long, so error level L keeps it scannable. */
function drawQr(doc: PDFKit.PDFDocument, text: string, x: number, y: number, size: number) {
  const q = qrcode(0, 'L'); q.addData(text, 'Byte'); q.make();
  const n = q.getModuleCount(), cell = size / n;
  doc.save().fillColor('black');
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) doc.rect(x + c * cell, y + r * cell, cell + 0.05, cell + 0.05);
  doc.fill().restore();
}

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

    doc.font('Helvetica-Bold').fontSize(16).text(inv.type === 'credit_note' ? 'CREDIT NOTE' : 'TAX INVOICE', L, 40);
    // e-invoice: IRN, acknowledgement and the signed QR code (drawn here from the stored string; no outside service)
    const irnOn = !!inv.irn && inv.irn_status !== 'cancelled' ? inv.irn : null;
    if (irnOn) {
      doc.font('Helvetica').fontSize(7).text(`IRN: ${irnOn}`, L, 60, { width: 330 });
      if (inv.ack_no || inv.ack_date) doc.text(`Ack No: ${inv.ack_no ?? '-'}   Ack Date: ${inv.ack_date ?? '-'}`, L, doc.y, { width: 330 });
    }
    if (irnOn && inv.signed_qr) drawQr(doc, inv.signed_qr, 470, 85, 85);
    doc.font('Helvetica').fontSize(10).text(`Invoice No: ${inv.invoice_no}`, 380, 40, { width: R - 380, align: 'right' })
      .text(`Date: ${day(inv.issue_date)}`, 380, 54, { width: R - 380, align: 'right' })
      .text(`Due: ${day(inv.due_date)}`, 380, 68, { width: R - 380, align: 'right' });

    doc.moveDown(1.5);
    const topY = 95;
    doc.font('Helvetica-Bold').fontSize(10).text('Sold by', L, topY).font('Helvetica').text(seller.name ?? '', L, topY + 14);
    if (seller.gstin) doc.text(`GSTIN: ${seller.gstin}`, L, doc.y);
    const addr = addressText(seller.address);
    if (addr) doc.text(addr, L, doc.y, { width: 240 });
    const bx = 270, bw = inv.signed_qr && irnOn ? 190 : 245;
    doc.font('Helvetica-Bold').text('Billed to', bx, topY).font('Helvetica').text(buyer.legal_name || buyer.name || '', bx, topY + 14, { width: bw });
    if (buyer.gstin) doc.text(`GSTIN: ${buyer.gstin}`, bx, doc.y);
    const baddr = [buyer.line1, buyer.line2, buyer.city, buyer.pincode].filter(Boolean).join(', ');
    if (baddr) doc.text(baddr, bx, doc.y, { width: bw });
    doc.text(`Place of supply: ${inv.place_of_supply ?? '-'}`, bx, doc.y);
    if (inv.ewb_no) doc.text(`E-way bill: ${inv.ewb_no}`, bx, doc.y);
    else if (inv.vehicle_no) doc.text(`Vehicle: ${inv.vehicle_no}${inv.transporter_name ? ' (' + inv.transporter_name + ')' : ''}`, bx, doc.y);
    if (inv.note_reason) doc.text(`Reason: ${inv.note_reason}`, bx, doc.y, { width: bw });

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
    let y = header(Math.max(doc.y + 20, 185, irnOn && inv.signed_qr ? 185 : 0));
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
    if (Number(inv.cess ?? 0) > 0) row('Cess', `Rs. ${num(String(inv.cess))}`);
    if (Number(inv.shipping_charge) > 0) row('Shipping', `Rs. ${num(inv.shipping_charge)}`);
    if (Number(inv.round_off ?? 0) !== 0) row('Round off', `Rs. ${num(String(inv.round_off))}`);
    row('Total', `Rs. ${num(inv.total)}`, true);

    doc.font('Helvetica').fontSize(8).fillColor('#666666').text('This is a computer generated invoice.', L, 780, { width: R - L, align: 'center' });

    if (inv.status === 'void') {
      doc.save().rotate(-30, { origin: [300, 420] }).fillColor('#cc0000').opacity(0.25).font('Helvetica-Bold').fontSize(110).text('VOID', 120, 340).restore();
    }
    doc.end();
  });
}
