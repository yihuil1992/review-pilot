import type { Prisma, ReviewStatus } from "@review-pilot/db";
import type { ReviewListStatus } from "@review-pilot/shared";

const completed: ReviewStatus[] = ["manual_handled", "published"];

export function reviewQueueStatus(review: { hasOwnerReply: boolean; status: ReviewStatus }) {
  if (review.hasOwnerReply) return "replied";
  return completed.includes(review.status) ? "handled" : "unhandled";
}

export function reviewQueueWhere(status: ReviewListStatus): Pick<Prisma.ReviewWhereInput, "status" | "hasOwnerReply"> {
  switch (status) {
    case "all": return {};
    case "replied": return { hasOwnerReply: true };
    case "handled": return { hasOwnerReply: false, status: { in: completed } };
    case "unhandled": return { hasOwnerReply: false, status: { notIn: completed } };
  }
}
