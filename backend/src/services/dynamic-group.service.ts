/**
 * Group rules (core `group_rules`, with Helios's case and nesting options in
 * `helios_group_rule_options`). The rules are evaluated in the database:
 * helios_group_rule_matches() / helios_group_rule_people() for a preview,
 * helios_evaluate_group() to apply them, which adds and removes members
 * through the audited member functions (lib/group-members.ts).
 */
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { isRuleField, isRuleOperator } from '../lib/group-rule-fields.js';
import { evaluateGroup, type GroupChangeContext, type MembershipCounts } from '../lib/group-members.js';

export type DynamicGroupField =
  | 'department' | 'department_id'
  | 'location' | 'location_id'
  | 'job_title'
  | 'reports_to' | 'manager_id'
  | 'org_unit_path'
  | 'employee_type'
  | 'person_type' | 'has_guest_account'
  | 'cost_center'
  | 'email';

export type DynamicGroupOperator =
  | 'equals' | 'not_equals'
  | 'contains' | 'not_contains'
  | 'starts_with' | 'ends_with'
  | 'regex'
  | 'in_list' | 'not_in_list'
  | 'is_empty' | 'is_not_empty'
  | 'is_under' | 'is_not_under';

/** Core's rule logic. */
export type RuleLogic = 'and' | 'or';
/** Core's membership types. */
export type MembershipType = 'assigned' | 'dynamic';

export interface DynamicGroupRule {
  id: string;
  groupId: string;
  field: DynamicGroupField;
  operator: DynamicGroupOperator;
  value: string;
  caseSensitive: boolean;
  includeNested: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface MatchingUser {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  department?: string;
  job_title_name?: string;
}

const RULE_COLUMNS = `
  r.id,
  r.group_id AS "groupId",
  r.field,
  r.operator,
  r.value,
  COALESCE(o.case_sensitive, false) AS "caseSensitive",
  COALESCE(o.include_nested, false) AS "includeNested",
  r.sort_order AS "sortOrder",
  r.created_at AS "createdAt",
  r.updated_at AS "updatedAt"`;

class DynamicGroupService {
  /** The rules of a group, in order. */
  async getRules(groupId: string): Promise<DynamicGroupRule[]> {
    const result = await db.query(
      `SELECT ${RULE_COLUMNS}
         FROM group_rules r LEFT JOIN helios_group_rule_options o ON o.rule_id = r.id
        WHERE r.group_id = $1
        ORDER BY r.sort_order ASC, r.created_at ASC`,
      [groupId]
    );
    return result.rows;
  }

  private async getRule(ruleId: string): Promise<DynamicGroupRule | null> {
    const result = await db.query(
      `SELECT ${RULE_COLUMNS}
         FROM group_rules r LEFT JOIN helios_group_rule_options o ON o.rule_id = r.id
        WHERE r.id = $1`,
      [ruleId]
    );
    return result.rows[0] ?? null;
  }

  /** Add a rule. Only the listed fields and operators are accepted. */
  async addRule(
    groupId: string,
    rule: {
      field: DynamicGroupField;
      operator: DynamicGroupOperator;
      value: string;
      caseSensitive?: boolean;
      includeNested?: boolean;
    },
    userId?: string
  ): Promise<DynamicGroupRule> {
    if (!isRuleField(rule.field) || !isRuleOperator(rule.operator)) {
      throw new Error('Unknown rule field or operator');
    }
    const ruleId = await db.inTransaction(async () => {
      const inserted = await db.query(
        `INSERT INTO group_rules (group_id, field, operator, value, sort_order, created_by)
         VALUES ($1, $2, $3, $4,
                 (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM group_rules WHERE group_id = $1), $5)
         RETURNING id`,
        [groupId, rule.field, rule.operator, rule.value, userId ?? null]
      );
      const id = inserted.rows[0].id as string;
      await db.query(
        `INSERT INTO helios_group_rule_options (rule_id, case_sensitive, include_nested)
         VALUES ($1, $2, $3)`,
        [id, rule.caseSensitive ?? false, rule.includeNested ?? false]
      );
      return id;
    });

    logger.info('Group rule added', { groupId, ruleId, field: rule.field, operator: rule.operator });
    return (await this.getRule(ruleId))!;
  }

