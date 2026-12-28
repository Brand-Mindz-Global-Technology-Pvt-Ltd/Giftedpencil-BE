import { Router } from 'express';
import { RefundController } from '../controllers/refundController';
import { authMiddleware } from '../middleware/authMiddleware';

const router = Router();
router.get('/my', authMiddleware, RefundController.listMine);
router.get('/status/:id', authMiddleware, RefundController.getMine);
export default router;
