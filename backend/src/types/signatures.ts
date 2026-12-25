/**
 * Email Signature Management Types
 *
 * Types for signature templates, assignments, campaigns, tracking, and permissions.
 */

// ==========================================
// TEMPLATE TYPES
// ==========================================

export type SignatureTemplateStatus = 'draft' | 'active' | 'archived';

export interface SignatureTemplate {
  id: string;
  organizationId: string;

  // Template identification
  name: string;
  description?: string | null;

  // Content
  htmlContent: string;
  plainTextContent?: string | null;

  // Merge fields used in this template
  mergeFields: string[];

  // Flags
  isDefault: boolean;
  isCampaignTemplate: boolean;

  // Status
  status: SignatureTemplateStatus;
  version: number;

  // Audit
  createdBy?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateSignatureTemplateDTO {
  name: string;
  description?: string;
  htmlContent: string;
  plainTextContent?: string;
  mergeFields?: string[];
  isDefault?: boolean;
  isCampaignTemplate?: boolean;
  status?: SignatureTemplateStatus;
}

export interface UpdateSignatureTemplateDTO {
  name?: string;
  description?: string;
  htmlContent?: string;
  plainTextContent?: string;
  mergeFields?: string[];
  isDefault?: boolean;
  isCampaignTemplate?: boolean;
  status?: SignatureTemplateStatus;
}

// ==========================================
// ASSIGNMENT TYPES
// ==========================================

export type AssignmentType = 'user' | 'group' | 'dynamic_group' | 'department' | 'ou' | 'organization';

export interface SignatureAssignment {
  id: string;
  organization_id: string;
  template_id: string;

  // Assignment details
  assignment_type: AssignmentType;
  target_id?: string | null;  // user_id, group_id, department_id (null for 'organization')
  target_value?: string | null;  // For OU path strings

  // Priority (lower = higher priority)
  priority: number;

  // Status
  is_active: boolean;

  // Audit
  created_by?: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface CreateSignatureAssignmentDTO {
  templateId: string;
  assignmentType: AssignmentType;
  targetId?: string;
  targetValue?: string;
  priority?: number;
  isActive?: boolean;
}

export interface UpdateSignatureAssignmentDTO {
  priority?: number;
  isActive?: boolean;
}

// ==========================================
// USER SIGNATURE STATUS
// ==========================================

export type SyncStatus = 'pending' | 'syncing' | 'synced' | 'failed' | 'error' | 'skipped';

export interface UserSignatureStatus {
  id: string;
  userId: string;
  organizationId: string;

  // Current template
  currentTemplateId?: string | null;
  activeCampaignId?: string | null;

  // Assignment source
  assignmentSource?: string | null;  // 'direct', 'group', 'dynamic_group', 'department', 'ou', 'organization'
  assignmentId?: string | null;

  // Cached rendered signature
  renderedHtml?: string | null;

  // Sync status
  lastSyncedAt?: Date | null;
  syncStatus: SyncStatus;
  syncError?: string | null;
  googleSignatureHash?: string | null;  // SHA256 to detect external changes

  // Retry info
  syncAttempts: number;
  lastSyncAttemptAt?: Date | null;

