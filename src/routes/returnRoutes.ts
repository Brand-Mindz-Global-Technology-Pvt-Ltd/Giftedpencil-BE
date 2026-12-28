import { Router } from 'express';
import { ReturnController } from '../controllers/returnController';
import { authMiddleware } from '../middleware/authMiddleware';

const router = Router();
router.post('/create', authMiddleware, ReturnController.create);
router.get('/my', authMiddleware, ReturnController.listMine);
export default router;
