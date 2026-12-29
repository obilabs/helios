import { Server, Socket } from 'socket.io';
import { Server as HTTPServer } from 'http';
import { logger } from '../utils/logger.js';
import { inBackground } from '../lib/background.js';
import { authenticateSocketHandshake } from '../middleware/socket-auth.js';
import { isAdminRole } from '../utils/roles.js';
import { bulkOperationsService, BulkOperation } from '../services/bulk-operations.service.js';
import { EventEmitter } from 'events';
import { accessEvents } from '../lib/session-gate.js';

// Global event emitter for bulk operation progress
export const bulkOperationEvents = new EventEmitter();

/** What a progress, completed or failed message carries. */
export interface BulkOperationProgressEvent {
  bulk_operation_id: string;
  organization_id: string;
  status: string;
  total_items: number;
  processed_items: number;
  success_count: number;
  failure_count: number;
  progress: number; // 0-100
}

export class BulkOperationsGateway {
  private io: Server;
  private userSockets: Map<string, Set<string>> = new Map(); // userId -> socketIds
  private socketUsers: Map<string, string> = new Map(); // socketId -> userId
  private operationSubscriptions: Map<string, Set<string>> = new Map(); // operationId -> socketIds
  private sockets: Map<string, Socket> = new Map(); // socketId -> socket
  private sweep?: NodeJS.Timeout;
  private onEnded = (userId: string) => this.disconnectUser(userId);
  private onChanged = (userId: string) => inBackground('Checking a person\'s sockets', this.recheckUser(userId));

  constructor(server: HTTPServer) {
    this.io = new Server(server, {
      cors: {
        origin: process.env.FRONTEND_URL || 'http://localhost:3000',
        credentials: true,
      },
      path: '/socket.io/',
    });

    this.initialize();
    this.setupEventListeners();
    this.watchAccess();
  }

  /** How often every open socket is checked again, as a backstop to the signals below. */
  static readonly RECHECK_MS = 60_000;

  /**
   * A socket is checked once at the handshake; the person's access can change
   * after that. Sign-out, a removed session, suspension, deletion or the loss
   * of the administrator role closes it: on the signal from the session gate,
   * before each event the socket sends, and on a regular sweep.
   */
  private watchAccess() {
    accessEvents.on('ended', this.onEnded);
    accessEvents.on('changed', this.onChanged);
    this.sweep = setInterval(() => inBackground('Checking the open sockets', this.recheckAll()), BulkOperationsGateway.RECHECK_MS);
    this.sweep.unref?.();
  }

  /** Same rule as the handshake: a session the API accepts, for an administrator, the same person. */
  private async stillAllowed(socket: Socket): Promise<boolean> {
    try {
      const user = await authenticateSocketHandshake(socket.handshake);
      return !!user && isAdminRole(user.role) && user.id === socket.data.user?.id;
    } catch {
      return false;
    }
  }

  /** Check a socket again; close it if it no longer qualifies. */
  public async recheck(socket: Socket): Promise<boolean> {
    if (await this.stillAllowed(socket)) return true;
    logger.info(`Bulk operations: closing socket ${socket.id}: access ended`);
    socket.disconnect(true);
    return false;
  }

  public async recheckUser(userId: string): Promise<void> {
    const ids = [...(this.userSockets.get(userId) ?? [])];
    await Promise.all(ids.map((id) => {
      const socket = this.sockets.get(id);
      return socket ? this.recheck(socket) : undefined;
    }));
  }

  public async recheckAll(): Promise<void> {
    await Promise.all([...this.sockets.values()].map((socket) => this.recheck(socket)));
  }

  public disconnectUser(userId: string): void {
    for (const id of [...(this.userSockets.get(userId) ?? [])]) {
      this.sockets.get(id)?.disconnect(true);
    }
  }

  public close(): void {
    if (this.sweep) clearInterval(this.sweep);
    accessEvents.off('ended', this.onEnded);
    accessEvents.off('changed', this.onChanged);
  }