  // Audit
  createdAt: Date;
  updatedAt: Date;
}

// ==========================================
// MERGE FIELDS
// ==========================================

export interface MergeField {
  key: string;            // e.g., 'full_name', 'job_title'
  display_name: string;    // e.g., 'Full Name', 'Job Title'
  description: string;    // e.g., 'The user\'s full name'
  category: string;       // e.g., 'Personal', 'Contact', 'Organization'
  example: string;        // e.g., 'John Smith'
  database_column?: string; // Column in the person_directory view
  transform?: string;     // Optional transformation (e.g., 'uppercase', 'lowercase')
}

// Available merge fields
export const MERGE_FIELDS: MergeField[] = [
  // Personal Information
  {
    key: 'professional_designation',
    display_name: 'Professional Designation',
    description: 'Post-nominal letters (CPA, P.Eng, PMP)',
    category: 'Personal',
    example: 'CPA',
    database_column: 'professional_designation',
  },
  {
    key: 'full_name_with_designation',
    display_name: 'Full Name with Designation',
    description: 'Full name followed by the designation when the person has one',
    category: 'Personal',
    example: 'John Smith, CPA',
  },
  {
    key: 'full_name',
    display_name: 'Full Name',
    description: 'The user\'s full name (first + last)',
    category: 'Personal',
    example: 'John Smith',
  },
  {
    key: 'first_name',
    display_name: 'First Name',
    description: 'The user\'s first name',
    category: 'Personal',
    example: 'John',
    database_column: 'first_name',
  },
  {
    key: 'last_name',
    display_name: 'Last Name',
    description: 'The user\'s last name',
    category: 'Personal',
    example: 'Smith',
    database_column: 'last_name',
  },
  {
    key: 'preferred_name',
    display_name: 'Preferred Name',
    description: 'The user\'s preferred or display name',
    category: 'Personal',
    example: 'Johnny',
    database_column: 'preferred_name',
  },
  {
    key: 'pronouns',
    display_name: 'Pronouns',
    description: 'The user\'s pronouns',
    category: 'Personal',
    example: 'he/him',
    database_column: 'pronouns',
  },

  // Professional Information
  {
    key: 'job_title',
    display_name: 'Job Title',
    description: 'The user\'s job title',
    category: 'Professional',
    example: 'Software Engineer',
    database_column: 'job_title_name',
  },
  {
    key: 'department',
    display_name: 'Department',
    description: 'The user\'s department name',
    category: 'Professional',
    example: 'Engineering',
  },
  {
    key: 'manager_name',
    display_name: 'Manager Name',
    description: 'The name of the user\'s manager',
    category: 'Professional',
    example: 'Jane Doe',
  },

  // Contact Information
  {
    key: 'email',
    display_name: 'Email',
    description: 'The user\'s work email address',
    category: 'Contact',
    example: 'john.smith@company.com',
    database_column: 'email',
  },
  {
    key: 'work_phone',
    display_name: 'Work Phone',
    description: 'The user\'s work phone number',
    category: 'Contact',
    example: '+1 (555) 123-4567',
    database_column: 'work_phone',
  },
  {
    key: 'mobile_phone',
    display_name: 'Mobile Phone',
    description: 'The user\'s mobile phone number',
    category: 'Contact',
    example: '+1 (555) 987-6543',
    database_column: 'mobile_phone',
  },
  {
    key: 'location',
    display_name: 'Location',
    description: 'The user\'s office location',
    category: 'Contact',
    example: 'San Francisco, CA',
    database_column: 'location',
  },

  // Organization Information
  {
    key: 'company_name',
    display_name: 'Company Name',
    description: 'The organization name',
    category: 'Organization',
    example: 'Acme Inc.',
  },
  {
    key: 'company_website',
    display_name: 'Company Website',
    description: 'The organization website URL',
    category: 'Organization',
    example: 'https://www.acme.com',
  },
  {
    key: 'company_address',
    display_name: 'Company Address',
    description: 'The organization physical address',
    category: 'Organization',
    example: '123 Main St, San Francisco, CA 94102',
  },
  {
    key: 'company_phone',
    display_name: 'Company Phone',
    description: 'The organization main phone number',
    category: 'Organization',
    example: '+1 (555) 000-0000',
  },

  // Social Media
  {
    key: 'linkedin_url',
    display_name: 'LinkedIn URL',
    description: 'The user\'s LinkedIn profile URL',
    category: 'Social',
    example: 'https://linkedin.com/in/johnsmith',
    database_column: 'linkedin_url',
  },
  {
    key: 'twitter_url',
    display_name: 'Twitter/X URL',
    description: 'The user\'s Twitter/X profile URL',
    category: 'Social',
    example: 'https://twitter.com/johnsmith',
    database_column: 'twitter_url',
  },
];

// Get merge field by key
export function getMergeField(key: string): MergeField | undefined {
  return MERGE_FIELDS.find(f => f.key === key);
}

// Get merge fields by category
export function getMergeFieldsByCategory(category: string): MergeField[] {
  return MERGE_FIELDS.filter(f => f.category === category);
}

// Get all merge field categories
export function getMergeFieldCategories(): string[] {
  return [...new Set(MERGE_FIELDS.map(f => f.category))];
}

// ==========================================
// CAMPAIGN TYPES
// ==========================================

export type CampaignStatus = 'draft' | 'scheduled' | 'active' | 'paused' | 'completed' | 'cancelled';

export interface SignatureCampaign {
  id: string;
  organizationId: string;

