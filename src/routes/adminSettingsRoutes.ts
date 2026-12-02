import { Router } from 'express';
import { AdminSettingsController } from '../controllers/adminSettingsController';
import { adminAuthMiddleware, requireAdminRole } from '../middleware/adminAuthMiddleware';
import { logoUpload, handleLogoUpload } from '../middleware/logoUploadMiddleware';

const router = Router();

// Protect all admin settings routes with admin JWT authentication
router.use(adminAuthMiddleware);

// Company Settings
router.get('/getcompany/:adminId', requireAdminRole('superadmin', 'admin', 'manager', 'support'), AdminSettingsController.getCompany);
router.post(
  '/postcompany/:adminId',
  requireAdminRole('superadmin', 'admin'),
  handleLogoUpload(logoUpload.single('logo')),
  AdminSettingsController.postCompany
);

// Terms & Conditions
router.get('/get-terms/:adminId', requireAdminRole('superadmin', 'admin', 'manager'), AdminSettingsController.getTerms);
router.post('/post-terms/:adminId', requireAdminRole('superadmin', 'admin'), AdminSettingsController.postTerms);

// Privacy Policy
router.get('/get-privacy/:adminId', requireAdminRole('superadmin', 'admin', 'manager'), AdminSettingsController.getPrivacy);
router.post('/post-privacy/:adminId', requireAdminRole('superadmin', 'admin'), AdminSettingsController.postPrivacy);

// Cookie Policy
router.get('/get-cookie/:adminId', requireAdminRole('superadmin', 'admin', 'manager'), AdminSettingsController.getCookie);
router.post('/post-cookie/:adminId', requireAdminRole('superadmin', 'admin'), AdminSettingsController.postCookie);

// Shipping Policy
router.get('/get-shipping/:adminId', requireAdminRole('superadmin', 'admin', 'manager'), AdminSettingsController.getShipping);
router.post('/post-shipping/:adminId', requireAdminRole('superadmin', 'admin'), AdminSettingsController.postShipping);

// Return & Refund Policy
router.get('/get-return-refund/:adminId', requireAdminRole('superadmin', 'admin', 'manager'), AdminSettingsController.getReturnRefund);
router.post('/post-return-refund/:adminId', requireAdminRole('superadmin', 'admin'), AdminSettingsController.postReturnRefund);

export default router;
