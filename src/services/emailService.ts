import crypto from 'crypto';
import { SMTPClient } from 'smtp-client';

declare module 'smtp-client' {
  interface SMTPClient {
    on(event: string, listener: (...args: any[]) => void): this;
  }
  interface SMTPClientOptions {
    secure?: boolean;
    timeout?: number;
    servername?: string;
  }
}

const GMAIL_SMTP_HOST = 'smtp.gmail.com';
const GMAIL_SMTP_PORT = 465;
const DEFAULT_SMTP_TIMEOUT_MS = 15000;
const DEFAULT_FROM_NAME = 'The Gifted Pencil';

export interface EmailAttachmentPayload {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface OtpEmailOptions {
  to: string;
  name?: string;
  otp: string;
  expiresInMinutes?: number;
}

export interface SendEmailResult {
  success: true;
  messageId: string;
}

interface ResolvedEmailConfig {
  user: string;
  appPassword: string;
  fromName: string;
}

export class EmailService {
  /**
   * Read and validate required Gmail SMTP configuration from environment variables.
   */
  private static getConfig(): ResolvedEmailConfig {
    const user = (process.env.GMAIL_USER || '').trim();
    const appPassword = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
    const fromName = (process.env.EMAIL_FROM_NAME || DEFAULT_FROM_NAME).trim() || DEFAULT_FROM_NAME;

    if (!user || !appPassword) {
      const err: any = new Error(
        'Email delivery service is not configured on the server (missing GMAIL_USER or GMAIL_APP_PASSWORD).'
      );
      err.statusCode = 500;
      err.code = 'EMAIL_NOT_CONFIGURED';
      throw err;
    }

    return { user, appPassword, fromName };
  }

  /**
   * Check whether Gmail SMTP credentials are configured without exposing values.
   */
  public static isConfigured(): boolean {
    const user = (process.env.GMAIL_USER || '').trim();
    const appPassword = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
    return Boolean(user && appPassword);
  }

  /**
   * Strip CR/LF characters to prevent SMTP header injection.
   */
  private static sanitizeHeaderValue(value: string): string {
    return String(value || '').replace(/[\r\n]+/g, ' ').trim();
  }

