import { prisma, type Prisma } from "@okauto/database";
import type { SyncVehicle } from "@okauto/shared";
import {
  extractD2cDetailPhotos,
  mergeDealerFieldsOverVinDecode,
  parseSyncFeed,
} from "@okauto/shared";
import { fetchTextLimited } from "./fetch-limit.js";

export interface SyncResult {
  synced: number;
  errors: number;
  priceChanges: number;
  sold: number;
  queuedForReview: number;
}

export async function runSyncSource(syncSourceId: string): Promise<SyncResult> {
  const source = await prisma.syncSource.findUnique({
    where: { id: syncSourceId },
  });
  if (!source) throw new Error("Sync source not found");

  const startedAt = new Date();
  const syncRun = await prisma.syncRun.create({
    data: {
      organizationId: source.organizationId,
      syncSourceId: source.id,
      startedAt,
    },
  });

  try {
    const { body, contentType, expectedCount } = await fetchSyncInventory(
      source.url,
      source.adapter,
    );
    const vehicles = parseSyncFeed(source.adapter, body, contentType);
    if (vehicles.length === 0) {
      throw new Error("Inventory feed returned no valid vehicles");
    }
    if (expectedCount != null && vehicles.length !== expectedCount) {
      throw new Error(
        `Inventory feed announced ${expectedCount} vehicles but ${vehicles.length} were parsed`,
      );
    }

    const galleries = source.adapter === "d2c"
      ? await loadD2cGalleries(vehicles, source.url)
      : new Map<SyncVehicle, string[]>();

    let successCount = 0;
    let errorCount = 0;
    let priceChanges = 0;
    let reportedSold = 0;

    for (const v of vehicles) {
      if (!v.vin) {
        errorCount++;
        continue;
      }

      try {
        const existing = await prisma.vehicle.findUnique({
          where: {
            organizationId_vin: {
              organizationId: source.organizationId,
              vin: v.vin,
            },
          },
          select: {
            id: true,
            price: true,
            vinDecodedAt: true,
            vinDecodedFields: true,
            year: true,
            make: true,
            model: true,
            trim: true,
            bodyStyle: true,
            engine: true,
            fuelType: true,
            transmission: true,
            drivetrain: true,
            doors: true,
            cylinders: true,
          },
        });

        const newPrice = v.price != null ? v.price : undefined;
        const oldPrice = existing?.price ? Number(existing.price) : null;
        const status = mapStatus(v.status);
        const vinMerge = existing
          ? mergeDealerFieldsOverVinDecode(existing, {
              year: v.year,
              make: v.make,
              model: v.model,
              trim: v.trim,
              bodyStyle: v.bodyStyle,
              engine: v.engine,
              fuelType: v.fuelType,
              transmission: v.transmission,
              drivetrain: v.drivetrain,
              doors: v.doors,
              cylinders: v.cylinders,
            })
          : null;

        const upsert = {
          where: {
            organizationId_vin: {
              organizationId: source.organizationId,
              vin: v.vin,
            },
          },
          create: {
            organizationId: source.organizationId,
            syncSourceId: source.id,
            sourceUrl: v.sourceUrl,
            vin: v.vin,
            stockNumber: v.stockNumber,
            year: v.year,
            make: v.make,
            model: v.model,
            trim: v.trim,
            mileage: v.mileage,
            price: newPrice,
            exteriorColor: v.exteriorColor,
            interiorColor: v.interiorColor,
            description: v.description,
            transmission: v.transmission,
            fuelType: v.fuelType,
            drivetrain: v.drivetrain,
            engine: v.engine,
            bodyStyle: v.bodyStyle,
            doors: v.doors,
            cylinders: v.cylinders,
            condition: v.condition,
            status,
            lastSeenAt: startedAt,
            missingSyncCount: 0,
            feedAbsenceStatus: "IN_FEED",
            feedAbsenceNotedAt: null,
          },
          update: {
            syncSourceId: source.id,
            sourceUrl: v.sourceUrl,
            stockNumber: v.stockNumber,
            mileage: v.mileage,
            price: newPrice,
            exteriorColor: v.exteriorColor,
            interiorColor: v.interiorColor,
            description: v.description,
            ...(vinMerge
              ? {
                  ...vinMerge.patch,
                  vinDecodedFields: vinMerge.vinDecodedFields,
                }
              : {
                  year: v.year,
                  make: v.make,
                  model: v.model,
                  trim: v.trim,
                  transmission: v.transmission,
                  fuelType: v.fuelType,
                  drivetrain: v.drivetrain,
                  engine: v.engine,
                  bodyStyle: v.bodyStyle,
                  doors: v.doors,
                  cylinders: v.cylinders,
                }),
            condition: v.condition,
            status,
            soldAt: status === "SOLD" ? undefined : null,
            lastSeenAt: startedAt,
            missingSyncCount: 0,
            feedAbsenceStatus: "IN_FEED",
            feedAbsenceNotedAt: null,
            priceDroppedAt:
              existing &&
              oldPrice != null &&
              newPrice != null &&
              newPrice < oldPrice
                ? startedAt
                : undefined,
          },
        } satisfies Prisma.VehicleUpsertArgs;
        let newSales = 0;
        const vehicle =
          status === "SOLD"
            ? await prisma.$transaction(async (tx) => {
                const sold = await tx.vehicle.upsert(upsert);
                // The upsert holds the vehicle row lock until this transaction commits.
                if (sold.soldAt === null) {
                  await tx.vehicle.update({
                    where: { id: sold.id },
                    data: { soldAt: startedAt },
                  });
                  newSales = 1;
                }
                const listings = await tx.listing.updateManyAndReturn({
                  where: {
                    vehicleId: sold.id,
                    organizationId: source.organizationId,
                    status: "ACTIVE",
                  },
                  data: {
                    status: "STALE",
                    staleSince: startedAt,
                    lastCheckedAt: startedAt,
                    removalReminderSentAt: null,
                  },
                  select: { userId: true, vehicleId: true },
                });
                if (listings.length) {
                  await notifySoldVehicles(
                    source.organizationId,
                    [sold],
                    listings,
                    tx,
                  );
                }
                return sold;
              })
            : await prisma.vehicle.upsert(upsert);
        reportedSold += newSales;

        if (
          existing &&
          oldPrice != null &&
          newPrice != null &&
          oldPrice !== newPrice
        ) {
          priceChanges++;
          await notifyPriceChange(
            source.organizationId,
            vehicle.id,
            oldPrice,
            newPrice,
            v,
          );
        }

        const gallery = galleries.get(v);
        const images = gallery ?? v.photos;
        if (images?.length) {
          await syncVehiclePhotos(vehicle.id, images, Boolean(gallery));
        }

        successCount++;
      } catch (err) {
        console.warn("Sync vehicle error:", err);
        errorCount++;
      }
    }

    const activeVins = vehicles
      .map((vehicle) => vehicle.vin)
      .filter(
        (vin): vin is string => typeof vin === "string" && vin.length > 0,
      );
    // Absence is actionable only after all observed vehicles were processed.
    const missingVehicles =
      errorCount === 0
        ? await prisma.vehicle.findMany({
            where: {
              syncSourceId: source.id,
              status: { in: ["AVAILABLE", "PENDING"] },
              vin: { notIn: activeVins },
            },
            select: {
              id: true,
              vin: true,
              year: true,
              make: true,
              model: true,
              assignedToId: true,
              missingSyncCount: true,
              feedAbsenceStatus: true,
            },
          })
        : [];

    const trackedActiveCount = await prisma.vehicle.count({
      where: {
        syncSourceId: source.id,
        status: { in: ["AVAILABLE", "PENDING"] },
        feedAbsenceStatus: "IN_FEED",
      },
    });
    const missingSafetyLimit = Math.max(
      10,
      Math.ceil(trackedActiveCount * 0.25),
    );
    const freshMissingVehicles = missingVehicles.filter(
      (vehicle) => vehicle.feedAbsenceStatus === "IN_FEED",
    );
    const anomalousDrop = freshMissingVehicles.length > missingSafetyLimit;
    const confirmedMissingVehicles = anomalousDrop
      ? []
      : freshMissingVehicles.filter((vehicle) => vehicle.missingSyncCount >= 1);
    let queuedForReview = 0;

    if (anomalousDrop && freshMissingVehicles.length > 0) {
      queuedForReview = freshMissingVehicles.length;
      await prisma.vehicle.updateMany({
        where: {
          id: { in: freshMissingVehicles.map((vehicle) => vehicle.id) },
        },
        data: {
          feedAbsenceStatus: "PENDING_REVIEW",
          feedAbsenceNotedAt: startedAt,
        },
      });
      await notifyFeedAbsenceReview(
        source.organizationId,
        source.name,
        freshMissingVehicles.length,
        trackedActiveCount,
      );
    } else if (freshMissingVehicles.length > 0) {
      await prisma.vehicle.updateMany({
        where: {
          id: { in: freshMissingVehicles.map((vehicle) => vehicle.id) },
        },
        data: { missingSyncCount: { increment: 1 } },
      });
    }

    if (confirmedMissingVehicles.length > 0) {
      const soldAt = new Date();
      const missingVehicleIds = confirmedMissingVehicles.map(
        (vehicle) => vehicle.id,
      );
      const activeListings = await prisma.listing.findMany({
        where: {
          organizationId: source.organizationId,
          vehicleId: { in: missingVehicleIds },
          status: "ACTIVE",
        },
        select: { id: true, userId: true, vehicleId: true },
      });
      await prisma.vehicle.updateMany({
        where: { id: { in: missingVehicleIds } },
        data: { status: "SOLD", soldAt },
      });
      await prisma.listing.updateMany({
        where: {
          organizationId: source.organizationId,
          vehicleId: { in: missingVehicleIds },
          status: "ACTIVE",
        },
        data: { status: "STALE", lastCheckedAt: soldAt, staleSince: soldAt },
      });
      await notifySoldVehicles(
        source.organizationId,
        confirmedMissingVehicles,
        activeListings,
      );
    }

    const runStatus = anomalousDrop
      ? "NEEDS_REVIEW"
      : errorCount > 0
        ? successCount === 0
          ? "FAILED"
          : "PARTIAL"
        : "SUCCESS";
    const runError = anomalousDrop
      ? `${freshMissingVehicles.length} véhicules actifs sont absents du flux (sur ${trackedActiveCount} encore suivis). Le garde-fou n’a marqué aucun vendu. Confirmez-les dans Synchronisation.`
      : errorCount > 0
        ? `${errorCount} véhicule(s) n’ont pas pu être synchronisés`
        : null;
    const completedAt = new Date();

    await prisma.$transaction([
      prisma.syncSource.update({
        where: { id: syncSourceId },
        data: {
          lastSyncAt: completedAt,
          lastSyncStatus: runStatus.toLowerCase(),
          lastSyncError: runError,
        },
      }),
      prisma.syncRun.update({
        where: { id: syncRun.id },
        data: {
          status: runStatus,
          expectedCount,
          receivedCount: vehicles.length,
          successCount,
          errorCount,
          priceChanges,
          soldCount: reportedSold + confirmedMissingVehicles.length,
          durationMs: completedAt.getTime() - startedAt.getTime(),
          error: runError,
          completedAt,
        },
      }),
    ]);

    return {
      synced: successCount,
      errors: errorCount,
      priceChanges,
      sold: reportedSold + confirmedMissingVehicles.length,
      queuedForReview,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    const completedAt = new Date();
    await prisma.$transaction([
      prisma.syncSource.update({
        where: { id: syncSourceId },
        data: {
          lastSyncAt: completedAt,
          lastSyncStatus: "error",
          lastSyncError: message,
        },
      }),
      prisma.syncRun.update({
        where: { id: syncRun.id },
        data: {
          status: "FAILED",
          error: message,
          durationMs: completedAt.getTime() - startedAt.getTime(),
          completedAt,
        },
      }),
    ]);
    throw err;
  }
}

interface InventoryResponse {
  body: string;
  contentType: string | null;
  expectedCount?: number;
}

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/127.0 Safari/537.36 Suivia-Sync/1.0",
  Accept: "application/json, text/html,application/xhtml+xml",
};

