/** True for an entry in a user listing that Google reports as deleted. */
export function isDeletedListing(user: { deletionTime?: unknown } | null | undefined): boolean {
  return !!user && user.deletionTime !== undefined && user.deletionTime !== null && user.deletionTime !== '';
}
