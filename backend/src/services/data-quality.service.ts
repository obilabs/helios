import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { listEntryId } from '../lib/person-store.js';

interface OrphanedValue {
  value: string;
  person_count: number;
  suggested_match?: string;
  users: string[];
}

interface EntityQuality {
  managed: number;
  orphaned: OrphanedValue[];
  unmapped: number;
}

interface ManagerQuality {
  valid: number;
  orphaned: number;
  circular: number;
}

interface DataQualityReport {
  departments: EntityQuality;
  locations: EntityQuality;
  cost_centers: EntityQuality;
  managers: ManagerQuality;
  timestamp: string;
}

/**
 * Service for analyzing and improving data quality in master data
 */
export class DataQualityService {
  /**
   * Generate a comprehensive data quality report for an organization
   */
  async getDataQualityReport(organizationId: string): Promise<DataQualityReport> {
    const [departments, locations, costCenters, managers] = await Promise.all([
      this.getDepartmentQuality(organizationId),
      this.getLocationQuality(organizationId),
      this.getCostCenterQuality(organizationId),
      this.getManagerQuality(organizationId)
    ]);

    return {
      departments,
      locations,
      cost_centers: costCenters,
      managers,
      timestamp: new Date().toISOString()
    };
  }

  /**
   * Department, location and cost center metrics. A person holds these by id
   * only (the name is the list entry's), so a value with no list entry cannot
   * exist: `orphaned` is always empty. `unmapped` counts active people with none.
   */
  async getDepartmentQuality(organizationId: string): Promise<EntityQuality> {
    return this.listQuality(organizationId, 'departments', 'department_id');
  }

  async getLocationQuality(organizationId: string): Promise<EntityQuality> {
    return this.listQuality(organizationId, 'locations', 'location_id');
  }

  async getCostCenterQuality(organizationId: string): Promise<EntityQuality> {
    return this.listQuality(organizationId, 'cost_centers', 'cost_center_id');
  }

  private async listQuality(
    organizationId: string,
    table: 'departments' | 'locations' | 'cost_centers',
    column: 'department_id' | 'location_id' | 'cost_center_id'
  ): Promise<EntityQuality> {
    const managedResult = await db.query(
      `SELECT COUNT(*) as count FROM ${table} WHERE organization_id = $1 AND is_active = true`,
      [organizationId]
    );
    const managed = parseInt(managedResult.rows[0].count) || 0;

    const unmappedResult = await db.query(`
      SELECT COUNT(*) as count
      FROM person_directory
      WHERE organization_id = $1
        AND person_type = 'staff'
        AND ${column} IS NULL
        AND is_active = true
    `, [organizationId]);
    const unmapped = parseInt(unmappedResult.rows[0].count) || 0;

    return { managed, orphaned: [], unmapped };
  }

  /**
   * Get manager relationship quality metrics
   */
  async getManagerQuality(organizationId: string): Promise<ManagerQuality> {
    // Count valid manager relationships
    const validResult = await db.query(`
      SELECT COUNT(*) as count
      FROM person_directory pd
      WHERE pd.organization_id = $1
        AND pd.reports_to_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM person_directory m
          WHERE m.id = pd.reports_to_id
          AND m.organization_id = $1
          AND m.is_active = true
        )
    `, [organizationId]);
    const valid = parseInt(validResult.rows[0].count) || 0;

    // Count orphaned manager relationships (reports_to_id points to a missing or inactive person)
    const orphanedResult = await db.query(`
      SELECT COUNT(*) as count
      FROM person_directory pd
      WHERE pd.organization_id = $1
        AND pd.reports_to_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM person_directory m
          WHERE m.id = pd.reports_to_id
          AND m.organization_id = $1
          AND m.is_active = true
        )
    `, [organizationId]);
    const orphaned = parseInt(orphanedResult.rows[0].count) || 0;

    // Detect circular relationships (A reports to B reports to A). The person
    // store refuses a looping write, so this is a check that it stays zero.
    const circularResult = await db.query(`
      WITH RECURSIVE manager_chain AS (
        SELECT id, reports_to_id, ARRAY[id] as chain, false as is_circular
        FROM person_directory
        WHERE organization_id = $1 AND reports_to_id IS NOT NULL

        UNION ALL

        SELECT mc.id, pd.reports_to_id, mc.chain || pd.id, pd.id = ANY(mc.chain)
        FROM manager_chain mc
        JOIN person_directory pd ON pd.id = mc.reports_to_id
        WHERE NOT mc.is_circular AND array_length(mc.chain, 1) < 10
      )
      SELECT COUNT(DISTINCT id) as count
      FROM manager_chain
      WHERE is_circular
    `, [organizationId]);
    const circular = parseInt(circularResult.rows[0].count) || 0;

    return { valid, orphaned, circular };
  }

  /**
   * Resolve an orphaned department value. People hold departments by id, so
   * no person carries an unmatched name: 'create' adds the department (if
   * missing) and nothing else changes.
   */
  async resolveOrphanedDepartment(
    organizationId: string,
    orphanedValue: string,
    resolution: 'map' | 'create' | 'ignore',
    targetDepartmentId?: string
  ): Promise<{ affected: number }> {
    if (resolution === 'ignore') {
      return { affected: 0 };
    }
    if (resolution === 'create') {
      const department_id = await listEntryId(db, organizationId, 'department', orphanedValue);
      logger.info('Created department from orphan', { organizationId, name: orphanedValue, department_id });
    } else if (!(resolution === 'map' && targetDepartmentId)) {
      throw new Error('Target department ID required for mapping');
    }
    return { affected: 0 };
  }

  /**
   * Resolve an orphaned location value (see resolveOrphanedDepartment).
   */
  async resolveOrphanedLocation(
    organizationId: string,
    orphanedValue: string,
    resolution: 'map' | 'create' | 'ignore',
    targetLocationId?: string
  ): Promise<{ affected: number }> {
    if (resolution === 'ignore') {
      return { affected: 0 };
    }
    if (resolution === 'create') {
      const location_id = await listEntryId(db, organizationId, 'location', orphanedValue);
      logger.info('Created location from orphan', { organizationId, name: orphanedValue, location_id });
    } else if (!(resolution === 'map' && targetLocationId)) {
      throw new Error('Target location ID required for mapping');
    }
    return { affected: 0 };
  }

  /**
   * Auto-import unique values from person records into the lists. Every
   * value a person holds is already a list entry, so there is nothing to import.
   */
  async autoImportMasterData(organizationId: string, entityType: 'departments' | 'locations' | 'cost_centers'): Promise<{ imported: number }> {
    logger.info('Auto-imported master data', { organizationId, entityType, imported: 0 });
    return { imported: 0 };
  }
}

export const dataQualityService = new DataQualityService();
