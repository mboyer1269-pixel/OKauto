import { Prisma, prisma } from "@okauto/database";
import { ApiErrorCode, apiErrorMessageFr, normalizeVin } from "@okauto/shared";
import { ListingGuardError } from "./listing-guards";

export async function validateVehicleAssignee(
  organizationId: string,
  userId: string | null | undefined,
  db: Prisma.TransactionClient = prisma,
) {
  if (userId == null) return;
  const member = await db.organizationMember.findFirst({
    where: { organizationId, userId, user: { isActive: true } },
    select: { id: true },
  });
  if (!member) {
    throw new ListingGuardError(
      400,
      apiErrorMessageFr(ApiErrorCode.MEMBER_NOT_FOUND),
      {},
      ApiErrorCode.MEMBER_NOT_FOUND,
    );
  }
}

// Use the same vehicle-first lock order as listing creation. Sorting also keeps
// overlapping bulk edits from deadlocking when callers submit different orders.
export async function lockVehicleRows(
  tx: Prisma.TransactionClient,
  organizationId: string,
  vehicleIds: string[],
) {
  if (vehicleIds.length === 0) return;
  await tx.$queryRaw`
    SELECT id FROM "vehicles"
    WHERE "organizationId" = ${organizationId} AND id IN (${Prisma.join(vehicleIds)})
    ORDER BY id FOR UPDATE
  `;
}

export async function updateVehicleInTransaction(
  tx: Prisma.TransactionClient,
  organizationId: string,
  vehicleId: string,
  data: Prisma.VehicleUncheckedUpdateInput,
) {
  await lockVehicleRows(tx, organizationId, [vehicleId]);
  const existing = await tx.vehicle.findFirst({
    where: { id: vehicleId, organizationId },
  });
  if (!existing) {
    throw new ListingGuardError(
      404,
      apiErrorMessageFr(ApiErrorCode.VEHICLE_NOT_FOUND),
      {},
      ApiErrorCode.VEHICLE_NOT_FOUND,
    );
  }

  const now = new Date();
  const wasSold = existing.status !== "SOLD" && data.status === "SOLD";
  const vinChanged =
    (typeof data.vin === "string" || data.vin === null) &&
    normalizeVin(data.vin ?? "") !== normalizeVin(existing.vin ?? "");
  const vehicle = await tx.vehicle.update({
    where: { id: vehicleId },
    data: {
      ...data,
      ...(vinChanged
        ? {
            vinDecodedAt: null,
            vinDecodedVin: null,
            vinDecodedFields: [],
            vinDecodeAttempts: 0,
            vinDecodeError: null,
            vinDecodeLastAttemptAt: null,
          }
        : {}),
      ...(data.status === "SOLD"
        ? { soldAt: wasSold ? now : (existing.soldAt ?? now) }
        : data.status === "AVAILABLE" || data.status === "PENDING"
          ? { soldAt: null }
          : {}),
    },
    include: { photos: true, assignedTo: { select: { id: true, name: true } } },
  });

  if (data.status === "SOLD") {
    const listings = await tx.listing.updateManyAndReturn({
      where: { vehicleId, organizationId, status: "ACTIVE" },
      data: { status: "STALE", staleSince: now, removalReminderSentAt: null },
      select: { userId: true },
    });
    const recipients = new Set(listings.map((listing) => listing.userId));
    if (wasSold && vehicle.assignedToId) recipients.add(vehicle.assignedToId);
    const title = [vehicle.year, vehicle.make, vehicle.model]
      .filter(Boolean)
      .join(" ");
    for (const userId of recipients) {
      await tx.notification.create({
        data: {
          userId,
          type: "SOLD_ALERT",
          title: "Véhicule vendu : retirez votre annonce",
          message: `Le ${title || "véhicule"} (stock ${vehicle.stockNumber ?? "s. o."}) n'est plus dans l'inventaire. Retirez l'annonce sur Facebook, puis confirmez le retrait dans Suivia.`,
          metadata: { vehicleId, stockNumber: vehicle.stockNumber },
        },
      });
    }
  }
  return vehicle;
}
