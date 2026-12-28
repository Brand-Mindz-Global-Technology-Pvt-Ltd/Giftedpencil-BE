import { Request, Response } from 'express';
import { InvoiceService } from '../services/invoiceService';

export class InvoiceController {
  static async list(req: Request, res: Response): Promise<void> {
    try { res.json({ success: true, ...await InvoiceService.listInvoices({ page: Number(req.query.page), limit: Number(req.query.limit), search: typeof req.query.search === 'string' ? req.query.search : undefined, source: typeof req.query.source === 'string' ? req.query.source : undefined }) }); }
    catch (error: any) { res.status(500).json({ success: false, message: error.message || 'Failed to list invoices' }); }
  }
  static async get(req: Request, res: Response): Promise<void> {
    try { const invoice = await InvoiceService.getInvoice(String(req.params.orderId)); if (!invoice) { res.status(404).json({ success: false, message: 'Order not found' }); return; } res.json({ success: true, invoice, order: invoice }); }
    catch (error: any) { res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to retrieve invoice' }); }
  }
  static async createOfflineSale(req: Request, res: Response): Promise<void> {
    try { const input = { ...(req.body || {}), idempotency_key: req.get('Idempotency-Key') || req.body?.idempotency_key }; res.status(201).json({ success: true, invoice: await InvoiceService.createOfflineSale(input) }); }
    catch (error: any) { res.status(error.statusCode || 400).json({ success: false, message: error.message || 'Failed to create offline sale' }); }
  }
}
