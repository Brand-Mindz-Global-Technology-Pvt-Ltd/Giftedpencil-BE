import { Request, Response } from 'express';
import { ReturnService } from '../services/returnService';

function userId(req: Request): number {
  const id = Number(req.user?.id);
  return Number.isInteger(id) && id > 0 ? id : 0;
}

export class ReturnController {
  public static create = async (req: Request, res: Response): Promise<void> => {
    try {
      const id = userId(req);
      const orderId = Number(req.body?.order_id || req.body?.orderId);
      const reasonCode = String(req.body?.reason_code || req.body?.reasonCode || '').trim();
      if (!id || !Number.isInteger(orderId) || orderId <= 0 || !reasonCode) {
        res.status(400).json({ status: 'error', message: 'order_id and return reason are required.' });
        return;
      }
      const result = await ReturnService.create({ orderId, userId: id, reasonCode, reasonText: req.body?.reason_text || req.body?.reasonText });
      res.status(201).json({ status: 'success', return_request: result });
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ status: 'error', message: error.message || 'Unable to create return request.' });
    }
  };

  public static listMine = async (req: Request, res: Response): Promise<void> => {
    try { res.json({ status: 'success', returns: await ReturnService.listForUser(String(req.user?.id || '')) }); }
    catch (error: any) { res.status(500).json({ status: 'error', message: error.message || 'Unable to load return requests.' }); }
  };

  public static listAdmin = async (_req: Request, res: Response): Promise<void> => {
    try { res.json({ status: 'success', returns: await ReturnService.listAll() }); }
    catch (error: any) { res.status(500).json({ status: 'error', message: error.message || 'Unable to load return requests.' }); }
  };

  public static updateAdmin = async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await ReturnService.update(String(req.params.id), String(req.body?.status || ''), Number(req.admin?.id), req.body?.rejection_reason || req.body?.rejectionReason);
      if (!result) { res.status(404).json({ status: 'error', message: 'Return request not found.' }); return; }
      res.json({ status: 'success', return_request: result });
    } catch (error: any) { res.status(error.statusCode || 500).json({ status: 'error', message: error.message || 'Unable to update return request.' }); }
  };
}
