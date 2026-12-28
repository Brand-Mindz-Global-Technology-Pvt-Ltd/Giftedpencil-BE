import { Request, Response } from 'express';
import { OrderLifecycleRepository } from '../repositories/orderLifecycleRepository';

export class AdminShippingController {
  public static save = async (req: Request, res: Response): Promise<void> => {
    try {
      const orderId = req.body?.order_id || req.body?.orderId;
      const order = await OrderLifecycleRepository.saveShipping(orderId, {
        courierName: String(req.body?.courier_name || req.body?.courierName || ''),
        trackingNumber: String(req.body?.tracking_number || req.body?.trackingNumber || ''),
        trackingUrl: req.body?.tracking_url || req.body?.trackingUrl,
        estimatedDeliveryDate: req.body?.estimated_delivery_date || req.body?.estimatedDeliveryDate
      }, Number(req.admin?.id));
      res.json({ status: 'success', message: 'Shipping details saved.', order });
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ status: 'error', message: error.message || 'Unable to save shipping details.' });
    }
  };
}
