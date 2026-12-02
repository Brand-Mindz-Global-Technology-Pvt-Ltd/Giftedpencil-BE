import { Request, Response } from 'express';
import { AdminService } from '../services/adminService';
import { addToBlocklist } from '../utils/tokenBlocklist';

function isSelfAdminTarget(req: Request, rawId?: string | string[]): {
  authorized: boolean;
  targetAdminId: string | number;
} {
  const admin = req.admin;
  if (!admin) {
    return { authorized: false, targetAdminId: '' };
  }

  const normalizedRaw = Array.isArray(rawId) ? rawId[0] : rawId;
  const cleanTarget = (normalizedRaw || '').trim();
  if (!cleanTarget) {
    return { authorized: true, targetAdminId: admin.id };
  }

  const matchesSelf =
    cleanTarget === String(admin.id) ||
    (Boolean(admin.admin_uuid) && cleanTarget === String(admin.admin_uuid));

  return {
    authorized: matchesSelf,
    targetAdminId: matchesSelf ? admin.id : cleanTarget
  };
}

export class AdminController {
  /**
   * POST /api/admin/auth/login or POST /auth/login
   * Authenticate admin user
   * Response matches frontend expected structure: { success: true, token, admin: { id, username, email, role } }
   */
  public static login = async (req: Request, res: Response): Promise<void> => {
    try {
      const { email, password } = req.body;
      const result = await AdminService.login({ email, password });

      res.status(200).json({
        success: true,
        status: 'success',
        message: 'Login successful.',
        token: result.token,
        admin: result.admin,
        data: {
          token: result.token,
          admin: result.admin
        }
      });
    } catch (error: any) {
      const statusCode = error.statusCode || 500;
      res.status(statusCode).json({
        success: false,
        status: 'error',
        message: error.message || 'Login failed.'
      });
    }
  };

  /**
   * POST /api/admin/auth/register or POST /auth/register
   * Create admin account
   */
  public static register = async (req: Request, res: Response): Promise<void> => {
    try {
      const { username, email, password, full_name, name, role } = req.body;
      const result = await AdminService.register({
        username: username || email?.split('@')[0],
        email,
        password,
        full_name: full_name || name || username,
        role: role || 'admin'
      });

      res.status(201).json({
        success: true,
        status: 'success',
        message: result.message,
        admin: result.admin,
        data: {
          admin: result.admin
        }
      });
    } catch (error: any) {
      const statusCode = error.statusCode || 500;
      res.status(statusCode).json({
        success: false,
        status: 'error',
        message: error.message || 'Registration failed.'
      });
    }
  };

  /**
   * POST /api/admin/auth/logout
   * Revoke current admin JWT token
   */
  public static logout = async (req: Request, res: Response): Promise<void> => {
    const token =
      req.adminToken ||
      (req.headers.authorization?.startsWith('Bearer ')
        ? req.headers.authorization.split(' ')[1]?.trim()
        : '');

    if (token) {
      addToBlocklist(token);
    }

    res.status(200).json({
      success: true,
      status: 'success',
      message: 'Logged out successfully.'
    });
  };

  /**
   * GET /api/admin/profile/:id or GET /admin/:adminId/profile
   * Return authenticated admin profile (self only, or superadmin)
   */
  public static getProfile = async (req: Request, res: Response): Promise<void> => {
    try {
      const rawId = req.params.id || req.params.adminId;
      const { authorized, targetAdminId } = isSelfAdminTarget(req, rawId);

      if (!req.admin) {
        res.status(401).json({
          success: false,
          status: 'error',
          message: 'Admin authentication required.'
        });
        return;
      }

      if (!authorized && req.admin.role !== 'superadmin') {
        res.status(403).json({
          success: false,
          status: 'error',
          message: 'Forbidden. You can only access your own admin profile.'
        });
        return;
      }

      const profile = await AdminService.getProfile(targetAdminId || req.admin.id);
      const nameParts = (profile.full_name || '').trim().split(' ');
      const firstName = nameParts[0] || profile.username;
      const lastName = nameParts.slice(1).join(' ');

      const enrichedProfile = {
        ...profile,
        firstName,
        lastName,
        profile: {
          firstName,
          lastName,
          email: profile.email,
          phone: '',
          gender: ''
        }
      };

      res.status(200).json({
        success: true,
        status: 'success',
        admin: enrichedProfile,
        profile: enrichedProfile.profile,
        data: enrichedProfile
      });
    } catch (error: any) {
      const statusCode = error.statusCode || 500;
      res.status(statusCode).json({
        success: false,
        status: 'error',
        message: error.message || 'Failed to retrieve profile.'
      });
    }
  };

