import { Inject, Injectable, OnApplicationShutdown } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import { Prisma } from "@review-pilot/db";
import { assertExternalActionsAllowed, googleOwnerReplyFields, semanticJobNames, semanticQueueName, type SemanticJobData } from "@review-pilot/shared";
import { Queue } from "bullmq";
import { PrismaService } from "../prisma.service.js";
import { CryptoService } from "../security/crypto.service.js";
import { SettingsService } from "../settings/settings.service.js";
import { WebhookEmitterService } from "../webhooks/webhook-emitter.service.js";
import { ScheduledWorkService } from "../scheduled-work.service.js";

const reviewSyncStatusKey = "reviewSyncStatus";
const reviewSyncIntervalMs = 60 * 60 * 1000;

type ReviewSyncStatus = {
  enabled: boolean;
  enabledAt: string | null;
  intervalMinutes: number;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  nextRunAt: string | null;
  syncWindowStartAt: string | null;
  syncWindowEndAt: string | null;
  status: "idle" | "running" | "succeeded" | "failed" | "disabled";
  locationsScanned: number;
  reviewsSeen: number;
  created: number;
  updated: number;
  error: string | null;
};

@Injectable()
export class GoogleReviewSyncService implements OnApplicationShutdown {
  private readonly semanticQueue = new Queue<SemanticJobData>(semanticQueueName, {
    connection: redisConnection()
  });
  private running = false;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CryptoService) private readonly crypto: CryptoService,
    @Inject(SettingsService) private readonly settings: SettingsService,
    @Inject(WebhookEmitterService) private readonly webhooks: WebhookEmitterService,
    @Inject(ScheduledWorkService) private readonly scheduled: ScheduledWorkService
  ) {}

  async onApplicationShutdown() {
    await this.semanticQueue.close();
  }

  @Cron(CronExpression.EVERY_HOUR)
  async syncOnSchedule() {
    return this.scheduled.run(() => this.runScheduledSync());
  }

  private async runScheduledSync() {
    if (process.env.REVIEW_SYNC_SCHEDULER_ENABLED === "false") {
      await this.writeStatus({
        ...emptyStatus("disabled"),
        enabled: false,
        nextRunAt: null
      });
      return;
    }

    await this.syncAll("schedule");
  }

  async syncAll(source: string) {
    if (this.running) {
      return;
    }

    this.running = true;
    const startedAt = new Date();
    const nextRunAt = new Date(startedAt.getTime() + reviewSyncIntervalMs);
    const previousStatus = await this.readStatus();
    const enabledAt = resolveEnabledAt(previousStatus, startedAt);
    const syncWindow = {
      start: parseDate(previousStatus?.status === "succeeded" ? previousStatus.syncWindowEndAt : previousStatus?.syncWindowStartAt) ?? enabledAt,
      end: startedAt
    };
    const status = {
      ...emptyStatus("running"),
      enabled: process.env.REVIEW_SYNC_SCHEDULER_ENABLED !== "false",
      enabledAt: enabledAt.toISOString(),
      lastStartedAt: startedAt.toISOString(),
      nextRunAt: nextRunAt.toISOString(),
      syncWindowStartAt: syncWindow.start.toISOString(),
      syncWindowEndAt: syncWindow.end.toISOString()
    } satisfies ReviewSyncStatus;
    await this.writeStatus(status);

    try {
      const locations = await this.prisma.businessLocation.findMany({
        where: {
          enabled: true,
          OR: [{ googleOpenStatus: null }, { googleOpenStatus: { not: "CLOSED_PERMANENTLY" } }]
        },
        include: { googleAccount: true },
        orderBy: { businessName: "asc" }
      });

      let reviewsSeen = 0;
      let created = 0;
      let updated = 0;

      for (const location of locations) {
        const result = await this.syncLocation(location, syncWindow);
        await this.webhooks.emitForLocation(location.id, {
          eventType: "sync.completed",
          resourceType: "location",
          resourceId: location.id,
          resourceVersion: new Date().toISOString(),
          data: { source, locationId: location.id, ...result }
        });
        reviewsSeen += result.reviewsSeen;
        created += result.created;
        updated += result.updated;
      }

      await this.writeStatus({
        enabled: true,
        enabledAt: enabledAt.toISOString(),
        intervalMinutes: 60,
        lastStartedAt: startedAt.toISOString(),
        lastFinishedAt: new Date().toISOString(),
        nextRunAt: nextRunAt.toISOString(),
        syncWindowStartAt: syncWindow.start.toISOString(),
        syncWindowEndAt: syncWindow.end.toISOString(),
        status: "succeeded",
        locationsScanned: locations.length,
        reviewsSeen,
        created,
        updated,
        error: null
      });

      return { ok: true, source, locationsScanned: locations.length, reviewsSeen, created, updated };
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 500) : "Review sync failed";
      await this.writeStatus({
        ...status,
        lastFinishedAt: new Date().toISOString(),
        status: "failed",
        error: message
      });
      throw error;
    } finally {
      this.running = false;
    }
  }

  async syncOne(locationId: string, source: string) {
    const location = await this.prisma.businessLocation.findUnique({ where: { id: locationId }, include: { googleAccount: true } });
    if (!location) throw new Error("Business location not found");
    if (!location.enabled || location.googleOpenStatus === "CLOSED_PERMANENTLY") {
      throw new Error("Business location is not enabled for review sync");
    }
    const end = new Date();
    const start = new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000);
    const result = await this.syncLocation(location, { start, end });
    return { ok: true, source, locationId, ...result };
  }

  private async syncLocation(location: LocationWithAccount, syncWindow: { start: Date; end: Date }) {
    const token = await this.getAccessToken(location.googleAccountId);
    const reviewCollectionName = buildReviewCollectionName(location);
    let pageToken: string | undefined;
    let reviewsSeen = 0;
    let created = 0;
    let updated = 0;

    do {
      const url = new URL(`https://mybusiness.googleapis.com/v4/${reviewCollectionName}/reviews`);
      url.searchParams.set("pageSize", "50");
      if (pageToken) {
        url.searchParams.set("pageToken", pageToken);
      }

      const response = await googleFetch<GoogleReviewsResponse>(url.toString(), token);
      const page = response.reviews ?? [];
      const stored = await this.prisma.review.findMany({
        where: { businessLocationId: location.id, googleReviewId: { in: page.map(providerReviewId) } },
        select: {
          id: true, googleReviewId: true, status: true, authorName: true, rating: true, reviewText: true,
          reviewCreatedAt: true, hasOwnerReply: true, publishedReply: true, replyPublishedAt: true
        }
      });
      const byGoogleId = new Map(stored.map((item) => [item.googleReviewId, item]));
      for (const review of page) {
        const googleReviewId = providerReviewId(review);
        const existing = byGoogleId.get(googleReviewId);
        const updateData = reviewUpdateData(review);
        // Also reconcile replies on known older reviews missed by earlier sync windows.
        const repairStatus = existing && updateData.hasOwnerReply && existing.status !== "published";
        if (!isReviewInSyncWindow(review, syncWindow) && !repairStatus &&
            !(existing && ownerReplyChanged(existing, updateData))) continue;

        reviewsSeen += 1;
        if (existing) {
          if (!repairStatus && !reviewProviderFieldsChanged(existing, updateData)) {
            continue;
          }
          const savedReview = await this.prisma.review.update({
            where: { id: existing.id },
            data: { ...updateData, ...(updateData.hasOwnerReply ? { status: "published" } : {}) }
          });
          await this.webhooks.emitForLocation(location.id, {
            eventType: "review.updated",
            resourceType: "review",
            resourceId: savedReview.id,
            resourceVersion: savedReview.updatedAt.toISOString(),
            data: { locationId: location.id, status: savedReview.status }
          });
          updated += 1;
        } else {
          const createdReview = await this.prisma.review.create({
            data: reviewCreateData(location.id, googleReviewId, review)
          });
          await this.webhooks.emitForLocation(location.id, {
            eventType: "review.created",
            resourceType: "review",
            resourceId: createdReview.id,
            resourceVersion: createdReview.updatedAt.toISOString(),
            data: { locationId: location.id, status: createdReview.status, rating: createdReview.rating }
          });
          if (!createdReview.hasOwnerReply) await this.enqueueAutomaticDraft(createdReview.id);
          created += 1;
        }
      }
      pageToken = response.nextPageToken;
    } while (pageToken);

    return { reviewsSeen, created, updated };
  }

  private async enqueueAutomaticDraft(reviewId: string) {
    if (process.env.REVIEW_SYNC_AUTO_GENERATE_ENABLED === "false") {
      return;
    }

    const codex = await this.settings.getCodexSettings();
    const jobRun = await this.prisma.$transaction(async (tx) => {
      await tx.review.update({
        where: { id: reviewId, status: "new", hasOwnerReply: false },
        data: {
          status: "analysis_pending",
          actions: { create: { type: "semantic_generate_queued", metadata: { source: "google-review-sync" } } }
        }
      });
      return tx.jobRun.create({
        data: {
          reviewId,
          type: semanticJobNames.generateReply,
          status: "queued",
          provider: "codex-subscription",
          model: codex.model,
          promptVersion: "review-pilot-v1",
          outputSchemaVersion: "review-analysis-v1"
        }
      });
    });

    await this.semanticQueue.add(
      semanticJobNames.generateReply,
      { reviewId, jobRunId: jobRun.id },
      semanticJobOptions(jobRun.id)
    );
  }

  private async getAccessToken(googleAccountId: string): Promise<string> {
    const account = await this.prisma.googleAccount.findUnique({ where: { id: googleAccountId } });
    if (!account) {
      throw new Error("Google account not found");
    }

    if (account.accessTokenEncrypted && account.tokenExpiresAt && account.tokenExpiresAt.getTime() > Date.now() + 60_000) {
      return this.crypto.decryptSecret(account.accessTokenEncrypted);
    }

    const secret = await this.prisma.secretValue.findUnique({ where: { id: account.refreshTokenSecretId } });
    if (!secret) {
      throw new Error("Google refresh token is missing");
    }

    const oauth = await this.settings.getGoogleOAuthSettings();
    const refreshed = await postForm<GoogleTokenResponse>("https://oauth2.googleapis.com/token", {
      client_id: oauth.clientId,
      client_secret: oauth.clientSecret,
      refresh_token: this.crypto.decryptSecret(secret.ciphertext),
      grant_type: "refresh_token"
    });

    await this.prisma.googleAccount.update({
      where: { id: googleAccountId },
      data: {
        accessTokenEncrypted: this.crypto.encryptSecret(refreshed.access_token),
        tokenExpiresAt: new Date(Date.now() + refreshed.expires_in * 1000)
      }
    });

    return refreshed.access_token;
  }

  private async writeStatus(status: ReviewSyncStatus) {
    await this.prisma.appSetting.upsert({
      where: { key: reviewSyncStatusKey },
      create: { key: reviewSyncStatusKey, value: status as unknown as Prisma.InputJsonValue },
      update: { value: status as unknown as Prisma.InputJsonValue }
    });
  }

  private async readStatus(): Promise<ReviewSyncStatus | null> {
    const setting = await this.prisma.appSetting.findUnique({ where: { key: reviewSyncStatusKey } });
    if (!setting?.value || typeof setting.value !== "object" || Array.isArray(setting.value)) {
      return null;
    }
    return setting.value as unknown as ReviewSyncStatus;
  }
}