  // Campaign details
  name: string;
  description?: string | null;

  // Template
  templateId: string;
  bannerUrl?: string | null;
  bannerLinkUrl?: string | null;
  bannerAltText?: string | null;

  // Schedule
  startDate?: Date | null;
  endDate?: Date | null;
  timezone: string;

  // Status
  status: CampaignStatus;

  // Tracking
  enableTracking: boolean;
  trackingPixelUrl?: string | null;

  // Stats (cached for performance)
  totalRecipients: number;
  totalOpens: number;
  uniqueOpens: number;

  // Audit
  createdBy?: string | null;
  createdAt: Date;
  updatedAt: Date;
  launchedAt?: Date | null;
  launchedBy?: string | null;
  completedAt?: Date | null;
}

export interface CreateCampaignDTO {
  name: string;
  description?: string;
  templateId: string;
  bannerUrl?: string;
  bannerLinkUrl?: string;
  bannerAltText?: string;
  startDate?: string | Date;
  endDate?: string | Date;
  timezone?: string;
  enableTracking?: boolean;
}

export interface UpdateCampaignDTO {
  name?: string;
  description?: string;
  templateId?: string;
  bannerUrl?: string;
  bannerLinkUrl?: string;
  bannerAltText?: string;
  startDate?: string | Date;
  endDate?: string | Date;
  timezone?: string;
  enableTracking?: boolean;
  status?: CampaignStatus;
}

// ==========================================
// TRACKING TYPES
// ==========================================

export interface TrackingPixel {
  id: string;
  organizationId: string;
  campaignId: string;
  userId: string;
  token: string;  // URL-safe unique token
  createdAt: Date;
}

export interface TrackingEvent {
  id: string;
  pixelId: string;
  organizationId: string;
  campaignId: string;
  userId: string;

  // Event details
  ipHash: string;  // Hashed IP for privacy
  userAgent?: string | null;
  referer?: string | null;

  // Geo data (optional, from GeoIP lookup)
  country?: string | null;
  region?: string | null;
  city?: string | null;

  // Uniqueness detection
  isFirstOpen: boolean;

  // Timestamp
  createdAt: Date;
}

// ==========================================
// CAMPAIGN ANALYTICS
// ==========================================

export interface CampaignAnalytics {
  campaignId: string;

  // Summary stats
  totalRecipients: number;
  totalOpens: number;
  uniqueOpens: number;
  openRate: number;  // uniqueOpens / totalRecipients * 100

  // Time series
  opensByDay: { date: string; opens: number; uniqueOpens: number }[];

  // Top performers
  topPerformers: { userId: string; userName: string; userEmail: string; opens: number }[];

  // Geographic distribution
  geoDistribution: { country: string; opens: number }[];
}

// ==========================================
// EFFECTIVE SIGNATURE (view result)
// ==========================================

export type EffectiveSignatureSource = AssignmentType | 'campaign';

export interface UserEffectiveSignature {
  person_id: string;
  organization_id: string;
  assignment_id: string;
  template_id: string;
  source: EffectiveSignatureSource;
  // Campaign banner overlay (only present when source is 'campaign')
  banner_url?: string | null;
  banner_link?: string | null;
  banner_alt_text?: string | null;
}

// ==========================================
// API RESPONSE TYPES
// ==========================================

export interface TemplateWithAssignmentCount extends SignatureTemplate {
  assignmentCount: number;
  affectedUsers: number;
}

export interface DeploymentStatus {
  totalUsers: number;
  pending: number;
  syncing: number;
  synced: number;
  failed: number;
  error: number;
  skipped: number;
  lastDeploymentAt?: Date;
}

export interface RenderedSignature {
  html: string;
  plain_text: string;
  merge_fields_used: string[];
  missing_fields: string[];
}
