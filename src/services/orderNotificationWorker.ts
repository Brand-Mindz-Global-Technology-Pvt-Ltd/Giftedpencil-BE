import { OrderRepository } from '../repositories/orderRepository';
import { OrderNotificationService } from './orderNotificationService';

export const NOTIFICATION_WORKER_POLL_INTERVAL_MS = 30_000;
export const NOTIFICATION_WORKER_INITIAL_DELAY_MS = 2_000;
export const NOTIFICATION_WORKER_BATCH_SIZE = 10;

export class OrderNotificationWorker {
  private static pollTimer: NodeJS.Timeout | null = null;
  private static initialTimer: NodeJS.Timeout | null = null;
  private static activeCycle: Promise<void> | null = null;
  private static stopped = false;

  public static isRunning(): boolean {
    return this.pollTimer !== null;
  }

  public static start(options?: { pollIntervalMs?: number; initialDelayMs?: number }): void {
    if (this.pollTimer) {
      return;
    }

    this.stopped = false;
    const pollIntervalMs = options?.pollIntervalMs ?? NOTIFICATION_WORKER_POLL_INTERVAL_MS;
    const initialDelayMs = options?.initialDelayMs ?? NOTIFICATION_WORKER_INITIAL_DELAY_MS;

    this.pollTimer = setInterval(() => {
      void this.runCycle();
    }, pollIntervalMs);
    this.pollTimer.unref?.();

    if (initialDelayMs >= 0) {
      this.initialTimer = setTimeout(() => {
        this.initialTimer = null;
        void this.runCycle();
      }, initialDelayMs);
      this.initialTimer.unref?.();
    }

    console.log(
      `[OrderNotificationWorker] Started (poll interval: ${pollIntervalMs}ms, batch size: ${NOTIFICATION_WORKER_BATCH_SIZE}).`
    );
  }

  public static async stop(timeoutMs = 5_000): Promise<void> {
    this.stopped = true;

    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }

    if (this.activeCycle) {
      await Promise.race([
        this.activeCycle,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, timeoutMs);
          t.unref?.();
        })
      ]);
    }

    console.log('[OrderNotificationWorker] Stopped cleanly.');
  }

  public static async runCycle(): Promise<void> {
    if (this.stopped || this.activeCycle) {
      return this.activeCycle ?? undefined;
    }

    this.activeCycle = (async () => {
      try {
        await OrderNotificationService.markStaleProcessingAsAmbiguous();

        if (this.stopped) return;

        const dueRows = await OrderNotificationService.fetchDueNotifications(NOTIFICATION_WORKER_BATCH_SIZE);
        for (const row of dueRows) {
          if (this.stopped) break;

          const order = await OrderRepository.findByIdOrReference(row.order_id);
          if (!order || !OrderNotificationService.isOrderEligible(order)) {
            await OrderNotificationService.markTerminalIneligible(
              Number(row.order_id),
              order ? 'ORDER_NOT_ELIGIBLE' : 'ORDER_NOT_FOUND'
            );
            continue;
          }

          await OrderNotificationService.notifyNewOrder(order, {
            payuTransactionId: order.payment_id || undefined
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[OrderNotificationWorker] Cycle error: ${msg}`);
      } finally {
        this.activeCycle = null;
      }
    })();

    return this.activeCycle;
  }
}