function emptyStatus(status: ReviewSyncStatus["status"]): ReviewSyncStatus {
  return {
    enabled: process.env.REVIEW_SYNC_SCHEDULER_ENABLED !== "false",
    enabledAt: null,
    intervalMinutes: 60,
    lastStartedAt: null,
    lastFinishedAt: null,
    nextRunAt: null,
    syncWindowStartAt: null,
    syncWindowEndAt: null,
    status,
    locationsScanned: 0,
    reviewsSeen: 0,
    created: 0,
    updated: 0,
    error: null
  };
}

function resolveEnabledAt(previousStatus: ReviewSyncStatus | null, fallback: Date): Date {
  if (previousStatus?.enabled !== false) {
    return parseDate(previousStatus?.enabledAt) ?? parseDate(previousStatus?.lastStartedAt) ?? fallback;
  }
  return fallback;
}

export function isReviewInSyncWindow(review: GoogleReview, syncWindow: { start: Date; end: Date }): boolean {
  const times = [parseDate(review.updateTime) ?? parseDate(review.createTime), parseDate(review.reviewReply?.updateTime)];
  return times.some((time) => time !== null && time >= syncWindow.start && time <= syncWindow.end);
}

function parseDate(value: string | null | undefined): Date | null {
  if (!value) {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function reviewUpdateData(review: GoogleReview) {
  return {
    authorName: review.reviewer?.displayName ?? null,
    rating: starRatingToNumber(review.starRating),
    reviewText: review.comment ?? null,
    reviewCreatedAt: review.createTime ? new Date(review.createTime) : null,
    ...googleOwnerReplyFields(review.reviewReply)
  };
}

function providerReviewId(review: GoogleReview) {
  return review.reviewId ?? review.name.split("/").pop() ?? review.name;
}

function ownerReplyChanged(existing: ReturnType<typeof reviewUpdateData>, incoming: ReturnType<typeof reviewUpdateData>) {
  return existing.hasOwnerReply !== incoming.hasOwnerReply ||
    (incoming.hasOwnerReply && (existing.publishedReply !== incoming.publishedReply ||
      dateValue(existing.replyPublishedAt) !== dateValue(incoming.replyPublishedAt)));
}

export function reviewProviderFieldsChanged(
  existing: ReturnType<typeof reviewUpdateData>,
  incoming: ReturnType<typeof reviewUpdateData>
) {
  return existing.authorName !== incoming.authorName
    || existing.rating !== incoming.rating
    || existing.reviewText !== incoming.reviewText
    || dateValue(existing.reviewCreatedAt) !== dateValue(incoming.reviewCreatedAt)
    || existing.hasOwnerReply !== incoming.hasOwnerReply
    || existing.publishedReply !== incoming.publishedReply
    || dateValue(existing.replyPublishedAt) !== dateValue(incoming.replyPublishedAt);
}

function dateValue(value: Date | null) {
  return value?.getTime() ?? null;
}

function reviewCreateData(businessLocationId: string, googleReviewId: string, review: GoogleReview) {
  const fields = reviewUpdateData(review);
  return {
    ...fields,
    businessLocationId,
    googleReviewId,
    status: fields.hasOwnerReply ? "published" as const : "new" as const
  };
}

function buildReviewCollectionName(location: { googleAccountName: string | null; googleLocationName: string }) {
  if (!location.googleAccountName) {
    throw new Error("Google account name is missing for this location. Discover locations again.");
  }
  return `${location.googleAccountName}/${location.googleLocationName}`;
}

function starRatingToNumber(rating: string | undefined): number {
  const map: Record<string, number> = {
    ONE: 1,
    TWO: 2,
    THREE: 3,
    FOUR: 4,
    FIVE: 5
  };
  return rating ? map[rating] ?? 0 : 0;
}

async function postForm<T>(url: string, body: Record<string, string>): Promise<T> {
  assertExternalActionsAllowed();
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body)
  });
  return parseExternalResponse<T>(response, "Google request failed");
}

