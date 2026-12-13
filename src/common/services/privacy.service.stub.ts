/**
 * Test double for PrivacyService: every account is public, so a unit test of
 * something else is not also a test of privacy. Override a method to model a
 * private account.
 */
export const openPrivacy = (overrides: Record<string, unknown> = {}) => ({
  isPrivateAccount: async () => false,
  canViewContent: async () => true,
  canViewPost: async () => true,
  assertCanViewContent: async () => undefined,
  audienceFilter: async () => ({ audience: { $ne: 'followers' } }),
  publicAudienceFilter: () => ({ audience: { $ne: 'followers' } }),
  isFollowing: async () => false,
  createFollow: async () => true,
  hasLiveBoost: async () => false,
  ...overrides,
});