  private initialize() {
    // Authentication middleware
    this.io.use(async (socket, next) => {
      try {
        const user = await authenticateSocketHandshake(socket.handshake);
        // Bulk operations are for administrators only, as over HTTP.
        if (!user || !isAdminRole(user.role)) {
          return next(new Error('Authentication failed'));
        }
        socket.data.user = user;
        next();
      } catch (error) {
        next(new Error('Authentication failed'));
      }
    });

    this.io.on('connection', (socket: Socket) => {
      const userId = socket.data.user.id;
      const organizationId = socket.data.user.organizationId;

      logger.info(`Bulk operations: User connected: ${userId} on socket ${socket.id}`);
      this.sockets.set(socket.id, socket);
      this.handleUserConnection(userId, socket.id);

      // Join organization room for broadcasts
      inBackground('Joining the organization room', socket.join(`org:${organizationId}`));

      // Subscribe to a specific bulk operation's progress
      socket.on('bulk:subscribe', async (data: { operation_id: string }) => {
        try {
          if (!(await this.recheck(socket))) return;
          await this.handleSubscribe(socket, data.operation_id);
        } catch (error) {
          logger.error('Error subscribing to bulk operation:', error);
          socket.emit('error', { message: 'Failed to subscribe to operation' });
        }
      });

      // Unsubscribe from a bulk operation
      socket.on('bulk:unsubscribe', async (data: { operation_id: string }) => {
        try {
          if (!(await this.recheck(socket))) return;
          await this.handleUnsubscribe(socket, data.operation_id);
        } catch (error) {
          logger.error('Error unsubscribing from bulk operation:', error);
        }
      });

      // Get current status of an operation
      socket.on('bulk:status', async (data: { operation_id: string }) => {
        try {
          if (!(await this.recheck(socket))) return;
          const operation = await bulkOperationsService.getBulkOperation(data.operation_id);
          if (operation && operation.organization_id === organizationId) {
            socket.emit('bulk:status:response', this.mapOperationToProgress(operation));
          } else {
            socket.emit('error', { message: 'Operation not found or access denied' });
          }
        } catch (error) {
          logger.error('Error getting bulk operation status:', error);
          socket.emit('error', { message: 'Failed to get operation status' });
        }
      });

      // Handle disconnect
      socket.on('disconnect', () => {
        logger.info(`Bulk operations: User disconnected: ${userId} from socket ${socket.id}`);
        this.sockets.delete(socket.id);
        this.handleUserDisconnection(userId, socket.id);
      });
    });
  }

  private setupEventListeners() {
    // Listen for progress events from the worker/service
    bulkOperationEvents.on('progress', (data: BulkOperationProgressEvent) => {
      this.broadcastProgress(data);
    });

    bulkOperationEvents.on('completed', (data: BulkOperationProgressEvent) => {
      this.broadcastCompletion(data);
    });

    bulkOperationEvents.on('failed', (data: BulkOperationProgressEvent & { error: string }) => {
      this.broadcastFailure(data);
    });
  }

  private handleUserConnection(userId: string, socketId: string) {
    if (!this.userSockets.has(userId)) {
      this.userSockets.set(userId, new Set());
    }
    this.userSockets.get(userId)!.add(socketId);
    this.socketUsers.set(socketId, userId);
  }

  private handleUserDisconnection(userId: string, socketId: string) {
    const userSockets = this.userSockets.get(userId);
    if (userSockets) {
      userSockets.delete(socketId);
      if (userSockets.size === 0) {
        this.userSockets.delete(userId);
      }
    }
    this.socketUsers.delete(socketId);

    // Remove from all operation subscriptions
    for (const [operationId, sockets] of this.operationSubscriptions.entries()) {
      sockets.delete(socketId);
      if (sockets.size === 0) {
        this.operationSubscriptions.delete(operationId);
      }
    }
  }