async function fetchSyncInventory(
  url: string,
  adapter: string,
): Promise<InventoryResponse> {
  const response = await fetchTextLimited(url, {
    headers: BROWSER_HEADERS,
    redirect: "follow",
  });
  const body = response.body;
  if (adapter !== "d2c") {
    return { body, contentType: response.contentType };
  }

  const filterTag = body.match(
    /<input\b[^>]*\bid=["']filterid["'][^>]*>/i,
  )?.[0];
  const encodedFilter = filterTag?.match(/\bvalue=["']([^"']+)["']/i)?.[1];
  if (!encodedFilter) {
    throw new Error("D2C inventory filter was not found on the source page");
  }

  let filter: Record<string, unknown>;
  try {
    filter = JSON.parse(
      Buffer.from(encodedFilter, "base64").toString("utf8"),
    ) as Record<string, unknown>;
  } catch {
    throw new Error("D2C inventory filter could not be decoded");
  }

  const basic =
    typeof filter.basic === "object" && filter.basic !== null
      ? (filter.basic as Record<string, unknown>)
      : {};
  const pageSizeValue = Array.isArray(basic.fltPageId)
    ? basic.fltPageId[1]
    : undefined;
  const pageSize = Number(pageSizeValue) || 36;
  const compactUrl = typeof filter.url === "string" ? filter.url : "";
  const compactFilter = compactUrl.match(/\/([^/]+)\.html(?:[?#]|$)/)?.[1];
  if (!compactFilter || !/q\d+/.test(compactFilter)) {
    throw new Error("D2C inventory pagination token was not found");
  }

  const pages = [body];
  const seenVins = extractD2cVins(body);
  const maxPages = 50;

  for (let page = 1; page < maxPages; page++) {
    const pageUrl = new URL(response.url);
    pageUrl.searchParams.set(
      "filterid",
      compactFilter.replace(/q\d+/, `q${page}`),
    );

    let pageResponse: Awaited<ReturnType<typeof fetchTextLimited>>;
    try {
      pageResponse = await fetchTextLimited(pageUrl.toString(), {
        headers: BROWSER_HEADERS,
        redirect: "follow",
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith("HTTP ")) {
        throw new Error(
          `D2C inventory page ${page + 1} failed with ${message}`,
        );
      }
      throw err;
    }

    const pageBody = pageResponse.body;
    const pageVins = extractD2cVins(pageBody);
    const newVins = [...pageVins].filter((vin) => !seenVins.has(vin));
    if (newVins.length === 0) {
      if (pageVins.size >= pageSize) {
        throw new Error(`D2C inventory pagination repeated page ${page + 1}`);
      }
      break;
    }

    pages.push(pageBody);
    for (const vin of newVins) seenVins.add(vin);
    if (pageVins.size < pageSize) break;

    if (page === maxPages - 1) {
      throw new Error(
        `D2C inventory exceeded the ${maxPages}-page safety limit`,
      );
    }
  }

  return {
    body: pages.join("\n"),
    contentType: "text/html",
    expectedCount: seenVins.size,
  };
}

// A truck can arrive with six pictures and get its full gallery days later.
// Recheck on each scheduled sync, even when the cover image hasn't changed.
export async function loadD2cGalleries(vehicles: SyncVehicle[], inventoryUrl: string) {
  const source = new URL(inventoryUrl);
  const galleries = new Map<SyncVehicle, string[]>();
  const candidates = vehicles.filter(v => v.vin && v.sourceUrl);
  let nextIndex = 0;

  await Promise.all(
    Array.from({ length: Math.min(3, candidates.length) }, async () => {
      while (nextIndex < candidates.length) {
        const candidate = candidates[nextIndex++];
        try {
          const detail = new URL(candidate.sourceUrl!);
          if (detail.origin !== source.origin || detail.protocol !== "https:" ||
              detail.username || detail.password || !/-id\d+\.html$/i.test(detail.pathname)) continue;
          const response = await fetchTextLimited(detail.href, {
            headers: BROWSER_HEADERS,
            redirect: "error",
          });

          const gallery = extractD2cDetailPhotos(
            response.body,
            detail.href,
            candidate.vin!,
          );
          if (gallery.length) galleries.set(candidate, gallery);
        } catch (error) {
          console.warn(
            "D2C gallery unavailable, preserving existing photos:",
            error,
          );
        }
      }
    }),
  );
  return galleries;
}

function extractD2cVins(html: string): Set<string> {
  return new Set(
    [...html.matchAll(/\bdata-vin=["']([A-HJ-NPR-Z0-9]{11,17})["']/gi)].map(
      (match) => match[1].toUpperCase(),
    ),
  );
}

function mapStatus(
  status?: string,
): "AVAILABLE" | "PENDING" | "SOLD" | "ARCHIVED" {
  const s = String(status ?? "available").toLowerCase();
  if (s.includes("sold")) return "SOLD";
  if (s.includes("pending")) return "PENDING";
  if (s.includes("archived")) return "ARCHIVED";
  return "AVAILABLE";
}

interface MissingVehicle {
  id: string;
  vin: string | null;
  year: number | null;
  make: string | null;
  model: string | null;
  assignedToId: string | null;
  missingSyncCount: number;
  feedAbsenceStatus?: string;
}

async function notifyFeedAbsenceReview(
  organizationId: string,
  sourceName: string,
  missingCount: number,
  trackedActiveCount: number,
) {
  const managers = await prisma.organizationMember.findMany({
    where: { organizationId, role: { in: ["OWNER", "ADMIN", "MANAGER"] } },
    select: { userId: true },
  });
  for (const manager of managers) {
    await prisma.notification.create({
      data: {
        userId: manager.userId,
        type: "SYNC_ERROR",
        title: "Véhicules absents du flux à confirmer",
        message: `La synchro « ${sourceName} » a trouvé ${missingCount} véhicules absents du site (lot suivi : ${trackedActiveCount}). Aucun n’a été marqué vendu. Ouvrez Synchronisation pour confirmer vendu ou garder.`,
        metadata: { missingCount, trackedActiveCount, sourceName },
      },
    });
  }
}

async function notifySoldVehicles(
  organizationId: string,
  vehicles: MissingVehicle[],
  activeListings: Array<{ userId: string; vehicleId: string }>,
  db: Prisma.TransactionClient = prisma,
) {
  const organization = await db.organization.findUnique({
    where: { id: organizationId },
    select: { name: true },
  });
  const managers = await db.organizationMember.findMany({
    where: { organizationId, role: { in: ["OWNER", "ADMIN", "MANAGER"] } },
    select: { userId: true },
  });
  const managerIds = managers.map((manager) => manager.userId);

  for (const vehicle of vehicles) {
    const publisherIds = activeListings
      .filter((listing) => listing.vehicleId === vehicle.id)
      .map((listing) => listing.userId);
    const recipients = new Set<string>([
      ...publisherIds,
      ...(vehicle.assignedToId ? [vehicle.assignedToId] : []),
    ]);
    if (recipients.size === 0) {
      for (const userId of managerIds) recipients.add(userId);
    }
    const title = [vehicle.year, vehicle.make, vehicle.model]
      .filter(Boolean)
      .join(" ");
    for (const userId of recipients) {
      await db.notification.create({
        data: {
          userId,
          type: "SOLD_ALERT",
          title: "Véhicule vendu : retirez votre annonce",
          message: `${title || "Véhicule"} (NIV ${vehicle.vin ?? "s. o."}) est marqué vendu chez ${organization?.name ?? "la concession"}. Retirez l’annonce sur Facebook, puis confirmez le retrait dans Suivia.`,
          metadata: { vehicleId: vehicle.id, vin: vehicle.vin },
        },
      });
    }
  }
}

async function syncVehiclePhotos(vehicleId: string, photoUrls: string[], fullGallery: boolean) {
  const incoming = [
    ...new Set(photoUrls.filter((url) => url.startsWith("https://"))),
  ].slice(0, fullGallery ? undefined : 20);
  if (incoming.length === 0) return;

  const existing = await prisma.vehiclePhoto.findMany({
    where: { vehicleId },
    orderBy: { sortOrder: "asc" },
    select: { url: true, storageKey: true },
  });
  // Don't discard manually uploaded files or shrink a gallery on a partial feed.
  if (existing.some(photo => photo.storageKey)) return;
  if (existing.length > incoming.length) return;
  if (
    existing.length === incoming.length &&
    existing.every((photo, index) => photo.url === incoming[index])
  ) {
    return;
  }

  await prisma.$transaction([
    prisma.vehiclePhoto.deleteMany({ where: { vehicleId } }),
    prisma.vehiclePhoto.createMany({
      data: incoming.map((url, index) => ({
        vehicleId,
        url,
        sortOrder: index,
        isPrimary: index === 0,
      })),
    }),
  ]);
}

async function notifyPriceChange(
  organizationId: string,
  vehicleId: string,
  oldPrice: number,
  newPrice: number,
  vehicle: SyncVehicle,
) {
  const members = await prisma.organizationMember.findMany({
    where: { organizationId, role: { in: ["OWNER", "ADMIN", "MANAGER"] } },
    select: { userId: true },
  });
  const publishers = await prisma.listing.findMany({
    where: { organizationId, vehicleId, status: "ACTIVE" },
    select: { id: true, userId: true },
  });
  const recipients = new Set<string>([
    ...members.map((member) => member.userId),
    ...publishers.map((listing) => listing.userId),
  ]);

  const title =
    `${vehicle.year ?? ""} ${vehicle.make ?? ""} ${vehicle.model ?? ""}`.trim();
  const direction = newPrice > oldPrice ? "up" : "down";
  const stock = vehicle.stockNumber ?? vehicle.vin ?? "s. o.";
  for (const userId of recipients) {
    const listing = publishers.find((item) => item.userId === userId);
    await prisma.notification.create({
      data: {
        userId,
        type: "PRICE_CHANGE",
        title:
          direction === "up"
            ? "Prix augmenté : annonce à corriger immédiatement"
            : "Prix modifié : mettez votre annonce à jour",
        message:
          direction === "up"
            ? `${title} (stock ${stock}) : ${oldPrice.toLocaleString("fr-CA")} $ → ${newPrice.toLocaleString("fr-CA")} $. Le client peut exiger le prix affiché sur Marketplace.`
            : `${title} (stock ${stock}) : ${oldPrice.toLocaleString("fr-CA")} $ → ${newPrice.toLocaleString("fr-CA")} $. Votre annonce Marketplace affiche encore l’ancien prix.`,
        metadata: {
          listingId: listing?.id,
          vehicleId,
          oldPrice,
          newPrice,
          direction,
          vin: vehicle.vin,
        },
      },
    });
  }
}
