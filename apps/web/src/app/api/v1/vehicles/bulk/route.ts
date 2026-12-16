import { prisma } from "@okauto/database";
import { bulkUpdateVehiclesSchema } from "@okauto/shared";
import { withAuth, jsonResponse, parseBody } from "@/lib/api";
import {
  lockVehicleRows,
  updateVehicleInTransaction,
  validateVehicleAssignee,
} from "@/lib/vehicle-mutations";

export const POST = withAuth(
  async (request, { auth }) => {
    const data = bulkUpdateVehiclesSchema.parse(
      await parseBody<unknown>(request),
    );
    const result = await prisma.$transaction(async (tx) => {
      await validateVehicleAssignee(auth.orgId, data.assignedToId, tx);
      await lockVehicleRows(tx, auth.orgId, data.vehicleIds);
      const vehicles = await tx.vehicle.findMany({
        where: { id: { in: data.vehicleIds }, organizationId: auth.orgId },
        select: { id: true },
        orderBy: { id: "asc" },
      });
      for (const vehicle of vehicles) {
        await updateVehicleInTransaction(tx, auth.orgId, vehicle.id, {
          status: data.status,
          assignedToId: data.assignedToId,
        });
      }
      return { updated: vehicles.length };
    });
    return jsonResponse(result);
  },
  { minRole: "MANAGER" },
);
