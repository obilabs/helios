import { QueryClient } from '@tanstack/react-query';

// The one place the app's query defaults are set.
export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // Data is fresh for 5 minutes
        staleTime: 5 * 60 * 1000,
        // Keep unused data in cache for 30 minutes
        gcTime: 30 * 60 * 1000,
        // A failed read is tried once more; reading again changes nothing
        retry: 1,
        // Refetch when window regains focus
        refetchOnWindowFocus: true,
        // Don't refetch on mount if data exists
        refetchOnMount: false,
      },
      mutations: {
        // A failed change is never sent again on its own. A second attempt can
        // succeed where the first was refused, so the person sees an error for
        // something that then happened anyway. The admin decides whether to retry.
        retry: 0,
      },
    },
  });
}
