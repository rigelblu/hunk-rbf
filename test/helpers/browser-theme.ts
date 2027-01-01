import type { ReviewProducer } from "../../packages/hunk/src/app/review/producer";
import {
  parseReviewSharedState,
  REVIEW_SHARED_STATE_CURRENT_RESOURCE_ID,
} from "../../packages/hunk/src/session/reviewSharedState";

/** Read the current browser theme from a small single-chunk test review. */
export async function readTestBrowserTheme(producer: ReviewProducer) {
  const result = await producer.readResource({
    generation: producer.getPublication().generation,
    resourceId: REVIEW_SHARED_STATE_CURRENT_RESOURCE_ID,
    offset: 0,
    length: 64 * 1024,
  });
  if (!result.ok) throw new Error(JSON.stringify(result));
  return parseReviewSharedState(JSON.parse(Buffer.from(result.chunk.data, "base64").toString()))
    ?.presentation.theme.id;
}
