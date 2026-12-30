import { Job } from 'bull';
import { queueService, BulkOperationJobData } from '../services/queue.service.js';
import { bulkOperationsService } from '../services/bulk-operations.service.js';
import { logger } from '../utils/logger.js';
import { inBackground } from '../lib/background.js';

/**
 * Bulk operation worker
 * Processes bulk operation jobs from the queue
 */
export class BulkOperationWorker {
  private isRunning = false;

  /**
   * Start the worker
   */
  public start(): void {
    if (this.isRunning) {
      logger.warn('Bulk operation worker is already running');
      return;
    }

    const queue = queueService.getBulkOperationQueue();

    // Start-up work, left uncaught on purpose: a worker that cannot run has to be noticed.
    // eslint-disable-next-line promises/no-floating-promises
    queue.process(async (job: Job<BulkOperationJobData>) => {
      logger.info('Processing bulk operation job', {
        jobId: job.id,
        bulkOperationId: job.data.bulk_operation_id,
        operationType: job.data.operation_type,
        itemCount: job.data.items.length,
      });

      try {
        // Process the bulk operation with progress callback
        const result = await bulkOperationsService.processBulkOperation(
          job.data.bulk_operation_id,
          (progress) => {
            // Update job progress
            inBackground('Recording the progress of a bulk operation', job.progress(progress));
          }
        );

        logger.info('Bulk operation job completed', {
          jobId: job.id,
          bulkOperationId: job.data.bulk_operation_id,
          successCount: result.success_count,
          failureCount: result.failure_count,
        });

        return result;
      } catch (error: any) {
        logger.error('Bulk operation job failed', {
          jobId: job.id,
          bulkOperationId: job.data.bulk_operation_id,
          error: error.message,
          stack: error.stack,
        });

        throw error;
      }
    });

    this.isRunning = true;
    logger.info('Bulk operation worker started');
  }

  /**
   * Stop the worker
   */
  public async stop(): Promise<void> {
    if (!this.isRunning) {
      logger.warn('Bulk operation worker is not running');
      return;
    }

    await queueService.close();
    this.isRunning = false;
    logger.info('Bulk operation worker stopped');
  }
}

export const bulkOperationWorker = new BulkOperationWorker();
