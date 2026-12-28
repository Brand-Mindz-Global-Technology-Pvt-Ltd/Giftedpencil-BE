import { Request, Response } from 'express';
import { RefundService } from '../services/refundService';

export class RefundController {
  public static listAdmin = async (_req: Request, res: Response): Promise<void> => {
    try { res.json({ status: 'success', refunds: await RefundService.list() }); }
    catch (error: any) { res.status(500).json({ status: 'error', message: error.message || 'Unable to load refunds.' }); }
  };

  public static listMine = async (req: Request, res: Response): Promise<void> => {
    try { res.json({ status: 'success', refunds: await RefundService.listForUser(String(req.user?.id || '')) }); }
    catch (error: any) { res.status(500).json({ status: 'error', message: error.message || 'Unable to load refunds.' }); }
  };

  public static getMine = async (req: Request, res: Response): Promise<void> => {
    try {
      const refund = await RefundService.getForUser(String(req.params.id), String(req.user?.id || ''));
      if (!refund) { res.status(404).json({ status: 'error', message: 'Refund not found.' }); return; }
      res.json({ status: 'success', refund });
    } catch (error: any) { res.status(500).json({ status: 'error', message: error.message || 'Unable to load refund.' }); }
  };

  public static initiate = async (req: Request, res: Response): Promise<void> => {
    try {
      const refund = await RefundService.initiate(req.body?.refund_id || req.body?.refundId, Number(req.admin?.id));
      res.status(202).json({ status: 'success', message: 'Refund is queued for verified gateway processing.', refund, gateway_available: false });
    } catch (error: any) { res.status(error.statusCode || 500).json({ status: 'error', message: error.message || 'Unable to initiate refund.' }); }
  };
}
