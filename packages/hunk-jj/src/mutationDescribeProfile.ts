/** Names the measured native Describe profile; unknown platforms and versions refuse before authoring. */
export const JJ_DESCRIBE_VERSION = "0.46.0";
export const JJ_DESCRIBE_PROFILE_ID = "jj-0.46.0/darwin/resolved-inventory-v1";

/** Admits only the platform and exact native version qualified by the Describe contract suite. */
export function supportsDescribeProfile(version: string, platform: NodeJS.Platform): boolean {
  return version === JJ_DESCRIBE_VERSION && platform === "darwin";
}
