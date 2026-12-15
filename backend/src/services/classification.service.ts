/**
 * Classification Service - User Type Classification
 *
 * Classifies users as 'user' (internal) or 'guest' (external)
 * based on their email domain matching organization domains.
 */

import { db } from '../database/connection.js'
import { domainService } from './domain.service.js'
import { logger } from '../utils/logger.js'

export type UserClassification = 'user' | 'guest'

export interface ClassificationResult {
  userType: UserClassification
  reason: string
  matchedDomain?: string
  isOrgDomain: boolean
}

export class ClassificationService {
  /**
   * Extract domain from email address
   */
  getEmailDomain(email: string): string {
    const parts = email.split('@')
    if (parts.length !== 2) {
      throw new Error(`Invalid email format: ${email}`)
    }
    return parts[1].toLowerCase()
  }

  /**
   * Classify an email address based on organization domains
   */
  async classifyEmail(organizationId: string, email: string): Promise<ClassificationResult> {
    const domain = this.getEmailDomain(email)

    // Get active organization domains
    const orgDomains = await domainService.getActiveDomains(organizationId)

    // Check if domain matches any org domain
    const isOrgDomain = orgDomains.includes(domain)

    if (isOrgDomain) {
      return {
        userType: 'user',
        reason: 'Email domain matches organization domain',
        matchedDomain: domain,
        isOrgDomain: true
      }
    }

    return {
      userType: 'guest',
      reason: 'Email domain is external to organization',
      isOrgDomain: false
    }
  }

  /**
   * Classify multiple emails at once (batch operation)
   */
  async classifyEmails(organizationId: string, emails: string[]): Promise<Map<string, ClassificationResult>> {
    const orgDomains = await domainService.getActiveDomains(organizationId)
    const results = new Map<string, ClassificationResult>()

    for (const email of emails) {
      try {
        const domain = this.getEmailDomain(email)
        const isOrgDomain = orgDomains.includes(domain)

        results.set(email, {
          userType: isOrgDomain ? 'user' : 'guest',
          reason: isOrgDomain
            ? 'Email domain matches organization domain'
            : 'Email domain is external to organization',
          matchedDomain: isOrgDomain ? domain : undefined,
          isOrgDomain
        })
      } catch (error) {
        results.set(email, {
          userType: 'guest',
          reason: 'Invalid email format',
          isOrgDomain: false
        })
      }
    }

    return results
  }

  /**
   * Reclassify all users in an organization based on current domains
   * Call this after adding/removing domains
   */
  async reclassifyOrganizationUsers(organizationId: string): Promise<{ updated: number }> {
    const orgDomains = await domainService.getActiveDomains(organizationId)

    if (orgDomains.length === 0) {
      logger.warn('No active domains found for reclassification', { organizationId })
      return { updated: 0 }
    }

    // Build domain list for SQL IN clause
    const domainPlaceholders = orgDomains.map((_, i) => `$${i + 2}`).join(', ')

    // Domain reclassification ONLY flips the guest flag
    // (helios_person_details.is_guest) of people the directory types as staff
    // or guest. Contacts and Helios-native ('local') people are deliberate
    // classifications, not domain-derived, and are never touched. The view's
    // user_type is derived from the person and their platform accounts.

    // People on an org domain that were flagged as guests are no longer guests.
    const userResult = await db.query(
      `UPDATE helios_person_details d
          SET is_guest = false, updated_at = now()
         FROM person_directory pd
        WHERE pd.id = d.person_id
          AND pd.organization_id = $1
          AND pd.user_type IN ('staff', 'guest')
          AND d.is_guest
          AND LOWER(SPLIT_PART(pd.email, '@', 2)) IN (${domainPlaceholders})`,
      [organizationId, ...orgDomains]
    )

    // People NOT on an org domain that are not flagged become guests.
    const guestResult = await db.query(
      `INSERT INTO helios_person_details (person_id, is_guest)
       SELECT pd.id, true
         FROM person_directory pd
        WHERE pd.organization_id = $1
          AND pd.user_type = 'staff'
          AND NOT pd.is_guest
          AND LOWER(SPLIT_PART(pd.email, '@', 2)) NOT IN (${domainPlaceholders})
       ON CONFLICT (person_id) DO UPDATE SET is_guest = true, updated_at = now()`,
      [organizationId, ...orgDomains]
    )

    const totalUpdated = (userResult.rowCount || 0) + (guestResult.rowCount || 0)

    logger.info('Reclassified organization users', {
      organizationId,
      usersUpdated: userResult.rowCount,
      guestsUpdated: guestResult.rowCount
    })

    return { updated: totalUpdated }
  }

  /**
   * Get classification for a user by ID
   */
  async getUserClassification(userId: string): Promise<ClassificationResult | null> {
    const result = await db.query(
      `SELECT pd.email, pd.organization_id, pd.user_type
       FROM person_directory pd
       WHERE pd.id = $1`,
      [userId]
    )

    if (result.rows.length === 0) {
      return null
    }

    const { email, organization_id } = result.rows[0]
    return this.classifyEmail(organization_id, email)
  }
}

export const classificationService = new ClassificationService()