  /** Change a rule of a group. Null when the group has no such rule. */
  async updateRule(
    groupId: string,
    ruleId: string,
    updates: Partial<{
      field: DynamicGroupField;
      operator: DynamicGroupOperator;
      value: string;
      caseSensitive: boolean;
      includeNested: boolean;
      sortOrder: number;
    }>
  ): Promise<DynamicGroupRule | null> {
    if ((updates.field !== undefined && !isRuleField(updates.field))
        || (updates.operator !== undefined && !isRuleOperator(updates.operator))) {
      throw new Error('Unknown rule field or operator');
    }
    const found = await db.inTransaction(async () => {
      const result = await db.query(
        `UPDATE group_rules SET
           field = COALESCE($1, field),
           operator = COALESCE($2, operator),
           value = COALESCE($3, value),
           sort_order = COALESCE($4, sort_order)
         WHERE id = $5 AND group_id = $6
         RETURNING id`,
        [updates.field, updates.operator, updates.value, updates.sortOrder, ruleId, groupId]
      );
      if (result.rows.length === 0) return false;
      await db.query(
        `INSERT INTO helios_group_rule_options (rule_id, case_sensitive, include_nested)
         VALUES ($1, COALESCE($2, false), COALESCE($3, false))
         ON CONFLICT (rule_id) DO UPDATE SET
           case_sensitive = COALESCE($2, helios_group_rule_options.case_sensitive),
           include_nested = COALESCE($3, helios_group_rule_options.include_nested)`,
        [ruleId, updates.caseSensitive, updates.includeNested]
      );
      return true;
    });
    if (!found) return null;
    logger.info('Group rule updated', { ruleId });
    return this.getRule(ruleId);
  }

  /** Delete a rule of a group (its options go with it). */
  async deleteRule(groupId: string, ruleId: string): Promise<boolean> {
    const result = await db.query(
      'DELETE FROM group_rules WHERE id = $1 AND group_id = $2 RETURNING id',
      [ruleId, groupId]
    );
    if (result.rows.length > 0) {
      logger.info('Group rule deleted', { ruleId });
      return true;
    }
    return false;
  }

  /** Who the group's rules match now (a preview: nothing changes). */
  async evaluateRules(
    groupId: string,
    options: { returnUsers?: boolean; limit?: number } = {}
  ): Promise<{
    matchingUserIds: string[];
    matchingUserCount: number;
    matchingUsers?: MatchingUser[];
    evaluatedAt: string;
  }> {
    const r = await db.query('SELECT helios_group_rule_people($1) AS ids', [groupId]);
    const matchingUserIds: string[] = r.rows[0]?.ids ?? [];

    let matchingUsers: MatchingUser[] | undefined;
    if (options.returnUsers) {
      matchingUsers = [];
      if (matchingUserIds.length > 0) {
        const usersResult = await db.query(
          `SELECT id, email, first_name AS "firstName", last_name AS "lastName",
                  department, job_title_name
             FROM person_directory
            WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL
            ORDER BY last_name, first_name
            LIMIT $2`,
          [matchingUserIds, options.limit || 50]
        );
        matchingUsers = usersResult.rows;
      }
    }

    return {
      matchingUserIds,
      matchingUserCount: matchingUserIds.length,
      matchingUsers,
      evaluatedAt: new Date().toISOString(),
    };
  }

  /** Apply the rules: members are added and removed through the audited functions. */
  async applyRules(groupId: string, actorId: string | null, context?: GroupChangeContext): Promise<MembershipCounts> {
    const result = await evaluateGroup({ groupId, actorId, context });
    logger.info('Group rules applied', { groupId, ...result, actorId });
    return result;
  }

  /** Make a group assigned (members by hand) or dynamic (members from rules). */
  async setMembershipType(
    groupId: string,
    membershipType: MembershipType,
    config?: { ruleLogic?: RuleLogic; refreshIntervalMinutes?: number | null }
  ): Promise<void> {
    await db.query(
      `UPDATE groups SET
         membership_type = $1,
         rule_logic = COALESCE($2, rule_logic),
         refresh_interval_minutes = CASE WHEN $3::int IS NULL THEN refresh_interval_minutes
                                         WHEN $3::int > 0 THEN $3::int ELSE NULL END
       WHERE id = $4`,
      [membershipType, config?.ruleLogic ?? null, config?.refreshIntervalMinutes ?? null, groupId]
    );
    logger.info('Group membership type updated', { groupId, membershipType, config });
  }
}

export const dynamicGroupService = new DynamicGroupService();
