import * as admin from "firebase-admin";
import { logger } from "firebase-functions/v2";

// Deletes a customer's account for the in-app "Delete account" button (the deleteMyAccount callable).
//
// What goes: the sign-in account, the profile (users/{uid}, which holds the saved vehicles and the
// push token), the customer's own booking copies, and their notifications.
//
// What stays, without any link back to the person: the branch's copy of each booking, the calendar
// mirror of it, and the payment record. Revenue history, the owners' analytics and bookkeeping
// depend on them, so they are anonymized rather than deleted. The name is never stored on them; the
// fields that point at a person (user id, plate number, note) are cleared.
//
// Refused while money or a branch is still involved: a booking that is pending, accepted or ongoing,
// or a refund the customer is still owed. Deleting then would orphan the refund (the Refunds page and
// performRefund find the customer through the payment's userId) or leave a branch waiting on a car.
//
// Safe to run again after a failure: every step is a plain write or a delete, the account itself is
// removed last, and a half-deleted account (profile already gone) is still treated as a customer.

const ACTIVE_STATUSES = new Set(["pending", "accepted", "ongoing"]);
const OWED_PAYMENT_STATUSES = new Set(["manual_refund_required", "refund_failed"]);

export type DeleteAccountOutcome =
  | { deleted: true }
  | { deleted: false; reason: "not-a-customer" | "active-booking" | "refund-pending" };

interface UserBooking {
  dateKey: string;
  appointmentId: string;
  branchId: string | null;
  status: string;
  refundEligible: boolean;
  appointmentDate: string;
}

// Appointment dates are stored as MM-DD-YYYY, the calendar mirror is keyed YYYY-MM-DD.
function toCalendarDate(appointmentDate: string): string {
  const parts = appointmentDate.split("-");
  if (parts.length !== 3) return appointmentDate;
  return `${parts[2]}-${parts[0].padStart(2, "0")}-${parts[1].padStart(2, "0")}`;
}

