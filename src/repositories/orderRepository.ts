import pool from '../config/db';
import { RowDataPacket, ResultSetHeader } from 'mysql2';
import { Order, OrderItem, DeliveryAddressSnapshot } from '../types';
import { CouponRepository, wrapSchemaUnavailableError } from './couponRepository';
import { ONLINE_SHIPPING_FEE } from '../config/shipping';
import { OrderNotificationService } from '../services/orderNotificationService';

export interface CreateOrderParams {
  order_reference: string;
  user_id?: number | null;
  customer_name: string;
  phone: string;
  email?: string | null;
  address: string;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  delivery_address_snapshot: DeliveryAddressSnapshot;
  subtotal: number;
  shipping_fee: number;
  discount_amount?: number;
  shipping_discount_amount?: number;
  coupon_id?: number | null;
  coupon_code?: string | null;
  total_price: number;
  order_status?: string;
  payment_status?: string;
  payment_method?: string;
  product_id?: number | null;
  quantity?: number | null;
}

export class OrderRepository {
  /**
   * Parse numeric ID from string or number
   */
  public static parseNumericId(val: number | string | undefined | null): number {
    if (val === undefined || val === null) return 0;
    if (typeof val === 'number') return val;
    const num = Number(String(val).replace(/\D/g, ''));
    return isNaN(num) ? 0 : num;
  }

