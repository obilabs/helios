import jwt from 'jsonwebtoken';
import { getJwtSecret } from '../config/secrets.js';
import { db } from '../database/connection.js';
import { mayHaveSession } from '../lib/session-gate.js';

export interface SocketUser {
  id: string;
  email: string;
  organizationId: string;
  role: string;
}

export async function authenticateSocketToken(token: string): Promise<SocketUser | null> {
  if (!token) {
    return null;
  }

  try {
    const decoded = jwt.verify(token, getJwtSecret()) as any;

    // The same gate as every sign-in and every request: the person still
    // exists and is not deactivated, suspended or deleted.
    const query = `
      SELECT id, email, organization_id, role, is_active, status, deleted_at
      FROM organization_users
      WHERE id = $1
    `;

    const result = await db.query(query, [decoded.userId]);
    const user = result.rows[0];

    if (!mayHaveSession(user)) {
      return null;
    }

    return {
      id: user.id,
      email: user.email,
      organizationId: user.organization_id,
      role: user.role,
    };
  } catch (error) {
    return null;
  }
}