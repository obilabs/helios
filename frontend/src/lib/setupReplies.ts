/** Replies of the first-run setup and the setup link, as the server sends them. */
interface Reply<T> {
  data?: T;
  error?: { code?: string; message?: string };
}

/** GET /organization/setup/status */
export type SetupStatusReply = Reply<{ is_setup_complete: boolean; has_organization: boolean; has_admin: boolean }>;

/** What POST /organization/setup takes. */
export interface SetupBody {
  setup_token: string;
  organization_name: string;
  organization_domain: string;
  admin_email: string;
  admin_password: string;
  admin_first_name: string;
  admin_last_name: string;
}

export type SetupReply = Reply<{
  organization: { id: string; name: string; domain: string };
  admin: { id: string; email: string; first_name: string; last_name: string; role: string };
  signed_in: boolean;
}>;

/** POST /auth/verify-setup-token */
export type SetupLinkReply = Reply<{ email: string; first_name: string; last_name: string }>;

/** POST /auth/setup-password */
export type SetupPasswordReply = Reply<{ message?: string; google_password_set?: boolean }>;
