import { RefundRepository } from '../repositories/refundRepository';

export class RefundService {
  public static list() { return RefundRepository.findAll(); }
  public static listForUser(userId: string) { return RefundRepository.findAllForUser(userId); }
  public static getForUser(id: string | number, userId: string) { return RefundRepository.findForUser(id, userId); }
  public static initiate(id: string | number, adminId: number) { return RefundRepository.initiate(id, adminId); }
  public static markGatewayResult(id: string | number, status: 'Completed' | 'Failed', requestId?: string, transactionId?: string, reason?: string, gatewayConfirmed = false) {
    return RefundRepository.markGatewayResult(id, status, requestId, transactionId, reason, gatewayConfirmed);
    return RefundRepository.markGatewayResult(id, status, requestId, transactionId, reason);
  }
}
