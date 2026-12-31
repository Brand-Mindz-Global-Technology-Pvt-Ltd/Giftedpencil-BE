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
   * Returns HTTP 200 only when the webhook event is durably handled (including safe duplicates).
   * Returns 4xx for permanent validation/lookup failures and 502/503/504 for retryable failures.
   */
  public static webhook = async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await PayuService.handleWebhook((req.body ?? {}) as Record<string, unknown>);
      if (result.httpStatus === 200) {
        res.status(200).json({
          status: 'ok',
          verified: result.verified,
          processed: result.processed
        });
        return;
      }

      res.status(result.httpStatus).json({
        status: 'error',
        verified: result.verified,
        processed: result.processed,
        code: result.code || 'PAYU_WEBHOOK_REJECTED'
      });
    } catch (error: any) {
      const code = typeof error?.code === 'string' ? error.code : 'PAYU_WEBHOOK_PROCESSING_ERROR';
      const isPermanentClientError =
        error?.statusCode === 400 ||
        error?.statusCode === 404 ||
        error?.statusCode === 409 ||
        error?.statusCode === 422 ||
        code === 'PAYU_TXN_AMOUNT_MISMATCH' ||
        code === 'PAYU_TXN_CURRENCY_MISMATCH' ||
        code === 'PAYU_SNAPSHOT_MISMATCH';

      const statusCode = isPermanentClientError
        ? error.statusCode || 400
        : error?.statusCode === 504
          ? 504
          : 503;

      console.error(
        `[PayU Webhook] ${JSON.stringify({ event: 'webhook_processing_error', statusCode, code })}`
      );

      res.status(statusCode).json({
        status: 'error',
        verified: false,
        processed: false,
        code: isPermanentClientError ? code : 'PAYU_WEBHOOK_RETRYABLE_ERROR'
      });
    }
  };
}
