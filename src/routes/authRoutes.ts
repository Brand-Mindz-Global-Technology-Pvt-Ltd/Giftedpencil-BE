import { Router } from 'express';
import { AuthController } from '../controllers/authController';
import { authMiddleware } from '../middleware/authMiddleware';
import { authRateLimiter, otpRateLimiter } from '../middleware/rateLimitMiddleware';

const router = Router();

// POST /api/auth/register - Register new account (Rate Limited)
router.post('/register', authRateLimiter, AuthController.register);

// Email OTP Registration Endpoints (Rate Limited)
router.post('/register/initiate', otpRateLimiter, AuthController.initiateRegisterOtp);
router.post('/register/resend-otp', otpRateLimiter, AuthController.resendRegisterOtp);
router.post('/register/verify-otp', otpRateLimiter, AuthController.verifyRegisterOtp);

// Two-Step Email-Verified Registration Endpoints (Rate Limited)
router.post('/register/email/initiate', otpRateLimiter, AuthController.initiateEmailVerification);
router.post('/register/email/resend-otp', otpRateLimiter, AuthController.resendEmailVerificationOtp);
router.post('/register/email/verify-otp', otpRateLimiter, AuthController.verifyEmailVerificationOtp);
router.post('/register/complete', authRateLimiter, AuthController.completeVerifiedRegistration);

// POST /api/auth/login - Log in with email & password (Rate Limited)
router.post('/login', authRateLimiter, AuthController.login);

// POST /api/auth/google - Authenticate customer using Google ID Token (Rate Limited)
router.post('/google', authRateLimiter, AuthController.googleLogin);

// POST /api/auth/logout - Revoke active JWT
router.post('/logout', authMiddleware, AuthController.logout);

// POST /api/auth/forgot-password - Generate password reset token (Rate Limited)
router.post('/forgot-password', authRateLimiter, AuthController.forgotPassword);

// Email OTP Forgot Password Endpoints (Rate Limited)
router.post('/forgot-password/send-otp', otpRateLimiter, AuthController.sendForgotPasswordOtp);
router.post('/forgot-password/verify-otp', otpRateLimiter, AuthController.verifyForgotPasswordOtp);

// POST /api/auth/reset-password - Reset password using token (Rate Limited)
router.post('/reset-password', authRateLimiter, AuthController.resetPassword);

// GET /api/auth/me - Get current authenticated user details
router.get('/me', authMiddleware, AuthController.getMe);

export default router;