  private async handleSubscribe(socket: Socket, operationId: string) {
    const organizationId = socket.data.user.organizationId;

    // Verify the operation belongs to user's organization
    const operation = await bulkOperationsService.getBulkOperation(operationId);
    if (!operation || operation.organization_id !== organizationId) {
      socket.emit('error', { message: 'Operation not found or access denied' });
      return;
    }

    // Add to subscription list
    if (!this.operationSubscriptions.has(operationId)) {
      this.operationSubscriptions.set(operationId, new Set());
    }
    this.operationSubscriptions.get(operationId)!.add(socket.id);

    // Join operation-specific room
    await socket.join(`bulk:${operationId}`);

    // Send current status immediately
    socket.emit('bulk:progress', this.mapOperationToProgress(operation));

    logger.info(`Socket ${socket.id} subscribed to bulk operation ${operationId}`);
  }

  private async handleUnsubscribe(socket: Socket, operationId: string) {
    const sockets = this.operationSubscriptions.get(operationId);
    if (sockets) {
      sockets.delete(socket.id);
      if (sockets.size === 0) {
        this.operationSubscriptions.delete(operationId);
      }
    }

    await socket.leave(`bulk:${operationId}`);
    logger.info(`Socket ${socket.id} unsubscribed from bulk operation ${operationId}`);
  }

  private broadcastProgress(data: BulkOperationProgressEvent) {
    // Broadcast to all subscribed sockets
    this.io.to(`bulk:${data.bulk_operation_id}`).emit('bulk:progress', data);

    // Also broadcast to organization room
    this.io.to(`org:${data.organization_id}`).emit('bulk:operation:progress', {
      operation_id: data.bulk_operation_id,
      progress: data.progress,
      status: data.status,
    });
  }

  private broadcastCompletion(data: BulkOperationProgressEvent) {
    this.io.to(`bulk:${data.bulk_operation_id}`).emit('bulk:completed', data);
    this.io.to(`org:${data.organization_id}`).emit('bulk:operation:completed', {
      operation_id: data.bulk_operation_id,
      success_count: data.success_count,
      failure_count: data.failure_count,
    });
  }

  private broadcastFailure(data: BulkOperationProgressEvent & { error: string }) {
    this.io.to(`bulk:${data.bulk_operation_id}`).emit('bulk:failed', data);
    this.io.to(`org:${data.organization_id}`).emit('bulk:operation:failed', {
      operation_id: data.bulk_operation_id,
      error: data.error,
    });
  }

  private mapOperationToProgress(operation: BulkOperation): BulkOperationProgressEvent {
    const progress = operation.total_items > 0
      ? Math.floor((operation.processed_items / operation.total_items) * 100)
      : 0;

    return {
      bulk_operation_id: operation.id,
      organization_id: operation.organization_id,
      status: operation.status,
      total_items: operation.total_items,
      processed_items: operation.processed_items,
      success_count: operation.success_count,
      failure_count: operation.failure_count,
      progress,
    };
  }

  // Public method to manually broadcast progress (can be called from routes/services)
  public emitProgress(data: BulkOperationProgressEvent) {
    bulkOperationEvents.emit('progress', data);
  }

  public emitCompletion(data: BulkOperationProgressEvent) {
    bulkOperationEvents.emit('completed', data);
  }

  public emitFailure(data: BulkOperationProgressEvent & { error: string }) {
    bulkOperationEvents.emit('failed', data);
  }
}

// Singleton instance (will be set when gateway is initialized)
let bulkOperationsGateway: BulkOperationsGateway | null = null;

export function initializeBulkOperationsGateway(server: HTTPServer): BulkOperationsGateway {
  bulkOperationsGateway = new BulkOperationsGateway(server);
  return bulkOperationsGateway;
}

export function getBulkOperationsGateway(): BulkOperationsGateway | null {
  return bulkOperationsGateway;
}
