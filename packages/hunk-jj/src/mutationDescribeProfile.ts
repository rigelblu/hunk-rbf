/** Names the measured native Describe profiles; unknown platforms and versions refuse before authoring. */
const JJ_DESCRIBE_VERSIONS: readonly string[] = ["0.47.1", "0.48.0"];

/** Identifies the profile one admitted version was measured under. */
export function describeProfileId(version: string): string {
  return `jj-${version}/darwin/resolved-branches-v2`;
}

/** Tells whether any version is qualified here, so an unqualified platform never starts JJ. */
export function supportsDescribePlatform(platform: NodeJS.Platform): boolean {
  return platform === "darwin";
}

/** Admits only the platform and exact native versions qualified by the Describe contract suite. */
export function supportsDescribeProfile(version: string, platform: NodeJS.Platform): boolean {
  return JJ_DESCRIBE_VERSIONS.includes(version) && supportsDescribePlatform(platform);
}
