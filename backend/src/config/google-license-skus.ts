/**
 * Google licence catalogue: the ONE place in Helios that holds Google's product
 * ids, SKU ids and SKU names (google-license-catalogue.test.ts fails when one
 * appears anywhere else).
 *
 * Ids and names: Google "Product and SKU IDs"
 * (developers.google.com/workspace/admin/licensing/v1/how-tos/products).
 */

export type GoogleTier =
  | 'business_starter'
  | 'business_standard'
  | 'business_plus'
  | 'enterprise_starter'
  | 'enterprise_standard'
  | 'enterprise_plus'
  | 'enterprise_essentials'
  | 'enterprise_essentials_plus'
  | 'frontline_starter'
  | 'frontline_standard'
  | 'frontline_plus'
  | 'education'
  | 'legacy'
  | 'other'
  | 'addon';

export interface GoogleSku {
  name: string;
  tier: GoogleTier;
  /**
   * The customer usage report's parameter that holds this SKU's seat total.
   * Set only where Google's parameter list names this very edition
   * (developers.google.com/workspace/admin/reports/v1/appendix/usage/customer/accounts;
   * the list still uses the G Suite names). Every other SKU has no total in the
   * report, so its `seat_count` stays empty: never add a parameter Google does
   * not list, and never use another edition's.
   */
  seatTotalParameter?: string;
}

/** The product a person's Workspace edition belongs to. */
export const GOOGLE_WORKSPACE_PRODUCT = 'Google-Apps';
export const GOOGLE_VAULT_PRODUCT = 'Google-Vault';

/** SKUs of the Workspace product: skuId -> { name, tier }. */
export const GOOGLE_WORKSPACE_SKUS: Record<string, GoogleSku> = {
  // --- Business ---
  '1010020027': { name: 'Google Workspace Business Starter', tier: 'business_starter' },
  '1010020028': { name: 'Google Workspace Business Standard', tier: 'business_standard' },
  '1010020025': { name: 'Google Workspace Business Plus', tier: 'business_plus' },
  // --- Enterprise ---
  '1010020029': { name: 'Google Workspace Enterprise Starter', tier: 'enterprise_starter' },
  '1010020026': { name: 'Google Workspace Enterprise Standard', tier: 'enterprise_standard' },
  // Google's SKU page: "Enterprise Plus (formerly G Suite Enterprise)", the report's edition name.
  '1010020020': { name: 'Google Workspace Enterprise Plus', tier: 'enterprise_plus', seatTotalParameter: 'gsuite_enterprise_total_licenses' },
  '1010060001': { name: 'Google Workspace Essentials', tier: 'other' },
  '1010060003': { name: 'Google Workspace Enterprise Essentials', tier: 'enterprise_essentials' },
  '1010060005': { name: 'Google Workspace Enterprise Essentials Plus', tier: 'enterprise_essentials_plus' },
  // --- Frontline ---
  '1010020030': { name: 'Google Workspace Frontline Starter', tier: 'frontline_starter' },
  '1010020031': { name: 'Google Workspace Frontline Standard', tier: 'frontline_standard' },
  '1010020034': { name: 'Google Workspace Frontline Plus', tier: 'frontline_plus' },
  // --- Continuity, nonprofit, education ---
  '1010020035': { name: 'Google Workspace Business Continuity', tier: 'other' },
  '1010020036': { name: 'Google Workspace Business Continuity Plus', tier: 'other' },
  'Google-Apps-For-Nonprofits': { name: 'Google Workspace for Nonprofits', tier: 'other' },
  'Google-Apps-For-Education': { name: 'Google Workspace for Education - Fundamentals', tier: 'education' },
  '1010070001': { name: 'Google Workspace for Education Fundamentals', tier: 'education' },
  '1010070004': { name: 'Google Workspace for Education Gmail Only', tier: 'education' },
  // --- Legacy G Suite (string SKU ids) ---
  'Google-Apps-For-Business': { name: 'G Suite Basic', tier: 'legacy', seatTotalParameter: 'gsuite_basic_total_licenses' },
  'Google-Apps-Unlimited': { name: 'G Suite Business', tier: 'legacy', seatTotalParameter: 'gsuite_unlimited_total_licenses' },
  'Google-Apps-Lite': { name: 'G Suite Lite', tier: 'legacy' },
  'Google-Apps-For-Postini': { name: 'Google Apps Message Security', tier: 'legacy' },
};

export const GOOGLE_VAULT_SKUS: Record<string, GoogleSku> = {
  'Google-Vault': { name: 'Google Vault', tier: 'addon', seatTotalParameter: 'vault_total_licenses' },
  'Google-Vault-Former-Employee': { name: 'Google Vault - Former Employee', tier: 'addon' }, // vocabulary-allow: Google's own SKU id and name
};

export interface GoogleLicenseProduct {
  productId: string;
  name: string;
  skus: Record<string, GoogleSku>;
}

