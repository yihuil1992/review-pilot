ALTER TABLE "Review" ADD COLUMN "hasOwnerReply" BOOLEAN NOT NULL DEFAULT false;

-- Test publishes also stored their body in publishedReply, with no Google timestamp.
UPDATE "Review" AS r
SET "hasOwnerReply" = true, "status" = 'published'
WHERE r."publishedReply" ~ '[^[:space:]]'
  AND (r."replyPublishedAt" IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM "ReviewAction" AS a
    WHERE a."reviewId" = r.id AND a.type = 'published'
      AND a.metadata->>'testMode' = 'true'
  ));
