import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { updatePerson } from '../lib/person-store.js';

/** One page of a list: `limit` rows from `offset` (the route asks for one more than it shows). */
export interface FieldPage {
  limit: number;
  offset: number;
}

export interface CustomFieldDefinition {
  id: string;
  field_key: string;
  field_label: string;
  field_type: 'text' | 'email' | 'url' | 'phone' | 'select' | 'multiselect' | 'date' | 'image' | 'badge';
  field_category: 'general' | 'professional' | 'social' | 'branding';
  is_required: boolean;
  is_visible_to_user: boolean;
  is_visible_in_directory: boolean;
  is_visible_in_profile: boolean;
  is_used_in_signatures: boolean;
  validation_rules?: any;
  field_options?: string[];
  placeholder?: string;
  help_text?: string;
  default_value?: string;
  display_order: number;
  icon_name?: string;
  max_file_size?: number;
  allowed_file_types?: string[];
  image_dimensions?: { width: number; height: number };
}

export interface CustomFieldValue {
  fieldKey: string;
  value: any;
  assetId?: string;
  fileUrl?: string;
}

class CustomFieldsService {
  /**
   * Get all custom field definitions for an organization
   */
  async getFieldDefinitions(organizationId: string, page: FieldPage): Promise<CustomFieldDefinition[]> {
    try {
      const result = await db.query(`
        SELECT
          id,
          field_key,
          field_label,
          field_type,
          field_category,
          is_required,
          is_visible_to_user,
          is_visible_in_directory,
          is_visible_in_profile,
          is_used_in_signatures,
          validation_rules,
          field_options,
          placeholder,
          help_text,
          default_value,
          display_order,
          icon_name,
          max_file_size,
          allowed_file_types,
          image_dimensions
        FROM custom_field_definitions
        WHERE organization_id = $1 AND is_active = true
        ORDER BY display_order, field_label, id
        LIMIT $2 OFFSET $3
      `, [organizationId, page.limit, page.offset]);

      return result.rows;
    } catch (error) {
      // Fixed text and the organization id only: never what the database said.
      logger.error('Failed to get field definitions', { organizationId });
      throw error;
    }
  }

  /**
   * Get custom field definitions by category
   */
  async getFieldsByCategory(organizationId: string, category: string, page: FieldPage): Promise<CustomFieldDefinition[]> {
    try {
      const result = await db.query(`
        SELECT
          id,
          field_key,
          field_label,
          field_type,
          field_category,
          is_required,
          is_visible_to_user,
          is_visible_in_directory,
          is_visible_in_profile,
          is_used_in_signatures,
          validation_rules,
          field_options,
          placeholder,
          help_text,
          default_value,
          display_order,
          icon_name
        FROM custom_field_definitions
        WHERE organization_id = $1 AND field_category = $2 AND is_active = true
        ORDER BY display_order, field_label, id
        LIMIT $3 OFFSET $4
      `, [organizationId, category, page.limit, page.offset]);

      return result.rows;
    } catch (error) {
      logger.error('Failed to get fields by category', { organizationId });
      throw error;
    }
  }

  /**
   * Get signature-enabled custom fields
   */
  async getSignatureFields(organizationId: string, page: FieldPage): Promise<CustomFieldDefinition[]> {
    try {
      const result = await db.query(`
        SELECT
          id,
          field_key,
          field_label,
          field_type,
          field_category,
          field_options,
          placeholder,
          display_order,
          icon_name,
          max_file_size,
          allowed_file_types,
          image_dimensions
        FROM custom_field_definitions
        WHERE organization_id = $1 AND is_used_in_signatures = true AND is_active = true
        ORDER BY display_order, field_label, id
        LIMIT $2 OFFSET $3
      `, [organizationId, page.limit, page.offset]);

      return result.rows;
    } catch (error) {
      logger.error('Failed to get signature fields', { organizationId });
      throw error;
    }
  }

