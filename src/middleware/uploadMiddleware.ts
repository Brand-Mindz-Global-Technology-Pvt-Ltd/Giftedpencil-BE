import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { Request, Response, NextFunction, RequestHandler } from 'express';

// Ensure uploads/products directory exists
const UPLOADS_DIR = path.resolve(__dirname, '../../uploads/products');
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// Allowed image MIME types & matching extensions
const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif'
};
const ALLOWED_MIME_TYPES = Object.keys(MIME_TO_EXT);
const ALLOWED_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif'];

// Configure disk storage
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, UPLOADS_DIR);
  },
  filename: (_req, file, cb) => {
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    const rawExt = path.extname(file.originalname).toLowerCase();
    const safeExt = ALLOWED_EXTENSIONS.includes(rawExt)
      ? rawExt
      : (MIME_TO_EXT[file.mimetype.toLowerCase()] || '.png');
    cb(null, `product-${uniqueSuffix}${safeExt}`);
  }
});

// Configure file filter requiring BOTH allowed MIME and allowed extension
const fileFilter = (_req: Request, file: Express.Multer.File, cb: multer.FileFilterCallback) => {
  const mime = file.mimetype.toLowerCase();
  const ext = path.extname(file.originalname).toLowerCase();
  if (ALLOWED_MIME_TYPES.includes(mime) && ALLOWED_EXTENSIONS.includes(ext)) {
    cb(null, true);
  } else {
    cb(new Error('Only raster image files (JPEG, PNG, WEBP, GIF, AVIF) are allowed.'));
  }
};

// Multer instance with 10MB file size limit and up to 8 files
export const upload = multer({
  storage,
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB per file
    files: 8
  },
  fileFilter
});

// Error handling wrapper middleware
export const handleUploadErrors = (middleware: RequestHandler): RequestHandler => {
  return (req: Request, res: Response, next: NextFunction): void => {
    middleware(req, res, (err: any) => {
      if (!err) {
        return next();
      }

      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          res.status(400).json({
            success: false,
            message: 'File size exceeds 10MB limit. Please upload a smaller image.'
          });
          return;
        }
        if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
          res.status(400).json({
            success: false,
            message: 'Maximum 8 images allowed per product.'
          });
          return;
        }
        res.status(400).json({
          success: false,
          message: `Upload error: ${err.message}`
        });
        return;
      }

      res.status(400).json({
        success: false,
        message: err.message || 'Image upload failed'
      });
    });
  };
};
