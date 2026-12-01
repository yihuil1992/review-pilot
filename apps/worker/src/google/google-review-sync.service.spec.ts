import { describe, expect, it, vi } from "vitest";
import { googleOwnerReplyFields } from "@review-pilot/shared";
import { GoogleReviewSyncService, isReviewInSyncWindow, reviewProviderFieldsChanged } from "./google-review-sync.service.js";

vi.mock("bullmq", () => ({ Queue: class {} }));

const baseline = {
  authorName: "Customer",
  rating: 5,
  reviewText: "Great",
  reviewCreatedAt: new Date("2026-07-27T12:00:00.000Z"),
  hasOwnerReply: false,
  publishedReply: null,
  replyPublishedAt: null
};

describe("reviewProviderFieldsChanged", () => {
  it("does not treat an unchanged periodic sighting as an update", () => {
    expect(reviewProviderFieldsChanged(baseline, {
      ...baseline,
      reviewCreatedAt: new Date("2026-07-27T12:00:00.000Z")
    })).toBe(false);
  });

  it("detects provider field changes", () => {
    expect(reviewProviderFieldsChanged(baseline, {
      ...baseline,
      reviewText: "Updated review"
    })).toBe(true);
  });
});

describe("Google owner replies", () => {
  it("syncs a new owner reply even when the customer review is older than the window", () => {
    const review = { name: "reviews/1", updateTime: "2026-11-01T00:00:00Z", reviewReply: { comment: "Thanks!", updateTime: "2026-12-01T12:00:00Z" } };
    const window = { start: new Date("2026-12-01T11:00:00Z"), end: new Date("2026-12-01T13:00:00Z") };
    expect(isReviewInSyncWindow(review, window)).toBe(true);
    expect(isReviewInSyncWindow({ ...review, reviewReply: undefined }, window)).toBe(false);
  });

  it("preserves the actual reply even without a timestamp, and ignores blank replies", () => {
    const body = "Thank you!\nWe hope to see you again.";
    expect(googleOwnerReplyFields({ comment: body })).toEqual({
      hasOwnerReply: true, publishedReply: body, replyPublishedAt: null
    });
    expect(googleOwnerReplyFields({ comment: "  " })).toEqual(googleOwnerReplyFields());
  });

  it("repairs a known historical reply, skips unknown old reviews and imports new replies without drafting", async () => {
    const old = "2020-01-01T00:00:00Z";
    const fresh = new Date(Date.now() - 1000).toISOString();
    const review = (name: string, updateTime: string) => ({
      name, updateTime, starRating: "FIVE", reviewReply: { comment: "Owner response", updateTime }
    });
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      reviews: [review("known", old), review("unseen", old), review("recent", fresh)]
    }));
    try {
      const saved = { id: "id", status: "published", hasOwnerReply: true, updatedAt: new Date() };
      const prisma = {
        businessLocation: { findUnique: vi.fn().mockResolvedValue({
          id: "shop", enabled: true, googleAccountName: "accounts/shop", googleLocationName: "locations/shop"
        }) },
        googleAccount: { findUnique: vi.fn().mockResolvedValue({
          accessTokenEncrypted: "fixture", tokenExpiresAt: new Date(Date.now() + 120_000)
        }) },
        review: {
          findMany: vi.fn().mockResolvedValue([{ ...baseline, id: "legacy", googleReviewId: "known", status: "draft_ready" }]),
          update: vi.fn().mockResolvedValue(saved),
          create: vi.fn().mockResolvedValue(saved)
        }
      };
      const service = new GoogleReviewSyncService(prisma as never, { decryptSecret: () => "fixture" } as never,
        {} as never, { emitForLocation: vi.fn() } as never, {} as never);
      await expect(service.syncOne("shop", "test")).resolves.toMatchObject({ created: 1, updated: 1 });
      expect(prisma.review.update).toHaveBeenCalledWith({
        where: { id: "legacy" }, data: expect.objectContaining({ status: "published", hasOwnerReply: true, publishedReply: "Owner response" })
      });
      expect(prisma.review.create).toHaveBeenCalledExactlyOnceWith({
        data: expect.objectContaining({ googleReviewId: "recent", status: "published", hasOwnerReply: true })
      });
    } finally {
      fetch.mockRestore();
    }
  });
});
