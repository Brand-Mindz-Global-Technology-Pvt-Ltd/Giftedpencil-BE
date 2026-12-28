import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { OrderService } from '../services/orderService';
import { InvoiceService } from '../services/invoiceService';
import { OrderRepository } from '../repositories/orderRepository';
import { PaymentRepository } from '../repositories/paymentRepository';
import { resolveCartIdentity } from './cartController';
import { JwtUserPayload } from '../types/auth';
import { getJwtSecret, isProductionEnv } from '../config/security';
import { isTokenBlocked } from '../utils/tokenBlocklist';
import { OrderLifecycleRepository } from '../repositories/orderLifecycleRepository';

/**
 * Safely extract authenticated user ID from req.user or Authorization header
 */
function extractUserId(req: Request): string | undefined {
  if (req.user?.id) {
    return String(req.user.id);
  }
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split(' ')[1]?.trim();
    if (token && !isTokenBlocked(token)) {
      try {
        const decoded = jwt.verify(token, getJwtSecret()) as JwtUserPayload;
        return decoded.userId ? String(decoded.userId) : undefined;
      } catch {
        // invalid token
      }
    }
  }
  return undefined;
}

export class OrderController {
  public static cancelOrder = async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = String(req.user?.id || '');
      if (!userId) { res.status(401).json({ status: 'error', message: 'Authentication required.' }); return; }
      const result = await OrderLifecycleRepository.cancel(String(req.params.id), 'customer', Number(userId), String(req.body?.reason || '').trim(), userId);
      res.json({ status: 'success', message: 'Order cancelled successfully.', order: result.order, refund: result.refund });
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ status: 'error', message: error.message || 'Unable to cancel order.' });
    }
  };
  /**
   * POST /api/orders
   * Quick single-item order placement (backward compatible with existing frontend & tests)
   */
  public static placeOrder = async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = extractUserId(req);
      const result = await OrderService.placeQuickOrder(req.body, userId);
      const o = result.order;

      res.status(201).json({
        status: 'success',
        message: 'Order placed successfully',
        data: {
          order: o
        },
        order: {
          id: o.id,
          order_reference: o.order_reference,
          product_id: o.items[0]?.product_id,
          customer_name: o.customer_name,
          phone: o.phone,
          address: o.address,
          quantity: o.items[0]?.quantity,
          total_price: o.total_price,
          order_status: o.order_status,
          created_at: o.created_at
        }
      });
    } catch (error: any) {
      if (error.errors) {
        res.status(400).json({
          status: 'error',
          message: error.errors[0]?.message || 'Quick order validation failed',
          errors: error.errors
        });
        return;
      }
      const statusCode = error.statusCode || 400;
      res.status(statusCode).json({
        status: 'error',
        message: error.message || 'Failed to place order'
      });
    }
  };

  /**
   * POST /api/orders/checkout
   * Checkout order from cart or multi-item payload
   */
  public static checkoutOrder = async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = extractUserId(req);
      const cartIdentity = resolveCartIdentity(req, res);
      const result = await OrderService.checkoutOrder(req.body, userId, cartIdentity);
      const o = result.order;

      res.status(201).json({
        status: 'success',
        message: 'Order placed successfully via checkout.',
        data: {
          order: o
        },
        order: o
      });
    } catch (error: any) {
      if (error.errors) {
        res.status(400).json({
          status: 'error',
          message: error.errors[0]?.message || 'Checkout validation failed',
          errors: error.errors
        });
        return;
      }
      const statusCode = error.statusCode || 400;
      res.status(statusCode).json({
        status: 'error',
        message: error.message || 'Failed to checkout order'
      });
    }
  };

  /**
   * GET /api/orders/my-orders
   * Retrieve order history for authenticated user
   */
  public static getMyOrders = async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        res.status(401).json({
          status: 'error',
          message: 'Authentication required. Please provide a valid Bearer token.'
        });
        return;
      }

      const orders = await OrderService.getUserOrders(String(userId));
      res.status(200).json({
        status: 'success',
        count: orders.length,
        data: {
          orders
        },
        orders
      });
    } catch (error: any) {
      res.status(500).json({
        status: 'error',
        message: error.message || 'Failed to retrieve user orders'
      });
    }
  };

  /**
   * GET /api/orders/:id
   * Retrieve details of a specific order
   */
  public static getOrderDetails = async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = req.user?.id;
      const orderId = Array.isArray(req.params.id) ? req.params.id[0] : String(req.params.id);

      const order = await OrderService.getOrderDetails(orderId, userId ? String(userId) : undefined);
      res.status(200).json({
        status: 'success',
        data: {
          order
        },
        order
      });
    } catch (error: any) {
      const statusCode = error.statusCode || 400;
      res.status(statusCode).json({
        status: 'error',
        message: error.message || 'Failed to retrieve order details'
      });
    }
  };

  /**
   * GET /api/orders/:id/invoice
   * Retrieve GST Tax Invoice for an authenticated customer's eligible paid order
   */
  public static getOrderInvoice = async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = req.user?.id;
      const orderId = Array.isArray(req.params.id) ? req.params.id[0] : String(req.params.id);

      // Enforce ownership first so other customers' or guest orders never leak
      await OrderService.getOrderDetails(orderId, userId ? String(userId) : undefined);

      const invoice = await InvoiceService.getInvoice(orderId);
      if (!invoice) {
        res.status(404).json({
          status: 'error',
          message: 'Order not found'
        });
        return;
      }

      res.status(200).json({
        status: 'success',
        success: true,
        invoice,
        order: invoice
      });
    } catch (error: any) {
      const statusCode = error.statusCode || 400;
      res.status(statusCode).json({
        status: 'error',
        message: error.message || 'Failed to retrieve order invoice'
      });
    }
  };

  /**
   * GET /api/orders/track/:orderRef
   * Public order tracking endpoint with mandatory phone verification
   * Sanitizes response to strictly protect customer private information
   */
  public static trackOrder = async (req: Request, res: Response): Promise<void> => {
    try {
      const orderRef = Array.isArray(req.params.orderRef) ? req.params.orderRef[0] : String(req.params.orderRef);
      const rawPhone = typeof req.query.phone === 'string' ? req.query.phone : (req.body?.phone ? String(req.body.phone) : undefined);

      if (!rawPhone || !rawPhone.trim()) {
        res.status(400).json({
          status: 'error',
          message: 'Phone number is required for order tracking verification.'
        });
        return;
      }

      const order = await OrderService.trackOrder(orderRef, rawPhone.trim());

      // Safe public tracking response: Strictly mask/strip customer private details
      const safeTrackingInfo = {
        order_reference: order.order_reference,
        order_status: order.order_status,
        payment_status: order.payment_status,
        payment_method: order.payment_method,
        destination_city: order.delivery_address?.city,
        destination_state: order.delivery_address?.state,
        delivery_city: order.delivery_address?.city,
        delivery_state: order.delivery_address?.state,
        created_at: order.created_at,
        dispatched_at: order.dispatched_at,
        delivered_at: order.delivered_at,
        courier_name: order.courier_name,
        tracking_number: order.tracking_number,
        tracking_url: (order as any).tracking_url,
        estimated_delivery_date: (order as any).estimated_delivery_date,
        items: order.items.map(it => ({
          product_name: it.product_name,
          quantity: it.quantity
        }))
      };

      res.status(200).json({
        status: 'success',
        data: {
          tracking: safeTrackingInfo
        },
        order: safeTrackingInfo
      });
    } catch (error: any) {
      const statusCode = error.statusCode || 400;
      res.status(statusCode).json({
        status: 'error',
        message: error.message || 'Failed to retrieve tracking information'
      });
    }
  };

  /**
   * POST /api/orders/verify-payment
   * Verifies online payment transaction with ownership and replay protection
   */
  public static verifyPayment = async (req: Request, res: Response): Promise<void> => {
    try {
      if (isProductionEnv()) {
        res.status(503).json({
          status: 'error',
          message: 'Payment gateway verification is unavailable until live payment gateway credentials are configured.'
        });
        return;
      }

      const { order_reference, payment_id, phone } = req.body;
      const userId = extractUserId(req);

      if (!order_reference) {
        res.status(400).json({
          status: 'error',
          message: 'order_reference is required.'
        });
        return;
      }

      if (!payment_id || typeof payment_id !== 'string' || !payment_id.trim()) {
        res.status(400).json({
          status: 'error',
          message: 'Missing payment transaction identifier.'
        });
        return;
      }

      const order = await OrderRepository.findByIdOrReference(String(order_reference));
      if (!order) {
        res.status(404).json({
          status: 'error',
          message: `Order with reference or ID "${order_reference}" not found.`
        });
        return;
      }

      // Replay prevention
      if (order.payment_status === 'Paid') {
        res.status(400).json({
          status: 'error',
          message: 'Order has already been paid. Replay is not permitted.'
        });
        return;
      }

      // Ownership enforcement
      if (order.user_id) {
        if (!userId) {
          res.status(401).json({
            status: 'error',
            message: 'Authentication required to verify payment for this order.'
          });
          return;
        }
        const cleanOrderUser = String(order.user_id).replace(/\D/g, '');
        const cleanReqUser = String(userId).replace(/\D/g, '');
        if (cleanOrderUser !== cleanReqUser) {
          res.status(403).json({
            status: 'error',
            message: 'Access denied. You cannot verify payment for another user\'s order.'
          });
          return;
        }
      } else {
        // Guest order mandatory phone verification
        if (!phone || !String(phone).trim()) {
          res.status(403).json({
            status: 'error',
            message: 'Phone number verification is required to verify payment for a guest order.'
          });
          return;
        }
        const inputClean = String(phone).replace(/[\s-]/g, '').slice(-10);
        const orderClean = order.phone.replace(/[\s-]/g, '').slice(-10);
        if (inputClean.length < 10 || inputClean !== orderClean) {
          res.status(403).json({
            status: 'error',
            message: 'Access denied. Provided phone number does not match guest order.'
          });
          return;
        }
      }

      // Do not trust unverified client-supplied payment IDs: verify matching DB payment transaction
      const paymentRecord = await PaymentRepository.findByTransactionId(payment_id.trim());
      if (!paymentRecord) {
        res.status(400).json({
          status: 'error',
          message: 'Invalid or unrecognized payment transaction identifier.'
        });
        return;
      }

      const matchesOrderRef =
        paymentRecord.raw.order_reference === order.order_reference ||
        (paymentRecord.raw.order_id && String(paymentRecord.raw.order_id) === String(order.id));
      if (!matchesOrderRef || Number(paymentRecord.raw.amount) !== Number(order.total_price)) {
        res.status(400).json({
          status: 'error',
          message: 'Payment transaction does not match order reference or amount.'
        });
        return;
      }

      if (paymentRecord.raw.payment_status !== 'SUCCESS') {
        res.status(400).json({
          status: 'error',
          message: 'Payment transaction has not completed verification.'
        });
        return;
      }

      const updated = await OrderService.updateOrderPayment(order.order_reference, 'Paid', payment_id.trim());

      res.status(200).json({
        status: 'success',
        message: 'Payment verified successfully.',
        order_reference: updated?.order_reference || order.order_reference
      });
    } catch (error: any) {
      const statusCode = error.statusCode || 400;
      res.status(statusCode).json({
        status: 'error',
        message: error.message || 'Payment verification failed.'
      });
    }
  };
}

// Named exports for backward compatibility with existing imports
export const placeOrder = OrderController.placeOrder;
export const checkoutOrder = OrderController.checkoutOrder;
export const trackOrder = OrderController.trackOrder;
export const verifyPayment = OrderController.verifyPayment;