export async function deleteCustomerAccount(uid: string): Promise<DeleteAccountOutcome> {
  const db = admin.database();

  const user = (await db.ref(`users/${uid}`).get()).val();
  // Customers register with role "default". Staff (admin, supervisor, superadmin) are never deleted
  // from here, and neither is anything with an unexpected role. A missing profile means an earlier
  // run already removed it and only the sign-in account is left.
  if (user && user.role !== "default") return { deleted: false, reason: "not-a-customer" };

  const reservations = (await db.ref(`Reservations/ReservationsByUser/${uid}`).get()).val() || {};
  const bookings: UserBooking[] = [];
  for (const [dateKey, byAppointment] of Object.entries<any>(reservations)) {
    for (const [appointmentId, booking] of Object.entries<any>(byAppointment || {})) {
      bookings.push({
        dateKey,
        appointmentId,
        branchId: typeof booking?.branchId === "string" && booking.branchId ? booking.branchId : null,
        status: booking?.status ?? "pending",
        refundEligible: booking?.refundEligible === true,
        appointmentDate: booking?.timeSlot?.appointmentDate || dateKey,
      });
    }
  }

  if (bookings.some((b) => ACTIVE_STATUSES.has(b.status))) {
    return { deleted: false, reason: "active-booking" };
  }

  // The customer's payments, found through their bookings. Payments/ByReference is only indexed on
  // appointmentId and the database rejects a query on any other field (a userId query failed in
  // production), so this goes booking by booking: the reverse index first, then the indexed
  // appointmentId query for records that predate it, the same fallback performRefund uses.
  const paymentKeys = new Set<string>();
  await Promise.all(
    bookings.map(async (b) => {
      const pointer = (await db.ref(`Payments/ByAppointment/${b.appointmentId}`).get()).val();
      if (typeof pointer === "string" && pointer) {
        paymentKeys.add(pointer);
        return;
      }
      const found = await db.ref("Payments/ByReference").orderByChild("appointmentId").equalTo(b.appointmentId).get();
      found.forEach((child) => {
        if (child.key) paymentKeys.add(child.key);
      });
    })
  );

  const payments: { key: string; value: any }[] = [];
  for (const key of paymentKeys) {
    const value = (await db.ref(`Payments/ByReference/${key}`).get()).val();
    // Only this customer's own records: never touch a payment that belongs to someone else.
    if (value && value.userId === uid) payments.push({ key, value });
  }

  const cancelledAndOwed = new Set(
    bookings.filter((b) => b.status === "cancelled" && b.refundEligible).map((b) => b.appointmentId)
  );
  const refundOwed = payments.some(
    ({ value }) =>
      OWED_PAYMENT_STATUSES.has(value.status) ||
      // Paid, cancelled for a reason that earns a refund, and the refund was never made.
      (value.status === "succeeded" && cancelledAndOwed.has(value.appointmentId))
  );
  if (refundOwed) return { deleted: false, reason: "refund-pending" };

  const updates: Record<string, unknown> = {};
  const now = admin.database.ServerValue.TIMESTAMP;
  const branchIds = new Set<string>();
  if (typeof user?.branchId === "string" && user.branchId) branchIds.add(user.branchId);

  // Older bookings were saved without a branchId. For those, look in every branch we know this
  // customer dealt with (their profile, their other bookings, their payments).
  const knownBranchIds = new Set<string>(branchIds);
  for (const b of bookings) if (b.branchId) knownBranchIds.add(b.branchId);
  for (const { value } of payments) if (typeof value.branchId === "string" && value.branchId) knownBranchIds.add(value.branchId);

  for (const b of bookings) {
    const candidates = b.branchId ? [b.branchId] : [...knownBranchIds];
    for (const branchId of candidates) {
      branchIds.add(branchId);

      // Only touch a copy that already exists. Writing a field under a missing node would create a stub.
      const branchCopy = `Reservations/ReservationsByBranch/${branchId}/${b.dateKey}/${b.appointmentId}`;
      if ((await db.ref(branchCopy).get()).val() != null) {
        updates[`${branchCopy}/userId`] = null;
        updates[`${branchCopy}/note`] = null;
        // An empty string, not a removed field: the admin Bookings search calls toLowerCase on it.
        updates[`${branchCopy}/vehicleDetails/plateNumber`] = "";
        updates[`${branchCopy}/anonymizedAt`] = now;
      }

      const calendarEntry = `Calendar/${branchId}/${toCalendarDate(b.appointmentDate)}/${b.appointmentId}`;
      if ((await db.ref(calendarEntry).get()).val() != null) {
        updates[`${calendarEntry}/userId`] = null;
        updates[`${calendarEntry}/plateNumber`] = "";
        updates[`${calendarEntry}/anonymizedAt`] = now;
      }
    }
  }

  for (const { key } of payments) {
    updates[`Payments/ByReference/${key}/userId`] = null;
    updates[`Payments/ByReference/${key}/anonymizedAt`] = now;
  }

  updates[`users/${uid}`] = null;
  updates[`Vehicle Information/${uid}`] = null;
  updates[`Reservations/ReservationsByUser/${uid}`] = null;
  updates[`Notifications/ByUser/${uid}`] = null;
  for (const branchId of branchIds) {
    updates[`Notifications/ByBranch/${branchId}/userNotifications/${uid}`] = null;
  }

  // One multi-path update, so the data is either all anonymized and removed or untouched.
  await db.ref().update(updates);

  // The sign-in account goes last: if anything above failed the customer can still sign in and retry.
  try {
    await admin.auth().deleteUser(uid);
  } catch (err: any) {
    if (err?.code !== "auth/user-not-found") throw err;
  }

  logger.info("Customer account deleted", { bookings: bookings.length, payments: payments.length });
  return { deleted: true };
}
