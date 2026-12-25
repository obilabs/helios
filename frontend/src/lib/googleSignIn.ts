/**
 * Sign in with Google settings (D-084): the shapes the API serves and the small
 * rules the Settings card uses, kept apart so they are tested.
 */
export interface GoogleSignInView {
  on: boolean;
  source: 'settings' | 'environment' | null;
  client_id: string | null;
  redirect_uri: string | null;
  project_id: string | null;
  updated_at: string | null;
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

export function signInSourceText(v: Pick<GoogleSignInView, 'source' | 'client_id' | 'updated_at'>): string {
  const id = v.client_id ? ` Client ${v.client_id.split('.')[0]}.` : '';
  if (v.source === 'settings') {
    return `On, using the client uploaded here${v.updated_at ? ` on ${new Date(v.updated_at).toLocaleDateString()}` : ''}.${id}`;
  }
  if (v.source === 'environment') {
    return `On, using the client set in the server's settings file.${id} A client uploaded here replaces it.`;
  }
  return 'Off.';
}

/**
 * Why a Sign in with Google came back refused, in words the person can act on.
 * The code is the `error` better-auth adds to the refusal address.
 */
export function googleRefusalText(code: string | null): string {
  switch (code) {
    case 'account_not_linked':
    case 'signup_disabled':
      return 'That Google account is not linked to anyone in Helios. Sign in with the Google account your administrator added, or ask them to add you.';
    case 'unable_to_create_session':
      return 'Your Helios account is not active, so Google sign-in was refused. Ask your administrator.';
    case 'access_denied':
      return 'Google sign-in was cancelled.';
    case 'state_mismatch':
    case 'state_not_found':
    case 'please_restart_the_process':
      return 'Google sign-in did not finish: it was started at a different address, or left too long. Try again from this page.';
    default:
      return 'Google sign-in did not finish. Try again, or sign in with your password.';
  }
}

/**
 * Where to start a Google sign-in. Google returns people only to the address
 * registered with it, so from any other address go there first.
 */
export function googleStartAddress(currentOrigin: string, address: string | null): string | null {
  if (!address) return null;
  try {
    const target = new URL(address).origin;
    return target === currentOrigin ? null : target;
  } catch {
    return null;
  }
}
