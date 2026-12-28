import { Request, Response } from 'express';
import { AdminAccountRepository } from '../repositories/adminAccountRepository';

export class AdminAccountController {
  /**
   * GET /api/admin/accounts/sales
   * Consolidated sales report combining paid, non-cancelled Online Orders & Offline Sales.
   */
  public static getSalesReport = async (req: Request, res: Response): Promise<void> => {
    try {
      const type = typeof req.query.type === 'string' ? req.query.type : 'all';
      const startDate = typeof req.query.startDate === 'string' ? req.query.startDate : undefined;
      const endDate = typeof req.query.endDate === 'string' ? req.query.endDate : undefined;
      const search = typeof req.query.search === 'string' ? req.query.search : undefined;
      const page = req.query.page ? Number(req.query.page) : 1;
      const limit = req.query.limit ? Number(req.query.limit) : 20;
      const exportAll = req.query.exportAll === 'true' || req.query.exportAll === '1';

      const result = await AdminAccountRepository.getSalesReport({
        type,
        startDate,
        endDate,
        search,
        page,
        limit,
        exportAll
      });

      res.status(200).json({
        success: true,
        ...result
      });
    } catch (error: any) {
      res.status(500).json({
        success: false,
        message: error.message || 'Failed to load account sales report'
      });
    }
  };
}
