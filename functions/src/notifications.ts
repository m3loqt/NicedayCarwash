import * as admin from "firebase-admin";

// Writes one in-app notification for a customer. Every notification lands under
// Notifications/ByUser/{userId}/{id}, which is also what the sendPushOnNewNotification trigger
// listens to, so writing here is enough to get the push as well.
//
// The branch copy is skipped when the branch is unknown (payment records from before branchId was
// stored), instead of writing under a literal "null" branch.
export async function notifyUser(
  userId: string,
  branchId: string | null | undefined,
  payload: Record<string, unknown>
): Promise<void> {
  const db = admin.database();
  const writes: PromiseLike<unknown>[] = [db.ref(`Notifications/ByUser/${userId}`).push(payload)];
  if (branchId) {
    writes.push(db.ref(`Notifications/ByBranch/${branchId}/userNotifications/${userId}`).push(payload));
  }
  await Promise.all(writes);
}