  /**
   * Create or update a custom field definition
   */
  async upsertFieldDefinition(
    organizationId: string,
    fieldData: Partial<CustomFieldDefinition>,
    createdBy: string
  ): Promise<CustomFieldDefinition> {
    try {
      const result = await db.query(`
        INSERT INTO custom_field_definitions (
          organization_id, field_key, field_label, field_type, field_category,
          is_required, is_visible_to_user, is_visible_in_directory,
          is_visible_in_profile, is_used_in_signatures,
          validation_rules, field_options, placeholder, help_text,
          default_value, display_order, icon_name,
          max_file_size, allowed_file_types, image_dimensions,
          created_by
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
        ON CONFLICT (organization_id, field_key)
        DO UPDATE SET
          field_label = EXCLUDED.field_label,
          field_type = EXCLUDED.field_type,
          field_category = EXCLUDED.field_category,
          is_required = EXCLUDED.is_required,
          is_visible_to_user = EXCLUDED.is_visible_to_user,
          is_visible_in_directory = EXCLUDED.is_visible_in_directory,
          is_visible_in_profile = EXCLUDED.is_visible_in_profile,
          is_used_in_signatures = EXCLUDED.is_used_in_signatures,
          validation_rules = EXCLUDED.validation_rules,
          field_options = EXCLUDED.field_options,
          placeholder = EXCLUDED.placeholder,
          help_text = EXCLUDED.help_text,
          default_value = EXCLUDED.default_value,
          display_order = EXCLUDED.display_order,
          icon_name = EXCLUDED.icon_name,
          max_file_size = EXCLUDED.max_file_size,
          allowed_file_types = EXCLUDED.allowed_file_types,
          image_dimensions = EXCLUDED.image_dimensions,
          updated_at = NOW()
        RETURNING *
      `, [
        organizationId,
        fieldData.field_key,
        fieldData.field_label,
        fieldData.field_type || 'text',
        fieldData.field_category || 'general',
        fieldData.is_required || false,
        fieldData.is_visible_to_user !== false,
        fieldData.is_visible_in_directory !== false,
        fieldData.is_visible_in_profile !== false,
        fieldData.is_used_in_signatures || false,
        JSON.stringify(fieldData.validation_rules || {}),
        JSON.stringify(fieldData.field_options || []),
        fieldData.placeholder,
        fieldData.help_text,
        fieldData.default_value,
        fieldData.display_order || 0,
        fieldData.icon_name,
        fieldData.max_file_size,
        JSON.stringify(fieldData.allowed_file_types || ['image/png', 'image/jpeg']),
        fieldData.image_dimensions ? JSON.stringify(fieldData.image_dimensions) : null,
        createdBy
      ]);

      logger.info('Custom field definition created/updated', {
        organizationId,
        fieldKey: fieldData.field_key,
        fieldLabel: fieldData.field_label
      });

      return this.mapFieldDefinition(result.rows[0]);
    } catch (error) {
      logger.error('Failed to upsert field definition', { organizationId });
      throw error;
    }
  }

  /**
   * Delete a custom field definition
   */
  async deleteFieldDefinition(organizationId: string, fieldKey: string): Promise<boolean> {
    try {
      const result = await db.query(`
        UPDATE custom_field_definitions
        SET is_active = false, updated_at = NOW()
        WHERE organization_id = $1 AND field_key = $2
        RETURNING id
      `, [organizationId, fieldKey]);

      if (result.rows.length === 0) {
        return false;
      }

      logger.info('Custom field definition deleted', { organizationId, fieldKey });
      return true;
    } catch (error) {
      logger.error('Failed to delete field definition', { organizationId });
      throw error;
    }
  }

  /**
   * Get user's custom field values
   */
  async getUserFieldValues(userId: string): Promise<Record<string, any>> {
    try {
      const result = await db.query(`
        SELECT custom_fields
        FROM person_directory
        WHERE id = $1
      `, [userId]);

      if (result.rows.length === 0) {
        return {};
      }

      return result.rows[0].custom_fields || {};
    } catch (error) {
      logger.error('Failed to get user field values');
      throw error;
    }
  }

  /**
   * Update user's custom field values
   */
  async updateUserFieldValues(
    userId: string,
    fieldValues: Record<string, any>
  ): Promise<void> {
    try {
      // Merge with existing values
      const existingResult = await db.query(
        'SELECT custom_fields FROM people WHERE id = $1',
        [userId]
      );

      const existingFields = existingResult.rows[0]?.custom_fields || {};
      const mergedFields = { ...existingFields, ...fieldValues };

      await updatePerson(userId, { custom_fields: mergedFields });

      logger.info('User custom fields updated', {
        userId,
        fieldCount: Object.keys(fieldValues).length
      });
    } catch (error) {
      logger.error('Failed to update user field values');
      throw error;
    }
  }

  /**
   * Initialize default custom fields for a new organization
   */
  async initializeDefaultFields(organizationId: string, createdBy: string): Promise<void> {
    try {
      await db.query(
        'SELECT initialize_default_custom_fields($1, $2)',
        [organizationId, createdBy]
      );

      logger.info('Default custom fields initialized', { organizationId });
    } catch (error) {
      logger.error('Failed to initialize default fields', { organizationId });
      throw error;
    }
  }

  /**
   * Get available default fields that can be enabled
   */
  async getAvailableDefaultFields(page: FieldPage): Promise<any[]> {
    try {
      const result = await db.query(`
        SELECT
          field_key,
          field_label,
          field_type,
          field_category,
          field_options,
          placeholder,
          help_text,
          icon_name
        FROM default_custom_fields
        ORDER BY display_order, field_label, id
        LIMIT $1 OFFSET $2
      `, [page.limit, page.offset]);

      return result.rows;
    } catch (error) {
      logger.error('Failed to get default fields');
      throw error;
    }
  }

  /**
   * Map database row to CustomFieldDefinition
   */
  private mapFieldDefinition(row: any): CustomFieldDefinition {
    return {
      id: row.id,
      field_key: row.field_key,
      field_label: row.field_label,
      field_type: row.field_type,
      field_category: row.field_category,
      is_required: row.is_required,
      is_visible_to_user: row.is_visible_to_user,
      is_visible_in_directory: row.is_visible_in_directory,
      is_visible_in_profile: row.is_visible_in_profile,
      is_used_in_signatures: row.is_used_in_signatures,
      validation_rules: row.validation_rules,
      field_options: row.field_options,
      placeholder: row.placeholder,
      help_text: row.help_text,
      default_value: row.default_value,
      display_order: row.display_order,
      icon_name: row.icon_name,
      max_file_size: row.max_file_size,
      allowed_file_types: row.allowed_file_types,
      image_dimensions: row.image_dimensions
    };
  }
}

export const customFieldsService = new CustomFieldsService();