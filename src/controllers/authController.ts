import { Request, Response } from 'express';
import { AuthService } from '../services/authService';
import { AuthValidator } from '../validators/authValidator';

export class AuthController {
  /**
   * POST /api/auth/register
   * Register a new customer account
   */
  public static register = async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await AuthService.register(req.body);
      res.status(201).json({
        status: 'success',
        message: result.message,
        user: result.user
      });
    } catch (error: any) {
      if (error.errors) {
        res.status(error.statusCode || 400).json({
          status: 'error',
          message: 'Validation failed',
          errors: error.errors
        });
        return;
      }

      res.status(error.statusCode || 400).json({
        status: 'error',
        message: error.message || 'Registration failed'
      });
    }
  };

  /**
   * POST /api/auth/login
   * Authenticate customer credentials and return JWT
   */
  public static login = async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await AuthService.login(req.body);
      res.status(200).json({
        status: 'success',
        message: 'Login successful.',
        token: result.token,
        token_type: result.token_type,
        expires_in: result.expires_in,
        user: result.user
      });
    } catch (error: any) {
      if (error.errors) {
        res.status(error.statusCode || 400).json({
          status: 'error',
          message: 'Validation failed',
          errors: error.errors
        });
        return;
      }

      res.status(error.statusCode || 401).json({
        status: 'error',
        message: error.message || 'Authentication failed'
      });
    }
  };

  /**
   * POST /api/auth/logout
   * Revoke current JWT token
   */
  public static logout = (req: Request, res: Response): void => {
    try {
      const token = req.token || req.headers.authorization?.split(' ')[1] || '';
      const result = AuthService.logout(token);
      res.status(200).json({
        status: 'success',
        message: result.message
      });
    } catch (error: any) {
      res.status(error.statusCode || 400).json({
        status: 'error',
        message: error.message || 'Logout failed'
      });
    }
  };

  /**
   * POST /api/auth/forgot-password
   * Request password reset token
   */
  public static forgotPassword = async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await AuthService.forgotPassword(req.body?.email);
      res.status(200).json({
        status: 'success',
        ...result
      });
    } catch (error: any) {
      if (error.errors) {
        res.status(error.statusCode || 400).json({
          status: 'error',
          message: 'Validation failed',
          errors: error.errors
        });
        return;
      }

      res.status(error.statusCode || 400).json({
        status: 'error',
        message: error.message || 'Failed to process password reset request'
      });
    }
  };

  /**
   * POST /api/auth/reset-password
   * Reset password using valid token
   */
  public static resetPassword = async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await AuthService.resetPassword(req.body);
      res.status(200).json({
        status: 'success',
        message: result.message
      });
    } catch (error: any) {
      if (error.errors) {
        res.status(error.statusCode || 400).json({
          status: 'error',
          message: 'Validation failed',
          errors: error.errors
        });
        return;
      }

      res.status(error.statusCode || 400).json({
        status: 'error',
        message: error.message || 'Failed to reset password'
      });
    }
  };

  /**
   * GET /api/auth/me
   * Return currently authenticated user profile
   */
  public static getMe = (req: Request, res: Response): void => {
    if (!req.user) {
      res.status(401).json({
        status: 'error',
        message: 'Not authenticated'
      });
      return;
    }

    res.status(200).json({
      status: 'success',
      user: req.user
    });
  };

  /**
   * POST /api/auth/google
   * Authenticate customer via Google ID Token
   */
  public static googleLogin = async (req: Request, res: Response): Promise<void> => {
    try {
      const validation = AuthValidator.validateGoogleAuth(req.body);
      if (!validation.isValid) {
        res.status(400).json({
          status: 'error',
          message: 'Validation failed',
          errors: validation.errors
        });
        return;
      }

      const result = await AuthService.loginWithGoogle(req.body.idToken);
      res.status(200).json({
        status: 'success',
        message: 'Google login successful.',
        token: result.token,
        token_type: result.token_type,
        expires_in: result.expires_in,
        user: result.user
      });
    } catch (error: any) {
      res.status(error.statusCode || 500).json({
        status: 'error',
        message: error.message || 'Google authentication failed',
        code: error.code
      });
    }
  };

  /**
   * Helper to format structured OTP error responses consistently
   */
  private static sendOtpError(res: Response, error: any, fallbackMessage: string): void {
    if (error.errors) {
      res.status(error.statusCode || 400).json({
        status: 'error',
        message: 'Validation failed',
        errors: error.errors
      });
      return;
    }

    const payload: Record<string, any> = {
      status: 'error',
      message: error.message || fallbackMessage
    };
    if (error.code) payload.code = error.code;
    if (error.field) payload.field = error.field;
    if (error.retryAfterSeconds !== undefined) payload.retryAfterSeconds = error.retryAfterSeconds;
    if (error.attemptsRemaining !== undefined) payload.attemptsRemaining = error.attemptsRemaining;

    res.status(error.statusCode || 400).json(payload);
  }

  /**
   * POST /api/auth/register/initiate
   * Stage manual registration and send 6-digit email OTP
   */
  public static initiateRegisterOtp = async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await AuthService.initiateRegistrationOtp(req.body);
      res.status(200).json({
        status: 'success',
        ...result
      });
    } catch (error: any) {
      AuthController.sendOtpError(res, error, 'Failed to initiate email verification');
    }
  };

  /**
   * POST /api/auth/register/resend-otp
   * Resend 6-digit registration OTP after 60-second cooldown
   */
  public static resendRegisterOtp = async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await AuthService.resendRegistrationOtp(req.body);
      res.status(200).json({
        status: 'success',
        ...result
      });
    } catch (error: any) {
      AuthController.sendOtpError(res, error, 'Failed to resend verification code');
    }
  };

  /**
   * POST /api/auth/register/verify-otp
   * Verify 6-digit registration OTP and create customer account
   */
  public static verifyRegisterOtp = async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await AuthService.verifyRegistrationOtp(req.body);
      res.status(201).json({
        status: 'success',
        message: result.message,
        token: result.token,
        token_type: result.token_type,
        expires_in: result.expires_in,
        user: result.user
      });
    } catch (error: any) {
      AuthController.sendOtpError(res, error, 'Failed to verify registration code');
    }
  };

  /**
   * POST /api/auth/forgot-password/send-otp
   * Send 6-digit forgot-password OTP via Gmail SMTP
   */
  public static sendForgotPasswordOtp = async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await AuthService.sendForgotPasswordOtp(req.body);
      res.status(200).json({
        status: 'success',
        ...result
      });
    } catch (error: any) {
      AuthController.sendOtpError(res, error, 'Failed to process password reset verification');
    }
  };

  /**
   * POST /api/auth/forgot-password/verify-otp
   * Verify 6-digit forgot-password OTP and return single-use reset token
   */
  public static verifyForgotPasswordOtp = async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await AuthService.verifyForgotPasswordOtp(req.body);
      res.status(200).json({
        status: 'success',
        ...result
      });
    } catch (error: any) {
      AuthController.sendOtpError(res, error, 'Failed to verify password reset code');
    }
  };

  /**
   * POST /api/auth/register/email/initiate
   * Step 1A: Validate name & email only and send 6-digit verification OTP
   */
  public static initiateEmailVerification = async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await AuthService.initiateEmailVerification(req.body);
      res.status(200).json({
        status: 'success',
        ...result
      });
    } catch (error: any) {
      AuthController.sendOtpError(res, error, 'Failed to initiate email verification');
    }
  };

  /**
   * POST /api/auth/register/email/resend-otp
   * Step 1B: Resend 6-digit email verification OTP after 60-second cooldown
   */
  public static resendEmailVerificationOtp = async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await AuthService.resendEmailVerificationOtp(req.body);
      res.status(200).json({
        status: 'success',
        ...result
      });
    } catch (error: any) {
      AuthController.sendOtpError(res, error, 'Failed to resend verification code');
    }
  };

  /**
   * POST /api/auth/register/email/verify-otp
   * Step 1C: Verify 6-digit email OTP and issue single-use email verification token
   */
  public static verifyEmailVerificationOtp = async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await AuthService.verifyEmailVerificationOtp(req.body);
      res.status(200).json({
        status: 'success',
        ...result
      });
    } catch (error: any) {
      AuthController.sendOtpError(res, error, 'Failed to verify email verification code');
    }
  };

  /**
   * POST /api/auth/register/complete
   * Step 2D: Validate verified email token + remaining details and create customer account
   */
  public static completeVerifiedRegistration = async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await AuthService.completeVerifiedRegistration(req.body);
      res.status(201).json({
        status: 'success',
        message: result.message,
        token: result.token,
        token_type: result.token_type,
        expires_in: result.expires_in,
        user: result.user
      });
    } catch (error: any) {
      AuthController.sendOtpError(res, error, 'Failed to complete account registration');
    }
  };
}
