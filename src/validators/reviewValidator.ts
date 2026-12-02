import { ValidationError, ValidationResult } from './addressValidator';

export const REVIEW_TEXT_MAX_LENGTH = 2000;
export const ADMIN_NOTE_MAX_LENGTH = 500;

export class ReviewValidator {
  public static validateCreateReview(input: any): ValidationResult {
    const errors: ValidationError[] = [];

    if (!input || typeof input !== 'object') {
      return {
        isValid: false,
        errors: [{ field: 'body', message: 'Review payload must be provided as a JSON object.' }]
      };
    }

    const orderId = Number(input.orderId);
    if (!Number.isInteger(orderId) || orderId <= 0) {
      errors.push({ field: 'orderId', message: 'A valid numeric order ID is required.' });
    }

    const productId = Number(input.productId);
    if (!Number.isInteger(productId) || productId <= 0) {
      errors.push({ field: 'productId', message: 'A valid numeric product ID is required.' });
    }

    const rating = Number(input.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      errors.push({ field: 'rating', message: 'Rating must be a whole number from 1 to 5.' });
    }

    if (typeof input.reviewText !== 'string' || !input.reviewText.trim()) {
      errors.push({ field: 'reviewText', message: 'Please write your review feedback.' });
    } else if (input.reviewText.trim().length > REVIEW_TEXT_MAX_LENGTH) {
      errors.push({
        field: 'reviewText',
        message: `Review feedback must not exceed ${REVIEW_TEXT_MAX_LENGTH} characters.`
      });
    }

    return {
      isValid: errors.length === 0,
      errors
    };
  }

  public static validateAdminModerationNote(adminNote: unknown): ValidationResult {
    const errors: ValidationError[] = [];
    if (adminNote !== undefined && adminNote !== null) {
      if (typeof adminNote !== 'string') {
        errors.push({ field: 'adminNote', message: 'Admin note must be a string.' });
      } else if (adminNote.trim().length > ADMIN_NOTE_MAX_LENGTH) {
        errors.push({
          field: 'adminNote',
          message: `Admin note must not exceed ${ADMIN_NOTE_MAX_LENGTH} characters.`
        });
      }
    }

    return {
      isValid: errors.length === 0,
      errors
    };
  }
}