  /**
   * Escape HTML special characters before interpolating user values into email markup.
   */
  private static escapeHtml(value: string): string {
    return String(value || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * Wrap base64 payload to 76-character CRLF lines per RFC 2045.
   */
  private static toBase64MimeBody(content: string): string {
    const encoded = Buffer.from(content, 'utf8').toString('base64');
    return encoded.replace(/.{1,76}/g, '$&\r\n').replace(/\r\n$/, '');
  }

  /**
   * Encode header text in RFC 2047 UTF-8 Base64 format.
   */
  private static encodeUtf8Header(value: string): string {
    const clean = this.sanitizeHeaderValue(value);
    return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
  }

  /**
   * Build a multipart/alternative RFC 5322 email payload with plain-text and HTML parts.
   */
  private static buildRawMimeMessage(params: {
    fromName: string;
    fromEmail: string;
    toEmail: string;
    subject: string;
    text: string;
    html: string;
    messageId: string;
  }): string {
    const boundary = `tgp_${crypto.randomBytes(12).toString('hex')}`;
    const safeFromName = this.encodeUtf8Header(params.fromName);
    const safeFromEmail = this.sanitizeHeaderValue(params.fromEmail);
    const safeToEmail = this.sanitizeHeaderValue(params.toEmail);
    const encodedSubject = this.encodeUtf8Header(params.subject);

    const lines = [
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${params.messageId}`,
      `MIME-Version: 1.0`,
      `From: ${safeFromName} <${safeFromEmail}>`,
      `To: <${safeToEmail}>`,
      `Subject: ${encodedSubject}`,
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      ``,
      `--${boundary}`,
      `Content-Type: text/plain; charset="UTF-8"`,
      `Content-Transfer-Encoding: base64`,
      ``,
      this.toBase64MimeBody(params.text),
      `--${boundary}`,
      `Content-Type: text/html; charset="UTF-8"`,
      `Content-Transfer-Encoding: base64`,
      ``,
      this.toBase64MimeBody(params.html),
      `--${boundary}--`,
      ``
    ];

    return lines.join('\r\n');
  }

  /**
   * Redact any accidental credential tokens or passwords from error strings before logging.
   */
  private static sanitizeErrorForLog(error: unknown, config?: ResolvedEmailConfig): string {
    const raw = error instanceof Error ? error.message : String(error || 'Unknown SMTP error');
    let sanitized = raw;

    if (config?.appPassword) {
      sanitized = sanitized.split(config.appPassword).join('[REDACTED]');
      const appPassB64 = Buffer.from(config.appPassword, 'utf8').toString('base64');
      sanitized = sanitized.split(appPassB64).join('[REDACTED]');
    }
    if (config?.user && config?.appPassword) {
      const plainToken = Buffer.from(`\u0000${config.user}\u0000${config.appPassword}`, 'utf8').toString('base64');
      sanitized = sanitized.split(plainToken).join('[REDACTED]');
    }

    return sanitized;
  }

  /**
   * Send an email over implicit SSL (port 465) via Gmail SMTP using smtp-client.
   */
  public static async sendEmail(payload: EmailAttachmentPayload): Promise<SendEmailResult> {
    const config = this.getConfig();
    const toEmail = this.sanitizeHeaderValue(payload.to).toLowerCase();

    if (!toEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(toEmail)) {
      const err: any = new Error('A valid recipient email address is required.');
      err.statusCode = 400;
      throw err;
    }

    const domainPart = config.user.split('@')[1] || 'thegiftedpencil.com';
    const messageId = `<${crypto.randomUUID()}@${domainPart}>`;

    const rawMime = this.buildRawMimeMessage({
      fromName: config.fromName,
      fromEmail: config.user,
      toEmail,
      subject: payload.subject,
      text: payload.text,
      html: payload.html,
      messageId
    });

    const client = new SMTPClient({
      host: GMAIL_SMTP_HOST,
      port: GMAIL_SMTP_PORT,
      secure: true,
      servername: GMAIL_SMTP_HOST,
      timeout: DEFAULT_SMTP_TIMEOUT_MS
    });

    // Prevent unhandled EventEmitter crashes if the socket errors mid-session
    client.on('error', () => {});

    try {
      await client.connect({ timeout: DEFAULT_SMTP_TIMEOUT_MS });
      await client.ehlo({ timeout: DEFAULT_SMTP_TIMEOUT_MS });

      const authMechanisms = client.getAuthMechanisms();
      if (authMechanisms.includes('PLAIN')) {
        await client.authPlain({
          username: config.user,
          password: config.appPassword,
          timeout: DEFAULT_SMTP_TIMEOUT_MS
        });
      } else if (authMechanisms.includes('LOGIN')) {
        await client.authLogin({
          username: config.user,
          password: config.appPassword,
          timeout: DEFAULT_SMTP_TIMEOUT_MS
        });
      } else {
        throw new Error('SMTP server did not advertise PLAIN or LOGIN authentication.');
      }

      await client.mail({ from: config.user, timeout: DEFAULT_SMTP_TIMEOUT_MS });
      await client.rcpt({ to: toEmail, timeout: DEFAULT_SMTP_TIMEOUT_MS });
      await client.data(rawMime, {
        sourceSize: Buffer.byteLength(rawMime, 'utf8'),
        timeout: DEFAULT_SMTP_TIMEOUT_MS
      });

      return {
        success: true,
        messageId
      };
    } catch (error: any) {
      const safeDetail = this.sanitizeErrorForLog(error, config);
      console.error(`[EmailService Error]: Failed to deliver email (${safeDetail})`);

      const err: any = new Error('Unable to send verification email at the moment. Please try again later.');
      err.statusCode = 502;
      err.code = 'EMAIL_DELIVERY_FAILED';
      throw err;
    } finally {
      try {
        await client.quit({ timeout: 3000 });
      } catch {
        // Ignore quit errors on already-closed or failed sockets
      }
      try {
        await client.close({ timeout: 3000 });
      } catch {
        // Ensure socket cleanup never masks the primary operation
      }
    }
  }

  /**
   * Render shared HTML email layout for The Gifted Pencil transactional OTP emails.
   */
  private static buildOtpEmailHtml(params: {
    heading: string;
    greeting: string;
    intro: string;
    otp: string;
    expiresInMinutes: number;
    securityNote: string;
  }): string {
    const safeHeading = this.escapeHtml(params.heading);
    const safeGreeting = this.escapeHtml(params.greeting);
    const safeIntro = this.escapeHtml(params.intro);
    const safeOtp = this.escapeHtml(params.otp);
    const safeNote = this.escapeHtml(params.securityNote);

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeHeading}</title>
</head>
<body style="margin:0;padding:0;background-color:#FDF8F5;font-family:'Segoe UI',Arial,sans-serif;color:#2C1810;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;background-color:#FFFFFF;border-radius:12px;border:1px solid #EFE4DE;overflow:hidden;">
          <tr>
            <td style="background-color:#7E3540;padding:24px 28px;text-align:center;">
              <h1 style="margin:0;font-size:22px;font-weight:600;color:#FFFFFF;letter-spacing:0.4px;">The Gifted Pencil</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:32px 28px;">
              <h2 style="margin:0 0 12px;font-size:20px;color:#7E3540;">${safeHeading}</h2>
              <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#4A352D;">${safeGreeting}</p>
              <p style="margin:0 0 24px;font-size:15px;line-height:1.6;color:#4A352D;">${safeIntro}</p>
              <div style="background-color:#FDF8F5;border:1px dashed #C79A9F;border-radius:8px;padding:18px;text-align:center;margin:0 0 24px;">
                <span style="display:inline-block;font-size:32px;font-weight:700;letter-spacing:8px;color:#7E3540;font-family:'Courier New',monospace;">${safeOtp}</span>
              </div>
              <p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:#6B544C;">
                This verification code will expire in <strong>${params.expiresInMinutes} minutes</strong>.
              </p>
              <p style="margin:0;font-size:13px;line-height:1.6;color:#856F68;">${safeNote}</p>
            </td>
          </tr>
          <tr>
            <td style="background-color:#FAF3EF;padding:16px 28px;text-align:center;border-top:1px solid #EFE4DE;">
              <p style="margin:0;font-size:12px;color:#856F68;">&copy; ${new Date().getFullYear()} The Gifted Pencil. All rights reserved.</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
  }

  /**
   * Send a Registration Verification OTP email (plain-text + HTML).
   */
  public static async sendRegistrationOtpEmail(options: OtpEmailOptions): Promise<SendEmailResult> {
    const expiresInMinutes = options.expiresInMinutes ?? 5;
    const displayName = options.name?.trim() || 'there';
    const subject = 'Verify Your Email Address - The Gifted Pencil';

    const text = [
      `Hi ${displayName},`,
      ``,
      `Thank you for registering with The Gifted Pencil!`,
      `Use the following verification code to complete your account registration:`,
      ``,
      `Verification Code: ${options.otp}`,
      ``,
      `This code is valid for ${expiresInMinutes} minutes. Do not share it with anyone.`,
      `If you did not initiate this registration, you can safely ignore this email.`,
      ``,
      `Warm regards,`,
      `The Gifted Pencil`
    ].join('\n');

    const html = this.buildOtpEmailHtml({
      heading: 'Verify Your Email Address',
      greeting: `Hi ${displayName},`,
      intro: 'Thank you for registering with The Gifted Pencil. Please enter the verification code below to complete your sign-up:',
      otp: options.otp,
      expiresInMinutes,
      securityNote: 'For your security, never share this code with anyone. If you did not create an account, you can safely ignore this email.'
    });

    return this.sendEmail({
      to: options.to,
      subject,
      text,
      html
    });
  }

  /**
   * Send a Forgot-Password Verification OTP email (plain-text + HTML).
   */
  public static async sendPasswordResetOtpEmail(options: OtpEmailOptions): Promise<SendEmailResult> {
    const expiresInMinutes = options.expiresInMinutes ?? 5;
    const displayName = options.name?.trim() || 'there';
    const subject = 'Password Reset Verification Code - The Gifted Pencil';

    const text = [
      `Hi ${displayName},`,
      ``,
      `We received a request to reset the password for your The Gifted Pencil account.`,
      `Use the following verification code to proceed:`,
      ``,
      `Password Reset Code: ${options.otp}`,
      ``,
      `This code is valid for ${expiresInMinutes} minutes. Do not share it with anyone.`,
      `If you did not request a password reset, please ignore this email—your account remains secure.`,
      ``,
      `Warm regards,`,
      `The Gifted Pencil`
    ].join('\n');

    const html = this.buildOtpEmailHtml({
      heading: 'Password Reset Verification',
      greeting: `Hi ${displayName},`,
      intro: 'We received a request to reset your password. Enter the verification code below to continue:',
      otp: options.otp,
      expiresInMinutes,
      securityNote: 'If you did not request a password reset, please ignore this email. Your existing password will remain unchanged.'
    });

    return this.sendEmail({
      to: options.to,
      subject,
      text,
      html
    });
  }

  /**
   * Send a formatted Contact Us enquiry notification to the admin inbox.
   */
  public static async sendContactEnquiryNotification(enquiry: {
    id: string;
    name: string;
    email: string;
    phone?: string;
    subject?: string;
    enquiryType?: string;
    message: string;
    createdAt: string;
  }): Promise<SendEmailResult> {
    const adminInbox = 'thegiftedpenciladmin@gmail.com';
    const cleanSubject = this.sanitizeHeaderValue(
      enquiry.subject || enquiry.enquiryType || 'General Enquiry'
    );
    const cleanName = this.sanitizeHeaderValue(enquiry.name);
    const cleanEmail = this.sanitizeHeaderValue(enquiry.email);
    const cleanPhone = this.sanitizeHeaderValue(enquiry.phone || 'Not provided');
    const submittedAt = new Date(enquiry.createdAt).toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'short'
    });

    const subject = `New Contact Enquiry (#${enquiry.id}): ${cleanSubject}`;
    const text = [
      `New Contact Enquiry Received — The Gifted Pencil`,
      ``,
      `Enquiry ID: #${enquiry.id}`,
      `Customer Name: ${cleanName}`,
      `Email: ${cleanEmail}`,
      `Phone: ${cleanPhone}`,
      `Subject: ${cleanSubject}`,
      `Submitted At: ${submittedAt} (${enquiry.createdAt})`,
      ``,
      `Message:`,
      enquiry.message
    ].join('\n');

    const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /></head>
<body style="margin:0;padding:0;background-color:#FAF6F0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#2E1C1A;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:580px;background-color:#FFFFFF;border-radius:12px;border:1px solid #EBD7CE;overflow:hidden;">
          <tr>
            <td style="background-color:#6B232C;padding:20px 24px;">
              <h1 style="margin:0;color:#FFFFFF;font-size:18px;font-weight:700;">New Contact Enquiry (#${this.escapeHtml(enquiry.id)})</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:24px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="6" style="font-size:14px;border-collapse:collapse;">
                <tr><td style="color:#6E5A57;width:140px;"><strong>Customer Name</strong></td><td>${this.escapeHtml(cleanName)}</td></tr>
                <tr><td style="color:#6E5A57;"><strong>Email</strong></td><td>${this.escapeHtml(cleanEmail)}</td></tr>
                <tr><td style="color:#6E5A57;"><strong>Phone</strong></td><td>${this.escapeHtml(cleanPhone)}</td></tr>
                <tr><td style="color:#6E5A57;"><strong>Subject</strong></td><td>${this.escapeHtml(cleanSubject)}</td></tr>
                <tr><td style="color:#6E5A57;"><strong>Submitted At</strong></td><td>${this.escapeHtml(submittedAt)} IST</td></tr>
              </table>
              <div style="margin-top:18px;padding:14px 16px;background-color:#FAF6F0;border:1px solid #EBD7CE;border-radius:8px;">
                <p style="margin:0 0 6px;font-size:12px;font-weight:700;color:#6B232C;text-transform:uppercase;">Message</p>
                <p style="margin:0;font-size:14px;line-height:1.6;white-space:pre-wrap;">${this.escapeHtml(enquiry.message)}</p>
              </div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

    return this.sendEmail({
      to: adminInbox,
      subject,
      text,
      html
    });
  }
}