  /**
   * Map raw MySQL order row and items to domain Order model
   */
  public static mapRowToOrder(row: any, items: OrderItem[] = []): Order {
    let deliveryAddress: DeliveryAddressSnapshot;
    if (row.delivery_address_snapshot) {
      try {
        deliveryAddress = typeof row.delivery_address_snapshot === 'string'
          ? JSON.parse(row.delivery_address_snapshot)
          : row.delivery_address_snapshot;
      } catch {
        deliveryAddress = {
          customer_name: row.customer_name,
          phone: row.phone,
          email: row.email || undefined,
          house_details: row.address,
          street_area: '',
          city: row.city || '',
          state: row.state || '',
          pincode: row.pincode || '',
          addressLine: row.address
        };
      }
    } else {
      deliveryAddress = {
        customer_name: row.customer_name,
        phone: row.phone,
        email: row.email || undefined,
        house_details: row.address,
        street_area: '',
        city: row.city || '',
        state: row.state || '',
        pincode: row.pincode || '',
        addressLine: row.address
      };
    }

    const totalQuantity = items.length > 0
      ? items.reduce((acc, it) => acc + (it.quantity || 1), 0)
      : (row.quantity ? Number(row.quantity) : 1);

    return {
      id: String(row.id),
      order_reference: row.order_reference,
      user_id: row.user_id ? String(row.user_id) : undefined,
      customer_name: row.customer_name,
      email: row.email || undefined,
      phone: row.phone,
      address: row.address,
      delivery_address: deliveryAddress,
      items,
      total_quantity: totalQuantity,
      subtotal: Number(row.subtotal),
      shipping_fee: Number(row.shipping_fee),
      discount_amount: row.discount_amount !== undefined ? Number(row.discount_amount) : 0,
      coupon_id: row.coupon_id ? Number(row.coupon_id) : undefined,
      coupon_code: row.coupon_code || undefined,
      total_price: Number(row.total_price),
      order_status: row.order_status,
      payment_status: row.payment_status,
      payment_method: row.payment_method,
      payment_id: row.payment_id || undefined,
      courier_name: row.courier_name || undefined,
      tracking_number: row.tracking_number || undefined,
      tracking_url: row.tracking_url || undefined,
      estimated_delivery_date: row.estimated_delivery_date || undefined,
      cancellation_reason: row.cancellation_reason || undefined,
      cancelled_at: row.cancelled_at instanceof Date
        ? row.cancelled_at.toISOString()
        : (row.cancelled_at || undefined),
      dispatched_at: row.dispatched_at instanceof Date
        ? row.dispatched_at.toISOString()
        : (row.dispatched_at || undefined),
      delivered_at: row.delivered_at instanceof Date
        ? row.delivered_at.toISOString()
        : (row.delivered_at || undefined),
      created_at: row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
      updated_at: row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at)
    };
  }

  /**
   * Map raw order_items row to OrderItem
   */
  public static mapRowToOrderItem(row: any): OrderItem {
    return {
      product_id: Number(row.product_id),
      product_name: String(row.product_name),
      price: Number(row.unit_price),
      quantity: Number(row.quantity),
      total_price: Number(row.total_price),
      image: row.product_image || undefined
    };
  }

  /**
   * Create an order and its line items inside a single MySQL transaction.
   * If cartIdToClear is provided, clears the active cart in the exact same transaction.
   */
  public static async createOrderWithItems(
    orderData: CreateOrderParams,
    items: OrderItem[],
    _cartIdToClear?: number
  ): Promise<Order> {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      // Validate product existence and available stock (deducted only after verified payment)
      if (items && items.length > 0) {
        for (const item of items) {
          const reqQty = item.quantity || 1;
          const pId = Number(item.product_id);

          if (!Number.isInteger(pId) || pId <= 0) {
            const err: any = new Error(`Invalid product ID ${item.product_id} for stock validation.`);
            err.statusCode = 400;
            throw err;
          }

          const [productRows] = await connection.query<RowDataPacket[]>(
            'SELECT id, name, stock_quantity FROM products WHERE id = ? FOR UPDATE',
            [pId]
          );

          if (productRows.length === 0) {
            const err: any = new Error(`Product with ID ${pId} not found in catalog.`);
            err.statusCode = 404;
            throw err;
          }

          const currentStock = Number(productRows[0].stock_quantity);
          const productName = productRows[0].name || `Product #${pId}`;

          if (currentStock < reqQty) {
            const err: any = new Error(
              `Insufficient stock for "${productName}". Requested: ${reqQty}, Available: ${currentStock}.`
            );
            err.statusCode = 400;
            throw err;
          }
        }
      }

      const hasCoupon = Boolean(orderData.coupon_id && orderData.coupon_code);
      const insertOrderSql = hasCoupon
        ? `
        INSERT INTO orders (
          order_reference, user_id, customer_name, phone, email,
          address, city, state, pincode, delivery_address_snapshot,
          subtotal, shipping_fee, discount_amount, coupon_id, coupon_code, total_price,
          order_status, payment_status, payment_method,
          product_id, quantity
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
        : `
        INSERT INTO orders (
          order_reference, user_id, customer_name, phone, email,
          address, city, state, pincode, delivery_address_snapshot,
          subtotal, shipping_fee, discount_amount, total_price,
          order_status, payment_status, payment_method,
          product_id, quantity
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `;

      const insertParams = hasCoupon
        ? [
            orderData.order_reference,
            orderData.user_id || null,
            orderData.customer_name,
            orderData.phone,
            orderData.email || null,
            orderData.address,
            orderData.city || null,
            orderData.state || null,
            orderData.pincode || null,
            JSON.stringify(orderData.delivery_address_snapshot),
            orderData.subtotal,
            orderData.shipping_fee,
            orderData.discount_amount || 0,
            orderData.coupon_id,
            orderData.coupon_code,
            orderData.total_price,
            orderData.order_status || 'Pending',
            orderData.payment_status || 'Pending',
            orderData.payment_method || 'Online',
            orderData.product_id || null,
            orderData.quantity || null
          ]
        : [
            orderData.order_reference,
            orderData.user_id || null,
            orderData.customer_name,
            orderData.phone,
            orderData.email || null,
            orderData.address,
            orderData.city || null,
            orderData.state || null,
            orderData.pincode || null,
            JSON.stringify(orderData.delivery_address_snapshot),
            orderData.subtotal,
            orderData.shipping_fee,
            orderData.discount_amount || 0,
            orderData.total_price,
            orderData.order_status || 'Pending',
            orderData.payment_status || 'Pending',
            orderData.payment_method || 'Online',
            orderData.product_id || null,
            orderData.quantity || null
          ];

      let orderResult: ResultSetHeader;
      try {
        const [res] = await connection.query<ResultSetHeader>(insertOrderSql, insertParams);
        orderResult = res;
      } catch (err) {
        if (hasCoupon) {
          wrapSchemaUnavailableError(err);
        }
        throw err;
      }

      const orderId = orderResult.insertId;

      // Insert order items
      if (items && items.length > 0) {
        const itemSql = `
          INSERT INTO order_items (
            order_id, product_id, product_name, product_slug,
            product_image, unit_price, quantity, total_price
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `;

        for (const item of items) {
          await connection.query(itemSql, [
            orderId,
            item.product_id,
            item.product_name,
            null,
            item.image || null,
            item.price,
            item.quantity,
            item.total_price
          ]);
        }
      }

      if (String(orderData.payment_method || '').trim().toUpperCase() === 'COD') {
        await OrderNotificationService.enqueueInTransaction(connection, {
          id: orderId,
          order_reference: orderData.order_reference,
          payment_method: orderData.payment_method,
          payment_status: orderData.payment_status,
          order_status: orderData.order_status
        });
      }

      await connection.commit();
      const [orderRows] = await pool.query<RowDataPacket[]>(
        'SELECT * FROM orders WHERE id = ? LIMIT 1',
        [orderId]
      );

      const [itemRows] = await pool.query<RowDataPacket[]>(
        'SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC',
        [orderId]
      );

      const verifiedItems: OrderItem[] = itemRows.map(this.mapRowToOrderItem);
      return this.mapRowToOrder(orderRows[0], verifiedItems);
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  /**
   * Retrieve all orders for a specific user ID
   */
  public static async findByUserId(userId: number | string): Promise<Order[]> {
    const numUserId = this.parseNumericId(userId);
    if (!numUserId) return [];

    const [orderRows] = await pool.query<RowDataPacket[]>(
      'SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC',
      [numUserId]
    );

    if (orderRows.length === 0) return [];

    const orderIds = orderRows.map(r => r.id);
    const [itemRows] = await pool.query<RowDataPacket[]>(
      `SELECT * FROM order_items WHERE order_id IN (?) ORDER BY id ASC`,
      [orderIds]
    );

    const itemsByOrderId: Record<number, OrderItem[]> = {};
    for (const itemRow of itemRows) {
      const oId = Number(itemRow.order_id);
      if (!itemsByOrderId[oId]) itemsByOrderId[oId] = [];
      itemsByOrderId[oId].push(this.mapRowToOrderItem(itemRow));
    }

    return orderRows.map(r => this.mapRowToOrder(r, itemsByOrderId[r.id] || []));
  }

  /**
   * Find order by numeric ID or order reference string
   */
  public static async findByIdOrReference(idOrRef: string | number): Promise<Order | null> {
    if (idOrRef === undefined || idOrRef === null) return null;
    const clean = String(idOrRef).trim();
    if (!clean) return null;

    const numericId = Number(clean);
    let orderRows: RowDataPacket[];

    if (!isNaN(numericId) && Number.isInteger(numericId) && numericId > 0) {
      [orderRows] = await pool.query<RowDataPacket[]>(
        'SELECT * FROM orders WHERE id = ? OR order_reference = ? LIMIT 1',
        [numericId, clean]
      );
    } else {
      [orderRows] = await pool.query<RowDataPacket[]>(
        'SELECT * FROM orders WHERE order_reference = ? LIMIT 1',
        [clean]
      );
    }

    if (orderRows.length === 0) return null;

    const row = orderRows[0];
    const [itemRows] = await pool.query<RowDataPacket[]>(
      'SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC',
      [row.id]
    );

    const items: OrderItem[] = itemRows.map(this.mapRowToOrderItem);
    return this.mapRowToOrder(row, items);
  }

  /**
   * Find order strictly by order reference
   */
  public static async findByReference(orderRef: string): Promise<Order | null> {
    if (!orderRef || !orderRef.trim()) return null;
    const cleanRef = orderRef.trim();

    const [orderRows] = await pool.query<RowDataPacket[]>(
      'SELECT * FROM orders WHERE order_reference = ? LIMIT 1',
      [cleanRef]
    );

    if (orderRows.length === 0) return null;

    const row = orderRows[0];
    const [itemRows] = await pool.query<RowDataPacket[]>(
      'SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC',
      [row.id]
    );

    const items: OrderItem[] = itemRows.map(this.mapRowToOrderItem);
    return this.mapRowToOrder(row, items);
  }

  /**
   * Update payment status and payment transaction ID on order.
   * Deducts stock and clears authenticated user's active cart atomically
   * only on the first transition to 'Paid'.
   */
  public static async updatePaymentStatus(
    idOrRef: string | number,
    paymentStatus: string,
    paymentId?: string,
    orderStatus?: string
  ): Promise<Order | null> {
    const existing = await this.findByIdOrReference(idOrRef);
    if (!existing) return null;

    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      const [lockedOrders] = await connection.query<RowDataPacket[]>(
        'SELECT id, user_id, payment_status, order_status, product_id, quantity, subtotal, shipping_fee, discount_amount, coupon_id, coupon_code FROM orders WHERE id = ? FOR UPDATE',
        [Number(existing.id)]
      );

      if (lockedOrders.length === 0) {
        await connection.rollback();
        return null;
      }

      const lockedOrder = lockedOrders[0];
      const wasAlreadyPaid = String(lockedOrder.payment_status || '').trim().toLowerCase() === 'paid';
      const isTransitionToPaid = String(paymentStatus || '').trim().toLowerCase() === 'paid';

      if (isTransitionToPaid && !wasAlreadyPaid) {
        const [itemRows] = await connection.query<RowDataPacket[]>(
          'SELECT product_id, quantity FROM order_items WHERE order_id = ? ORDER BY id ASC',
          [lockedOrder.id]
        );

        const itemsToDeduct: Array<{ product_id: number; quantity: number }> =
          itemRows.length > 0
            ? itemRows.map((r) => ({ product_id: Number(r.product_id), quantity: Number(r.quantity) }))
            : lockedOrder.product_id && lockedOrder.quantity
              ? [{ product_id: Number(lockedOrder.product_id), quantity: Number(lockedOrder.quantity) }]
              : [];

        for (const item of itemsToDeduct) {
          const [productRows] = await connection.query<RowDataPacket[]>(
            'SELECT id, name, stock_quantity FROM products WHERE id = ? FOR UPDATE',
            [item.product_id]
          );

          if (productRows.length === 0) {
            const err: any = new Error(`Product with ID ${item.product_id} not found for stock deduction.`);
            err.statusCode = 404;
            throw err;
          }

          const currentStock = Number(productRows[0].stock_quantity);
          const productName = productRows[0].name || `Product #${item.product_id}`;
          if (currentStock < item.quantity) {
            const err: any = new Error(
              `Insufficient stock for "${productName}". Requested: ${item.quantity}, Available: ${currentStock}.`
            );
            err.statusCode = 400;
            throw err;
          }

          const [deductResult] = await connection.query<ResultSetHeader>(
            'UPDATE products SET stock_quantity = stock_quantity - ? WHERE id = ? AND stock_quantity >= ?',
            [item.quantity, item.product_id, item.quantity]
          );

          if (deductResult.affectedRows === 0) {
            const err: any = new Error(`Stock deduction failed for "${productName}". Insufficient stock.`);
            err.statusCode = 400;
            throw err;
          }
        }

        if (lockedOrder.user_id) {
          await connection.query(
            `DELETE ci FROM cart_items ci
             INNER JOIN carts c ON c.id = ci.cart_id
             WHERE c.user_id = ? AND c.status = 'active'`,
            [lockedOrder.user_id]
          );
        }

        // Record coupon usage ONLY on first transition to Paid inside this same transaction
        const productDiscountApplied = Number(lockedOrder.discount_amount || 0);
        const shippingDiscountApplied = Math.max(
          0,
          ONLINE_SHIPPING_FEE - Number(lockedOrder.shipping_fee || 0)
        );
        const discountApplied = parseFloat((productDiscountApplied + shippingDiscountApplied).toFixed(2));
        const couponId = lockedOrder.coupon_id ? Number(lockedOrder.coupon_id) : null;
        if (couponId && couponId > 0) {
          await CouponRepository.recordUsageInTransaction(connection, {
            couponId,
            userId: lockedOrder.user_id ? Number(lockedOrder.user_id) : null,
            orderId: Number(lockedOrder.id),
            discountApplied
          });
        }
      }

      const finalOrderStatus = orderStatus || (isTransitionToPaid ? 'Processing' : lockedOrder.order_status);

      await connection.query(
        `UPDATE orders
         SET payment_status = ?,
             payment_id = COALESCE(?, payment_id),
             order_status = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [paymentStatus, paymentId || null, finalOrderStatus, lockedOrder.id]
      );

      if (isTransitionToPaid) {
        await OrderNotificationService.enqueueInTransaction(connection, {
          id: Number(lockedOrder.id),
          order_reference: String(lockedOrder.order_reference || idOrRef),
          payment_method: String(lockedOrder.payment_method || 'PAYU'),
          payment_status: paymentStatus,
          order_status: finalOrderStatus
        });
      }

      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }

    return this.findByIdOrReference(existing.id);
  }

  /**
   * Update order status (e.g. Processing, Dispatched, Delivered, Cancelled)
   */
  /**
   * Atomically finalize a verified PayU payment:
   * - Locks the `payments` row (`FOR UPDATE`) to serialize concurrent verify & webhook calls
   * - Checks idempotency (`payments.order_id` or existing `orders.order_reference`)
   * - Validates & deducts product stock; on post-payment stock shortage, preserves audit trail in `payments`
   * - Inserts `orders` (`Paid` / `Processing`) and `order_items`
   * - Clears user's active cart, records coupon usage (`SAVEPOINT`), and updates `payments` to `SUCCESS`
   */
  public static async finalizePaidPayuOrderFromPayment(params: {
    paymentRowId: number;
    orderReference: string;
    gatewayPaymentId?: string;
    snapshot: {
      orderData: {
        order_reference: string;
        user_id?: number | null;
        customer_name: string;
        phone: string;
        email?: string;
        address: string;
        city?: string;
        state?: string;
        pincode?: string;
        delivery_address_snapshot: DeliveryAddressSnapshot;
        subtotal: number;
        shipping_fee: number;
        discount_amount?: number;
        shipping_discount_amount?: number;
        coupon_id?: number | null;
        coupon_code?: string | null;
        total_price: number;
        payment_method?: string;
      };
      items: OrderItem[];
    };
  }): Promise<{ order: Order; alreadyFinalized: boolean }> {
    const connection = await pool.getConnection();
    let finalizedOrderId: number | null = null;
    let alreadyFinalized = false;

    try {
      await connection.beginTransaction();

      // 1. Lock payment attempt row to prevent concurrent browser-verify + webhook race conditions
      const [paymentRows] = await connection.query<RowDataPacket[]>(
        'SELECT id, transaction_id, order_id, order_reference, user_id, amount, payment_status, raw_response FROM payments WHERE id = ? FOR UPDATE',
        [params.paymentRowId]
      );

      if (paymentRows.length === 0) {
        const err: any = new Error('Payment record not found for finalization.');
        err.statusCode = 404;
        throw err;
      }

      const lockedPayment = paymentRows[0];

      // 2. Idempotency: check if this payment or order_reference already produced an order
      if (lockedPayment.order_id) {
        finalizedOrderId = Number(lockedPayment.order_id);
        alreadyFinalized = true;
        await connection.commit();
      } else {
        const [existingOrders] = await connection.query<RowDataPacket[]>(
          'SELECT id FROM orders WHERE order_reference = ? LIMIT 1 FOR UPDATE',
          [params.orderReference]
        );

        if (existingOrders.length > 0) {
          finalizedOrderId = Number(existingOrders[0].id);
          alreadyFinalized = true;
          await connection.query(
            `UPDATE payments
             SET order_id = ?,
                 payment_status = 'SUCCESS',
                 gateway_payment_id = COALESCE(?, gateway_payment_id),
                 verified_at = COALESCE(verified_at, CURRENT_TIMESTAMP),
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = ?`,
            [finalizedOrderId, params.gatewayPaymentId || null, lockedPayment.id]
          );
          await connection.commit();
        } else {
          // 3. Revalidate & deduct stock atomically before inserting the order
          const items = params.snapshot.items || [];
          for (const item of items) {
            const pId = Number(item.product_id);
            const qty = Number(item.quantity);
            const [productRows] = await connection.query<RowDataPacket[]>(
              'SELECT id, name, stock_quantity FROM products WHERE id = ? FOR UPDATE',
              [pId]
            );

            if (productRows.length === 0) {
              const err: any = new Error(`Product with ID ${pId} not found during payment finalization.`);
              err.statusCode = 409;
              err.code = 'PAYU_POST_PAYMENT_STOCK_SHORTAGE';
              throw err;
            }

            const currentStock = Number(productRows[0].stock_quantity);
            const productName = productRows[0].name || item.product_name || `Product #${pId}`;
            if (currentStock < qty) {
              const err: any = new Error(
                `Payment captured, but "${productName}" is out of stock (Requested: ${qty}, Available: ${currentStock}). Please contact support with reference ${params.orderReference}.`
              );
              err.statusCode = 409;
              err.code = 'PAYU_POST_PAYMENT_STOCK_SHORTAGE';
              throw err;
            }

            const [deductResult] = await connection.query<ResultSetHeader>(
              'UPDATE products SET stock_quantity = stock_quantity - ? WHERE id = ? AND stock_quantity >= ?',
              [qty, pId, qty]
            );
            if (deductResult.affectedRows === 0) {
              const err: any = new Error(
                `Payment captured, but stock deduction failed for "${productName}". Please contact support with reference ${params.orderReference}.`
              );
              err.statusCode = 409;
              err.code = 'PAYU_POST_PAYMENT_STOCK_SHORTAGE';
              throw err;
            }
          }

          // 4. Insert confirmed Paid order into `orders`
          const od = params.snapshot.orderData;
          const hasCoupon = Boolean(od.coupon_id && od.coupon_code);
          const insertOrderSql = hasCoupon
            ? `
            INSERT INTO orders (
              order_reference, user_id, customer_name, phone, email,
              address, city, state, pincode, delivery_address_snapshot,
              subtotal, shipping_fee, discount_amount, coupon_id, coupon_code, total_price,
              order_status, payment_status, payment_method, payment_id,
              product_id, quantity
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Processing', 'Paid', ?, ?, ?, ?)
          `
            : `
            INSERT INTO orders (
              order_reference, user_id, customer_name, phone, email,
              address, city, state, pincode, delivery_address_snapshot,
              subtotal, shipping_fee, discount_amount, total_price,
              order_status, payment_status, payment_method, payment_id,
              product_id, quantity
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Processing', 'Paid', ?, ?, ?, ?)
          `;

          const singleProductId = items.length === 1 ? items[0].product_id : null;
          const singleQuantity = items.length === 1 ? items[0].quantity : null;

          const insertParams = hasCoupon
            ? [
                params.orderReference,
                od.user_id || lockedPayment.user_id || null,
                od.customer_name,
                od.phone,
                od.email || null,
                od.address,
                od.city || null,
                od.state || null,
                od.pincode || null,
                JSON.stringify(od.delivery_address_snapshot),
                od.subtotal,
                od.shipping_fee,
                od.discount_amount || 0,
                od.coupon_id,
                od.coupon_code,
                od.total_price,
                od.payment_method || 'PAYU',
                params.gatewayPaymentId || lockedPayment.transaction_id || null,
                singleProductId,
                singleQuantity
              ]
            : [
                params.orderReference,
                od.user_id || lockedPayment.user_id || null,
                od.customer_name,
                od.phone,
                od.email || null,
                od.address,
                od.city || null,
                od.state || null,
                od.pincode || null,
                JSON.stringify(od.delivery_address_snapshot),
                od.subtotal,
                od.shipping_fee,
                od.discount_amount || 0,
                od.total_price,
                od.payment_method || 'PAYU',
                params.gatewayPaymentId || lockedPayment.transaction_id || null,
                singleProductId,
                singleQuantity
              ];

          let orderResult: ResultSetHeader;
          try {
            const [res] = await connection.query<ResultSetHeader>(insertOrderSql, insertParams);
            orderResult = res;
          } catch (err) {
            if (hasCoupon) {
              wrapSchemaUnavailableError(err);
            }
            throw err;
          }

          finalizedOrderId = orderResult.insertId;

          // 5. Insert `order_items`
          if (items.length > 0) {
            const itemSql = `
              INSERT INTO order_items (
                order_id, product_id, product_name, product_slug,
                product_image, unit_price, quantity, total_price
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `;
            for (const item of items) {
              await connection.query(itemSql, [
                finalizedOrderId,
                item.product_id,
                item.product_name,
                null,
                item.image || null,
                item.price,
                item.quantity,
                item.total_price
              ]);
            }
          }

          // 6. Clear active user cart after successful order creation
          const resolvedUserId = od.user_id || lockedPayment.user_id;
          if (resolvedUserId) {
            await connection.query(
              `DELETE ci FROM cart_items ci
               INNER JOIN carts c ON c.id = ci.cart_id
               WHERE c.user_id = ? AND c.status = 'active'`,
              [resolvedUserId]
            );
          }

          // 7. Record coupon usage inside this transaction (SAVEPOINT-protected)
          const productDiscountApplied = Number(od.discount_amount || 0);
          const shippingDiscountApplied = Math.max(
            Number(od.shipping_discount_amount || 0),
            ONLINE_SHIPPING_FEE - Number(od.shipping_fee || 0)
          );
          const discountApplied = parseFloat((productDiscountApplied + shippingDiscountApplied).toFixed(2));
          const couponId = od.coupon_id ? Number(od.coupon_id) : null;
          if (couponId && couponId > 0) {
            await CouponRepository.recordUsageInTransaction(connection, {
              couponId,
              userId: resolvedUserId ? Number(resolvedUserId) : null,
              orderId: finalizedOrderId,
              discountApplied
            });
          }

          // 8. Link `payments` row to newly created `orders.id` and mark `SUCCESS`
          await connection.query(
            `UPDATE payments
             SET order_id = ?,
                 payment_status = 'SUCCESS',
                 gateway_payment_id = COALESCE(?, gateway_payment_id),
                 verified_at = CURRENT_TIMESTAMP,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = ?`,
            [finalizedOrderId, params.gatewayPaymentId || null, lockedPayment.id]
          );

          // 9. Enqueue durable admin notification inside transaction (closes post-commit crash gap)
          await OrderNotificationService.enqueueInTransaction(connection, {
            id: finalizedOrderId,
            order_reference: params.orderReference,
            payment_method: od.payment_method || 'PAYU',
            payment_status: 'Paid',
            order_status: 'Processing'
          });

          await connection.commit();
        }
      }
    } catch (error: any) {
      await connection.rollback();
      if (error?.code === 'PAYU_POST_PAYMENT_STOCK_SHORTAGE') {
        try {
          await pool.query(
            `UPDATE payments
             SET gateway_payment_id = COALESCE(?, gateway_payment_id),
                 simulation_note = ?,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = ? AND order_id IS NULL`,
            [
              params.gatewayPaymentId || null,
              `STOCK_SHORTAGE_AFTER_PAYMENT_CAPTURE: ${String(error.message || '').slice(0, 180)}`,
              params.paymentRowId
            ]
          );
        } catch {
          // Do not mask the primary stock-shortage error
        }
      }
      throw error;
    } finally {
      connection.release();
    }

    const order = finalizedOrderId ? await this.findByIdOrReference(finalizedOrderId) : null;
    if (!order) {
      throw new Error('Order could not be loaded after payment finalization.');
    }

    return { order, alreadyFinalized };
  }

  public static async updateOrderStatus(
    idOrRef: string | number,
    orderStatus: string
  ): Promise<Order | null> {
    const existing = await this.findByIdOrReference(idOrRef);
    if (!existing) return null;

    await pool.query(
      `UPDATE orders 
       SET order_status = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [orderStatus, Number(existing.id)]
    );

    return this.findByIdOrReference(existing.id);
  }

  /**
   * Retrieve order tracking details
   */
  public static async getTrackingInfo(orderRef: string): Promise<Order | null> {
    return this.findByReference(orderRef);
  }
}
