import { api, apiAll, apiPage, apiPath, authFetch } from '../config/api';

const templatePath = (id: string): string => `/api/v1/bulk/templates/${encodeURIComponent(id)}`;

export interface BulkOperation {
  id: string;
  organization_id: string;
  operation_type: string;
  operation_name?: string;
  status: string;
  total_items: number;
  processed_items: number;
  success_count: number;
  failure_count: number;
  created_at: string;
  started_at?: string;
  completed_at?: string;
  progress?: number;
  results?: any[];
}

export interface ValidationError {
  row: number;
  column?: string;
  message: string;
}

export interface UploadResult {
  /** True when every row passed; the rows are ready to execute. */
  valid: boolean;
  rows: any[];
  errors: ValidationError[];
  meta: {
    total_rows: number;
    valid_rows: number;
    error_rows: number;
  };
  headers: string[];
}

/** The bulk routes answer core's reply shapes, read by api(); a refusal throws ApiError. */
export class BulkOperationsService {
  /**
   * Upload and validate CSV file. Answers whether every row passed, with the rows and each problem.
   */
  async uploadCSV(file: File, operationType: string): Promise<UploadResult> {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('operation_type', operationType);
    // Don't set Content-Type for FormData - browser sets it with boundary
    return api<UploadResult>('/api/v1/bulk/upload', { method: 'POST', body: formData });
  }

  /**
   * Preview bulk operation changes
   */
  previewOperation(operationType: string, items: any[]): Promise<any> {
    return api('/api/v1/bulk/preview', { method: 'POST', json: { operation_type: operationType, items } });
  }

  /**
   * Execute bulk operation
   */
  executeOperation(
    operationType: string,
    items: any[],
    operationName?: string
  ): Promise<{ bulk_operation_id: string; status: string; total_items: number }> {
    return api('/api/v1/bulk/execute', { method: 'POST', json: { operation_type: operationType, items, operation_name: operationName } });
  }

  /**
   * Get bulk operation status
   */
  getOperationStatus(bulkOperationId: string): Promise<BulkOperation> {
    return api<BulkOperation>(`/api/v1/bulk/status/${encodeURIComponent(bulkOperationId)}`);
  }

  /**
   * The most recent operations: one page of `limit`, newest first (the page shows a short recent list).
   */
  async getOperationHistory(limit: number = 50): Promise<BulkOperation[]> {
    return (await apiPage<BulkOperation>(`/api/v1/bulk/history?limit=${limit}`)).data;
  }

  /**
   * Download CSV template
   */
  async downloadTemplate(operationType: string): Promise<void> {
    const response = await authFetch(apiPath(`/bulk/template/${operationType}`));

    if (!response.ok) {
      throw new Error('Failed to download template');
    }

    const blob = await response.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${operationType}_template.csv`;
    document.body.appendChild(a);
    a.click();
    window.URL.revokeObjectURL(url);
    document.body.removeChild(a);
  }

  /**
   * Export data to CSV
   */
  async exportToCSV(data: any[], headers?: string[], filename?: string): Promise<void> {
    const response = await authFetch(apiPath('/bulk/export'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data, headers, filename }),
    });

    if (!response.ok) {
      throw new Error('Failed to export data');
    }

    const blob = await response.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || 'export.csv';
    document.body.appendChild(a);
    a.click();
    window.URL.revokeObjectURL(url);
    document.body.removeChild(a);
  }

  /**
   * Poll operation status until completion
   */
  async pollOperationStatus(
    bulkOperationId: string,
    onProgress: (operation: BulkOperation) => void,
    intervalMs: number = 2000
  ): Promise<BulkOperation> {
    return new Promise((resolve, reject) => {
      const poll = async () => {
        try {
          const operation = await this.getOperationStatus(bulkOperationId);
          onProgress(operation);

          if (operation.status === 'completed' || operation.status === 'failed') {
            resolve(operation);
          } else {
            setTimeout(poll, intervalMs);
          }
        } catch (error) {
          reject(error);
        }
      };

      poll();
    });
  }

  /**
   * Every template for the organization, read to the end.
   */
  getTemplates(): Promise<any[]> {
    return apiAll('/api/v1/bulk/templates?limit=500');
  }

  /**
   * Get a single template by ID
   */
  getTemplate(templateId: string): Promise<any> {
    return api(templatePath(templateId));
  }

  /**
   * Create a new template
   */
  createTemplate(params: {
    name: string;
    description?: string;
    operation_type: string;
    template_data: any;
  }): Promise<any> {
    return api('/api/v1/bulk/templates', { method: 'POST', json: params });
  }

  /**
   * Update a template
   */
  updateTemplate(templateId: string, updates: {
    name?: string;
    description?: string;
    template_data?: any;
  }): Promise<any> {
    return api(templatePath(templateId), { method: 'PUT', json: updates });
  }

  /**
   * Delete a template
   */
  async deleteTemplate(templateId: string): Promise<void> {
    await api(templatePath(templateId), { method: 'DELETE' });
  }
}

export const bulkOperationsService = new BulkOperationsService();
