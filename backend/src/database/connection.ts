import { AsyncLocalStorage } from 'node:async_hooks';
import { Pool, PoolClient } from 'pg';
import { logger } from '../utils/logger.js';
import { safeErrorFields } from '../lib/safe-error-fields.js';

class DatabaseConnection {
  private pool: Pool;
  /** The transaction the current request or job is inside, if any. */
  private readonly openTransaction = new AsyncLocalStorage<{ client: PoolClient; open: boolean }>();
  private static instance: DatabaseConnection;

  private constructor() {
    // DB_SSL controls SSL: 'true', 'false', or 'require' (default: false for docker, true for external)
    const sslMode = process.env['DB_SSL'];
    let ssl: boolean | { rejectUnauthorized: boolean } = false;
    if (sslMode === 'true' || sslMode === 'require') {
      ssl = { rejectUnauthorized: sslMode === 'require' };
    }

    this.pool = new Pool({
      host: process.env['DB_HOST'] || 'localhost',
      port: parseInt(process.env['DB_PORT'] || '5432'),
      database: process.env['DB_NAME'] || 'helios',
      user: process.env['DB_USER'] || 'postgres',
      password: process.env['DB_PASSWORD'] || 'postgres',
      max: 20, // maximum number of clients in the pool
      idleTimeoutMillis: 30000, // how long a client is allowed to remain idle
      connectionTimeoutMillis: 2000, // how long to wait when connecting a new client
      ssl,
    });

    // Handle pool errors
    this.pool.on('error', (err) => {
      logger.error('Unexpected error on idle client', err);
      process.exit(-1);
    });

    // Handle pool connection
    this.pool.on('connect', () => {
      logger.info('Database client connected');
    });

    // Handle pool removal
    this.pool.on('remove', () => {
      logger.info('Database client removed');
    });
  }

  public static getInstance(): DatabaseConnection {
    if (!DatabaseConnection.instance) {
      DatabaseConnection.instance = new DatabaseConnection();
    }
    return DatabaseConnection.instance;
  }

  public async query(text: string, params?: any[]): Promise<any> {
    const start = Date.now();
    try {
      // Inside inTransaction(), every statement uses that transaction's
      // connection. Anywhere else the pool picks one per statement.
      const tx = this.openTransaction.getStore();
      const result = tx && tx.open
        ? await tx.client.query(text, params)
        : await this.pool.query(text, params);
      const duration = Date.now() - start;
      logger.debug('Executed query', { text, duration, rows: result.rowCount });
      return result;
    } catch (error) {
      // Parameter values can hold credentials or personal data: log only how many
      // there were. The error's message and detail can quote them, so only its
      // code and a fixed word are logged.
      logger.error('Database query error', { text, paramCount: params?.length ?? 0, ...safeErrorFields(error) });
      throw error;
    }
  }

  public async getClient(): Promise<PoolClient> {
    return await this.pool.connect();
  }

  public async transaction<T>(callback: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.getClient();
    try {
      await client.query('BEGIN');
      const result = await callback(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Runs `work` as one transaction on one connection.
   *
   * Every `db.query` made while `work` runs, in the functions it calls too,
   * uses that connection, so the statements see each other's rows and commit
   * or roll back together. The pool hands out a connection per statement, so
   * `db.query('BEGIN')` followed by more `db.query` calls is not a
   * transaction: the statements can land on different connections.
   *
   * Commits when `work` resolves and rolls back when it throws. A call made
   * inside another one joins the outer transaction. Work that is still
   * running after the transaction has ended (a promise nobody awaited) goes
   * back to the pool.
   */
  public async inTransaction<T>(work: () => Promise<T>): Promise<T> {
    const outer = this.openTransaction.getStore();
    if (outer && outer.open) return work();

    const tx = { client: await this.getClient(), open: true };
    try {
      await tx.client.query('BEGIN');
      const result = await this.openTransaction.run(tx, work);
      await tx.client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await tx.client.query('ROLLBACK');
      } catch (rollbackError) {
        logger.error('Could not roll back a transaction', rollbackError);
      }
      throw error;
    } finally {
      tx.open = false;
      tx.client.release();
    }
  }

  public async healthCheck(): Promise<boolean> {
    try {
      await this.query('SELECT 1');
      return true;
    } catch (error) {
      logger.error('Database health check failed', error);
      return false;
    }
  }

  public async close(): Promise<void> {
    await this.pool.end();
    logger.info('Database pool closed');
  }

  // Helper methods for common queries
  public async findOne(table: string, conditions: Record<string, any>): Promise<any> {
    const keys = Object.keys(conditions);
    const values = Object.values(conditions);
    const whereClause = keys.map((key, index) => `${key} = $${index + 1}`).join(' AND ');

    const result = await this.query(
      `SELECT * FROM ${table} WHERE ${whereClause} LIMIT 1`,
      values
    );

    return result.rows[0] || null;
  }

  public async findMany(table: string, conditions?: Record<string, any>, limit?: number): Promise<any[]> {
    let query = `SELECT * FROM ${table}`;
    let values: any[] = [];

    if (conditions && Object.keys(conditions).length > 0) {
      const keys = Object.keys(conditions);
      values = Object.values(conditions);
      const whereClause = keys.map((key, index) => `${key} = $${index + 1}`).join(' AND ');
      query += ` WHERE ${whereClause}`;
    }

    if (limit) {
      query += ` LIMIT ${limit}`;
    }

    const result = await this.query(query, values);
    return result.rows;
  }

  public async insert(table: string, data: Record<string, any>): Promise<any> {
    const keys = Object.keys(data);
    const values = Object.values(data);
    const placeholders = keys.map((_, index) => `$${index + 1}`).join(', ');
    const columns = keys.join(', ');

    const result = await this.query(
      `INSERT INTO ${table} (${columns}) VALUES (${placeholders}) RETURNING *`,
      values
    );

    return result.rows[0];
  }

  public async update(table: string, data: Record<string, any>, conditions: Record<string, any>): Promise<any> {
    const dataKeys = Object.keys(data);
    const dataValues = Object.values(data);
    const conditionKeys = Object.keys(conditions);
    const conditionValues = Object.values(conditions);

    const setClause = dataKeys.map((key, index) => `${key} = $${index + 1}`).join(', ');
    const whereClause = conditionKeys.map((key, index) => `${key} = $${index + dataKeys.length + 1}`).join(' AND ');

    const result = await this.query(
      `UPDATE ${table} SET ${setClause} WHERE ${whereClause} RETURNING *`,
      [...dataValues, ...conditionValues]
    );

    return result.rows[0];
  }

  public async delete(table: string, conditions: Record<string, any>): Promise<number> {
    const keys = Object.keys(conditions);
    const values = Object.values(conditions);
    const whereClause = keys.map((key, index) => `${key} = $${index + 1}`).join(' AND ');

    const result = await this.query(
      `DELETE FROM ${table} WHERE ${whereClause}`,
      values
    );

    return result.rowCount || 0;
  }
}

export const db = DatabaseConnection.getInstance();