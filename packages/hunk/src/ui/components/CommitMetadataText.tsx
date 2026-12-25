import type { ReactNode } from "react";
import { TextAttributes } from "@opentui/core";

/** Render commit authors and relative times with shared history color roles. */
export function CommitMetadataText({
  author,
  authorColor,
  relativeTime,
  relativeTimeColor,
  separatorColor,
  attributes = TextAttributes.NONE,
}: {
  author?: string;
  authorColor: string;
  relativeTime?: string;
  relativeTimeColor: string;
  separatorColor: string;
  attributes?: number;
}): ReactNode {
  return (
    <text attributes={attributes}>
      {author ? <span fg={authorColor}>{author}</span> : null}
      {author && relativeTime ? <span fg={separatorColor}> · </span> : null}
      {relativeTime ? <span fg={relativeTimeColor}>{relativeTime}</span> : null}
    </text>
  );
}
