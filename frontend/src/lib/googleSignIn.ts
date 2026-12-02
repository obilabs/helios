/**
 * Sign in with Google settings (D-084): the shapes the API serves and the small
 * rules the Settings card uses, kept apart so they are tested.
 */
export interface GoogleSignInView {
  on: boolean;
  source: 'settings' | 'environment' | null;
  clientId: string | null;
  redirectUri: string | null;
  projectId: string | null;
  updatedAt: string | null;
  warning?: string | null;
}

/** Google Cloud pages for the project, so the admin lands in the right one. */
export function consoleLinks(projectId: string | null): { overview: string; createClient: string } {
  const q = projectId ? `?project=${encodeURIComponent(projectId)}` : '';
  return {
    overview: `https://console.cloud.google.com/auth/overview${q}`,
    createClient: `https://console.cloud.google.com/auth/clients/create${q}`,
  };
}

export function signInSourceText(v: Pick<GoogleSignInView, 'source' | 'clientId' | 'updatedAt'>): string {
  const id = v.clientId ? ` Client ${v.clientId.split('.')[0]}.` : '';
  if (v.source === 'settings') {
    return `On, using the client uploaded here${v.updatedAt ? ` on ${new Date(v.updatedAt).toLocaleDateString()}` : ''}.${id}`;
  }
  if (v.source === 'environment') {
    return `On, using the client set in the server's settings file.${id} A client uploaded here replaces it.`;
  }
  return 'Off.';
}
