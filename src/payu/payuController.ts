import { Request, Response } from 'express';
import { PayuService } from './payuService';

export class PayuController {
  /**
   * POST /api/payu/initiate
   */
  public static initiate = async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = req.user?.id;
      const userEmail = req.user?.email || '';
      if (!userId) {
        res.status(401).json({
          status: 'error',
          message: 'Authentication required to initiate payment.'
        });
        return;
      }

      const numUserId = Number(String(userId).replace(/\D/g, ''));
      const data = await PayuService.initiatePayment(
        req.body,
        String(userId),
        userEmail,
        numUserId > 0 ? { userId: numUserId } : undefined,
        req.get('origin')
      );

      res.status(201).json({
        status: 'success',
        message: 'PayU payment link created.',
        data
      });
    } catch (error: any) {
      if (error?.errors) {
        res.status(400).json({
          status: 'error',
          message: error.errors[0]?.message || 'Checkout validation failed.',
          errors: error.errors
        });
        return;
      }

      const isUpstreamPayuError =
        error?.code === 'PAYU_API_HTTP_ERROR' || String(error?.code || '').startsWith('PAYU_OAUTH_');
      const rawStatus =
        typeof error?.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 600
          ? error.statusCode
          : 400;
      const statusCode = isUpstreamPayuError ? (rawStatus === 503 || rawStatus === 504 ? rawStatus : 502) : rawStatus;

      res.status(statusCode).json({
        status: 'error',
        message: error?.message || 'Unable to initiate PayU payment.'
      });
    }
  };

  /**
   * POST /api/payu/verify
   * Server-side PayU payment verification for the authenticated order owner.
   */
  public static verify = async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        res.status(401).json({ status: 'error', message: 'Authentication required.' });
        return;
      }

      const orderReference =
        typeof req.body?.order_reference === 'string' ? req.body.order_reference.trim() : '';
      const result = await PayuService.verifyAndReconcileOrder(orderReference, String(userId));

      res.status(200).json({
        status: 'success',
        data: result
      });
    } catch (error: any) {
      const statusCode =
        typeof error?.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 600
          ? error.statusCode
          : 400;
      res.status(statusCode).json({
        status: 'error',
        message: error?.message || 'Unable to verify payment status.'
      });
    }
  };

  /**
   * POST /api/payu/webhook
   * Always responds HTTP 200 to PayU after processing/rejecting invalid signatures.
   */
  public static webhook = async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await PayuService.handleWebhook((req.body || {}) as Record<string, unknown>);
      if (!result.verified) {
        console.error('[PayU Webhook] Rejected webhook with invalid SHA-512 signature.');
      }
      res.status(200).json({ status: 'ok', verified: result.verified });
    } catch (error: any) {
      console.error('[PayU Webhook] Processing error:', error?.message || 'Unknown error');
      res.status(200).json({ status: 'ok', verified: false });
    }
  };
}