  /**
   * PUT /api/admin/auth/profile/:id or PUT /admin/:adminId/profile
   * Update admin profile
   */
  public static updateProfile = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.admin) {
        res.status(401).json({
          success: false,
          status: 'error',
          message: 'Admin authentication required.'
        });
        return;
      }

      const rawId = req.params.id || req.params.adminId;
      const { authorized, targetAdminId } = isSelfAdminTarget(req, rawId);

      if (!authorized && req.admin.role !== 'superadmin') {
        res.status(403).json({
          success: false,
          status: 'error',
          message: 'Forbidden. You can only update your own admin profile.'
        });
        return;
      }

      const adminId = targetAdminId || req.admin.id;
      if (!adminId) {
        res.status(400).json({
          success: false,
          status: 'error',
          message: 'Admin ID is required.'
        });
        return;
      }

      const { firstName, lastName, full_name, name, email, username } = req.body;
      let finalFullName: string | undefined = undefined;
      if (full_name !== undefined) {
        finalFullName = full_name;
      } else if (firstName !== undefined || lastName !== undefined) {
        finalFullName = `${firstName || ''} ${lastName || ''}`.trim();
      } else if (name !== undefined) {
        finalFullName = name;
      }

      let avatarUrl: string | undefined = undefined;
      if (req.file) {
        avatarUrl = `/uploads/avatars/${req.file.filename}`;
      } else if (typeof req.body.avatar_url === 'string' && req.body.avatar_url.trim()) {
        const candidateUrl = req.body.avatar_url.trim();
        if (candidateUrl.startsWith('/uploads/') || /^https?:\/\//i.test(candidateUrl)) {
          avatarUrl = candidateUrl;
        }
      }

      const updated = await AdminService.updateProfile(adminId, {
        full_name: finalFullName,
        email,
        username,
        avatar_url: avatarUrl
      });

      const nameParts = (updated.full_name || '').trim().split(' ');
      const resFirstName = nameParts[0] || updated.username;
      const resLastName = nameParts.slice(1).join(' ');

      let parsedSocialLinks: Record<string, any> = {};
      if (req.body.socialLinks) {
        if (typeof req.body.socialLinks === 'string') {
          try {
            parsedSocialLinks = JSON.parse(req.body.socialLinks);
          } catch {
            parsedSocialLinks = {};
          }
        } else if (typeof req.body.socialLinks === 'object') {
          parsedSocialLinks = req.body.socialLinks;
        }
      }

      const enrichedProfile = {
        ...updated,
        firstName: resFirstName,
        lastName: resLastName,
        profile: {
          firstName: resFirstName,
          lastName: resLastName,
          email: updated.email,
          phone: req.body.phone || '',
          socialLinks: parsedSocialLinks
        }
      };

      res.status(200).json({
        success: true,
        status: 'success',
        message: 'Profile updated successfully.',
        admin: enrichedProfile,
        profile: enrichedProfile.profile,
        data: enrichedProfile
      });
    } catch (error: any) {
      const statusCode = error.statusCode || 500;
      res.status(statusCode).json({
        success: false,
        status: 'error',
        message: error.message || 'Failed to update profile.'
      });
    }
  };

  /**
   * PUT /api/admin/auth/change-password or PUT /admin/:adminId/change-password
   */
  public static changePassword = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.admin) {
        res.status(401).json({
          success: false,
          status: 'error',
          message: 'Admin authentication required.'
        });
        return;
      }

      const rawId = req.params.id || req.params.adminId;
      const { authorized } = isSelfAdminTarget(req, rawId);

      if (!authorized) {
        res.status(403).json({
          success: false,
          status: 'error',
          message: 'Forbidden. You can only change your own password.'
        });
        return;
      }

      const currentPassword = req.body.currentPassword || req.body.oldPassword;
      const newPassword = req.body.newPassword || req.body.password;

      if (!currentPassword || !String(currentPassword).trim()) {
        res.status(400).json({
          success: false,
          status: 'error',
          message: 'Current password is required.'
        });
        return;
      }

      if (!newPassword) {
        res.status(400).json({
          success: false,
          status: 'error',
          message: 'New password is required.'
        });
        return;
      }

      const result = await AdminService.changePassword(req.admin.id, currentPassword, newPassword);

      res.status(200).json({
        success: true,
        status: 'success',
        message: result.message
      });
    } catch (error: any) {
      const statusCode = error.statusCode || 500;
      res.status(statusCode).json({
        success: false,
        status: 'error',
        message: error.message || 'Failed to change password.'
      });
    }
  };

  /**
   * POST /api/admin/auth/forgot-password
   */
  public static forgotPassword = async (req: Request, res: Response): Promise<void> => {
    const { email } = req.body;
    if (!email) {
      res.status(400).json({
        success: false,
        status: 'error',
        message: 'Email address is required.'
      });
      return;
    }

    res.status(200).json({
      success: true,
      status: 'success',
      message: 'If that email exists in our system, a password reset link has been dispatched.'
    });
  };
}