/** The products whose licences Helios reads, the Workspace editions first. */
export const GOOGLE_LICENSE_PRODUCTS: GoogleLicenseProduct[] = [
  { productId: GOOGLE_WORKSPACE_PRODUCT, name: 'Google Workspace', skus: GOOGLE_WORKSPACE_SKUS },
  { productId: GOOGLE_VAULT_PRODUCT, name: 'Google Vault', skus: GOOGLE_VAULT_SKUS },
  {
    productId: '101031',
    name: 'Google Workspace for Education',
    skus: {
      '1010310005': { name: 'Google Workspace for Education Standard', tier: 'education' },
      '1010310006': { name: 'Google Workspace for Education Standard (Staff)', tier: 'education' },
      '1010310007': { name: 'Google Workspace for Education Standard (Extra Student)', tier: 'education' },
      '1010310008': { name: 'Google Workspace for Education Plus', tier: 'education' },
      '1010310009': { name: 'Google Workspace for Education Plus (Staff)', tier: 'education' },
      '1010310010': { name: 'Google Workspace for Education Plus (Extra Student)', tier: 'education' },
      '1010310002': { name: 'Google Workspace for Education Plus - Legacy', tier: 'education' },
      '1010310003': { name: 'Google Workspace for Education Plus - Legacy (Student)', tier: 'education' },
    },
  },
  {
    productId: '101034',
    name: 'Google Workspace Archived User',
    skus: {
      '1010340001': { name: 'Google Workspace Enterprise Plus - Archived User', tier: 'other' },
      '1010340002': { name: 'G Suite Business - Archived User', tier: 'other' },
      '1010340003': { name: 'Google Workspace Business Plus - Archived User', tier: 'other' },
      '1010340004': { name: 'Google Workspace Enterprise Standard - Archived User', tier: 'other' },
      '1010340005': { name: 'Google Workspace Business Starter - Archived User', tier: 'other' },
      '1010340006': { name: 'Google Workspace Business Standard - Archived User', tier: 'other' },
      '1010340007': { name: 'Google Workspace for Education Fundamentals - Archived User', tier: 'education' },
    },
  },
];

/** The catalogue's entry for a SKU id (unique across products), or undefined. */
function findSku(skuId: string): GoogleSku | undefined {
  return GOOGLE_LICENSE_PRODUCTS.find((p) => Object.hasOwn(p.skus, skuId))?.skus[skuId];
}

/** The product a SKU belongs to, or null when the catalogue does not know it. */
export function productOfSku(skuId: string): string | null {
  return GOOGLE_LICENSE_PRODUCTS.find((p) => Object.hasOwn(p.skus, skuId))?.productId ?? null;
}

/** The SKUs the usage report has a seat total for. */
export const SEAT_TOTAL_SKUS: Array<{ productId: string; skuId: string; parameter: string }> =
  GOOGLE_LICENSE_PRODUCTS.flatMap((p) =>
    Object.entries(p.skus).flatMap(([skuId, sku]) =>
      sku.seatTotalParameter ? [{ productId: p.productId, skuId, parameter: sku.seatTotalParameter }] : []));

/** Google's name for a SKU: the catalogue's, else the one Google sent with it, else the raw id (never a guess). */
export function skuName(skuId: string, reported?: string | null): string {
  return findSku(skuId)?.name ?? (reported?.trim() || skuId);
}

/** Canonical tier for entitlement checks, or null if unknown. */
export function skuTier(skuId: string): GoogleTier | null {
  return findSku(skuId)?.tier ?? null;
}

/**
 * Feature entitlement by tier (minimum-edition gates, for license-aware feature
 * flags — resolve capabilities from the union of assigned SKUs, render
 * "needs <edition>" instead of hitting a raw Google 403).
 */
const TIER_RANK: Record<GoogleTier, number> = {
  legacy: 0,
  education: 0,
  other: 0,
  frontline_starter: 1,
  business_starter: 1,
  frontline_standard: 2,
  business_standard: 2,
  frontline_plus: 3,
  business_plus: 3,
  enterprise_starter: 3,
  enterprise_essentials: 3,
  enterprise_standard: 4,
  enterprise_essentials_plus: 4,
  enterprise_plus: 5,
  addon: 0,
};

/** True if `have` meets or exceeds `min` on the rough edition ladder. */
export function tierMeets(have: GoogleTier | null, min: GoogleTier): boolean {
  if (!have) return false;
  return TIER_RANK[have] >= TIER_RANK[min];
}

/**
 * Tiers whose base edition INCLUDES Google Vault (retention + legal holds).
 * Vault is NOT a clean rank threshold — Business Standard (rank 2) lacks it while
 * Frontline Standard (rank 2) has it — so it is an explicit set, not tierMeets().
 * Business Starter/Standard and Frontline Starter do NOT include Vault.
 */
const VAULT_ELIGIBLE_TIERS = new Set<GoogleTier>([
  'business_plus',
  'enterprise_starter',
  'enterprise_standard',
  'enterprise_plus',
  'enterprise_essentials',
  'enterprise_essentials_plus',
  'frontline_standard',
  'frontline_plus',
]);

/** True if this SKU includes Google Vault. The standalone Vault add-on SKUs count too. */
export function skuHasVault(skuId: string): boolean {
  if (GOOGLE_VAULT_SKUS[skuId]) return true;
  const tier = skuTier(skuId);
  return tier ? VAULT_ELIGIBLE_TIERS.has(tier) : false;
}
