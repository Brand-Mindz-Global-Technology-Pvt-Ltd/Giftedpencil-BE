import { Router } from 'express';
import { authMiddleware } from '../middleware/authMiddleware';
import { PayuController } from './payuController';

const router = Router();

router.post('/initiate', authMiddleware, PayuController.initiate);
router.post('/verify', authMiddleware, PayuController.verify);
router.post('/webhook', PayuController.webhook);

export default router;