async function googleFetch<T>(url: string, accessToken: string, init: RequestInit = {}): Promise<T> {
  return retryTransientGoogleRequest(async () => {
    assertExternalActionsAllowed();
    const response = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        ...(init.headers ?? {})
      }
    });
    return parseExternalResponse<T>(response, "Google request failed");
  });
}

async function parseExternalResponse<T>(response: Response, fallback: string): Promise<T> {
  const text = await response.text();
  const data = parseJsonObject(text);
  if (!response.ok) {
    throw new GoogleExternalError(data?.error_description ?? data?.error?.message ?? fallback, response.status);
  }
  return data as T;
}

function parseJsonObject(text: string): Record<string, any> {
  if (!text) {
    return {};
  }
  try {
    const data = JSON.parse(text);
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

async function retryTransientGoogleRequest<T>(request: () => Promise<T>): Promise<T> {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await request();
    } catch (error) {
      if (!(error instanceof GoogleExternalError) || !error.isTransient || attempt === maxAttempts) {
        throw error;
      }
      await sleep(500 * 2 ** (attempt - 1));
    }
  }
  throw new Error("Google request failed");
}

function semanticJobOptions(jobRunId: string) {
  return {
    jobId: jobRunId,
    attempts: 2,
    backoff: { type: "exponential" as const, delay: 30_000 },
    removeOnComplete: { age: 24 * 60 * 60, count: 500 },
    removeOnFail: { age: 7 * 24 * 60 * 60, count: 1000 }
  };
}

function redisConnection() {
  const url = new URL(process.env.REDIS_URL ?? "redis://localhost:6380");
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: url.username || undefined,
    password: url.password || undefined,
    db: Number(url.pathname.slice(1) || 0)
  };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class GoogleExternalError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }

  get isTransient() {
    return this.status === 429 || this.status >= 500;
  }
}

type LocationWithAccount = Prisma.BusinessLocationGetPayload<{ include: { googleAccount: true } }>;

type GoogleTokenResponse = {
  access_token: string;
  expires_in: number;
};

type GoogleReviewsResponse = {
  reviews?: GoogleReview[];
  nextPageToken?: string;
};

type GoogleReview = {
  name: string;
  reviewId?: string;
  reviewer?: { displayName?: string };
  starRating?: "ONE" | "TWO" | "THREE" | "FOUR" | "FIVE";
  comment?: string;
  createTime?: string;
  updateTime?: string;
  reviewReply?: {
    comment?: string;
    updateTime?: string;
  };
};
