import { ContactSubmission } from '../types';
import { ContactRepository } from '../repositories/contactRepository';
import { EmailService } from './emailService';

const notifiedEnquiryIds = new Set<string>();

export class ContactService {
  /**
   * Submit a new contact enquiry into MySQL and notify admin email safely.
   * Email failure never rolls back or deletes the saved enquiry.
   */
  public static async submitContact(data: {
    name: string;
    email: string;
    phone?: string;
    subject?: string;
    message: string;
    enquiry_type?: string;
  }): Promise<ContactSubmission> {
    const submission = await ContactRepository.createSubmission(data);

    if (submission?.id && !notifiedEnquiryIds.has(submission.id)) {
      notifiedEnquiryIds.add(submission.id);
      if (notifiedEnquiryIds.size > 1000) {
        const oldest = notifiedEnquiryIds.values().next().value;
        if (oldest !== undefined) notifiedEnquiryIds.delete(oldest);
      }

      if (!EmailService.isConfigured()) {
        console.warn(
          `[ContactService] Enquiry #${submission.id} saved, but admin email notification skipped (SMTP not configured).`
        );
      } else {
        try {
          await EmailService.sendContactEnquiryNotification({
            id: submission.id,
            name: submission.name,
            email: submission.email,
            phone: submission.phone,
            subject: submission.subject || data.subject,
            enquiryType: data.enquiry_type,
            message: submission.message,
            createdAt: submission.created_at
          });
        } catch (emailErr: unknown) {
          const safeMsg = emailErr instanceof Error ? emailErr.message : 'Unknown SMTP error';
          console.error(
            `[ContactService] Enquiry #${submission.id} saved, but admin email notification failed: ${safeMsg}`
          );
        }
      }
    }

    return submission;
  }

  /**
   * Retrieve all contact submissions from MySQL
   */
  public static async getAllSubmissions(): Promise<ContactSubmission[]> {
    const dbSubmissions = await ContactRepository.findAll();
    return dbSubmissions || [];
  }

  /**
   * Retrieve a specific submission by ID
   */
  public static async getSubmissionById(id: string): Promise<ContactSubmission | undefined> {
    const submission = await ContactRepository.findById(id);
    return submission || undefined;
  }
}
