import { useQuery } from '@tanstack/react-query';
import { microsoftStatus } from '../lib/microsoftApi';

/**
 * Whether this organization has a Microsoft 365 tenant connected.
 *
 * Helios is Google-first: Microsoft vocabulary (create-in-M365 options, M365
 * sync panels, "Google/Microsoft" filters) is only shown once a tenant is
 * actually connected. One cached request shared by every caller; false while
 * loading or on error, so Google-only installs never flash Microsoft copy.
 */
export function useMicrosoftConnected(): boolean {
  const { data } = useQuery({
    queryKey: ['integrations', 'microsoft-status'],
    queryFn: async (): Promise<boolean> => {
      // A refusal (no settings:read) or a failure counts as not connected.
      const status = await microsoftStatus().catch(() => null);
      return status?.is_configured === true;
    },
    staleTime: 5 * 60 * 1000,
    retry: false,
  });
  return data === true;
}
