import { ReturnRepository } from '../repositories/returnRepository';

export function isEligibleDeliveredOrder(order: any): boolean {
  return String(order?.order_status || '').toLowerCase() === 'delivered';
}

export class ReturnService {
  public static async create(input: { orderId: number; userId: number; reasonCode: string; reasonText?: string; evidencePath?: string }) {
    const order = await ReturnRepository.getOrderForReturn(input.orderId, input.userId);
    if (!order) {
      throw Object.assign(new Error('Order not found.'), { statusCode: 404 });
    }
    if (!isEligibleDeliveredOrder(order)) {
      throw Object.assign(new Error('Only Delivered orders can be returned.'), { statusCode: 409 });
    }
    return ReturnRepository.create(input);
  }

  public static listForUser(userId: string) { return ReturnRepository.findForUser(userId); }
  public static listAll() { return ReturnRepository.findAll(); }
  public static get(id: string | number) { return ReturnRepository.findById(id); }
  public static update(id: string | number, status: string, adminId: number, rejectionReason?: string) {
    return ReturnRepository.updateStatus(id, status, adminId, rejectionReason);
  }
}