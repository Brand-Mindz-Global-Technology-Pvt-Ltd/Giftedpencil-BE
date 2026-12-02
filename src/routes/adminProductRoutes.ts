import { Router } from 'express';
import { AdminProductController } from '../controllers/adminProductController';
import { adminAuthMiddleware, requireAdminRole } from '../middleware/adminAuthMiddleware';
import { upload, handleUploadErrors } from '../middleware/uploadMiddleware';

const router = Router();

// Apply admin authentication & base role guard to all product operations
router.use(adminAuthMiddleware);
router.use(requireAdminRole('superadmin', 'admin', 'manager', 'support'));

// Multipart image upload endpoints (must be defined before parameterized /:id routes)
router.post('/upload-images', requireAdminRole('superadmin', 'admin', 'manager'), handleUploadErrors(upload.array('images', 8)), AdminProductController.uploadImages);
router.post('/upload-image', requireAdminRole('superadmin', 'admin', 'manager'), handleUploadErrors(upload.single('image')), AdminProductController.uploadSingleImage);
router.post('/upload', requireAdminRole('superadmin', 'admin', 'manager'), handleUploadErrors(upload.array('images', 8)), AdminProductController.uploadImages);

// Category & Subcategory metadata routes (Must be mounted before parameterized /:id)
router.get('/categories', AdminProductController.getCategories);
router.get('/categories/:slug/subcategories', AdminProductController.getSubCategories);

// Product list endpoints (standard and legacy alias)
router.get('/product-list', AdminProductController.listProducts);
router.get('/', AdminProductController.listProducts);

// Single product management
router.get('/:id', AdminProductController.getProductById);
router.post('/', requireAdminRole('superadmin', 'admin', 'manager'), AdminProductController.createProduct);
router.put('/:id', requireAdminRole('superadmin', 'admin', 'manager'), AdminProductController.updateProduct);
router.patch('/:id/status', requireAdminRole('superadmin', 'admin', 'manager'), AdminProductController.toggleStatus);
router.patch('/:id/activate', requireAdminRole('superadmin', 'admin', 'manager'), (req, res) => {
  req.body = { ...req.body, is_active: true };
  AdminProductController.toggleStatus(req, res);
});
router.patch('/:id/deactivate', requireAdminRole('superadmin', 'admin', 'manager'), (req, res) => {
  req.body = { ...req.body, is_active: false };
  AdminProductController.toggleStatus(req, res);
});
router.delete('/:id', requireAdminRole('superadmin', 'admin'), AdminProductController.deleteProduct);

export default router;
