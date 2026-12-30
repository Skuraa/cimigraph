export const COMMUNITY_COLORS = [
  '#ef4444', // red
  '#f97316', // orange
  '#eab308', // yellow
  '#22c55e', // green
  '#06b6d4', // cyan
  '#3b82f6', // blue
  '#8b5cf6', // violet
  '#d946ef', // fuchsia
  '#ec4899', // pink
  '#f43f5e', // rose
  '#14b8a6', // teal
  '#84cc16', // lime
];

export const getCommunityColor = (communityIndex: string | number): string => {
  if (typeof communityIndex === 'string') {
    // Keep colors for older indexes while treating new IDs as opaque strings.
    const legacy = /^comm_(\d+)$/.exec(communityIndex);
    if (legacy && Number.isSafeInteger(Number(legacy[1]))) {
      return COMMUNITY_COLORS[Number(legacy[1]) % COMMUNITY_COLORS.length];
    }
    let hash = 0;
    for (let i = 0; i < communityIndex.length; i++) {
      hash = (Math.imul(hash, 31) + communityIndex.charCodeAt(i)) >>> 0;
    }
    return COMMUNITY_COLORS[hash % COMMUNITY_COLORS.length];
  }
  return COMMUNITY_COLORS[communityIndex % COMMUNITY_COLORS.length];
};
