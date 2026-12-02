import * as admin from "firebase-admin";
import { logger } from "firebase-functions/v2";
import { HttpsError, onCall, onRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import {
  activePublicKey,
  activeSecretKey,
  createMayaCheckout,
  fetchCheckoutPaymentRecords,
  fetchPaymentsByReferenceNumber,
  MayaBuyer,
  MAYA_SUCCESS_STATUS,
  MAYA_TERMINAL_FAILURE_STATUSES,
  MayaPaymentRecord,
  mayaEnvironment,
  mayaLivePublicKey,
  mayaLiveSecretKey,
  mayaSandboxPublicKey,
  mayaSandboxSecretKey,
} from "./maya";
import { listOwedRefunds as loadOwedRefunds, performRefund } from "./refunds";
import { deleteCustomerAccount } from "./accountDeletion";
import { notifyUser } from "./notifications";
import { checkBranchCapacity, parseDateTime, parseStoredTimestamp } from "./capacity";
import { sendPushOnNewNotification, notifyBranchStaffOfNewBooking } from "./pushNotifications";
import { getSwitchableBranches, moveBookingToBranch } from "./branchSwitch";

export { sendPushOnNewNotification, getSwitchableBranches, moveBookingToBranch };

// Both key pairs must be declared here even though only one is read at runtime (per MAYA_ENVIRONMENT) -
// Cloud Functions v2 needs every secret a function might touch listed at deploy time.
const ALL_MAYA_SECRETS = [mayaLivePublicKey, mayaLiveSecretKey, mayaSandboxPublicKey, mayaSandboxSecretKey, mayaEnvironment];

admin.initializeApp();

// Flat online deposit charged through PaymentPage - matches the client's hardcoded bookingFee,
// NOT booking.amountDue (that also includes services/add-ons settled in person after service).
const BOOKING_FEE = 25.0;
// Maya rejects custom-scheme redirectUrl values ("must be a valid url") - confirmed against the
// sandbox API directly - so Checkout is given this HTTPS bridge instead. It does NOT attempt to
// bounce back into the app via a custom scheme deep link: on Android the same incoming link can
// reach both the client-side listener and Expo Router's own linking handler in parallel, and
// Router "winning" that race repeatedly clobbered the real post-payment navigation. The client
// (lib/mayaPayment.ts) just waits for the user to close this browser tab manually instead, then
// checks payment status - isPaid is only ever trusted from the webhook-verified DB state anyway.
const FUNCTIONS_BASE_URL = "https://us-central1-ndcw-12f99.cloudfunctions.net";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

interface ReservationRecord {
  status?: string;
  isPaid?: boolean;
  branchId?: string;
}

async function findReservation(
  uid: string,
  appointmentId: string
): Promise<{ dateKey: string; data: ReservationRecord } | null> {
  const snapshot = await admin.database().ref(`Reservations/ReservationsByUser/${uid}`).get();
  if (!snapshot.exists()) return null;

  let found: { dateKey: string; data: ReservationRecord } | null = null;
  snapshot.forEach((dateSnap) => {
    const bookingSnap = dateSnap.child(appointmentId);
    if (bookingSnap.exists()) {
      found = { dateKey: dateSnap.key as string, data: bookingSnap.val() };
      return true;
    }
    return false;
  });
  return found;
}

// Stored locally as 9171234567 / 09171234567 / 639171234567; Maya wants +639171234567. Anything that
// doesn't normalise cleanly is dropped rather than risk a 400 over an optional field.
function normalizePhPhone(phone: unknown): string | undefined {
  if (typeof phone !== "string") return undefined;
  const national = phone.replace(/\D/g, "").replace(/^(63|0)/, "");
  return /^9\d{9}$/.test(national) ? `+63${national}` : undefined;
}

// Maya requires firstName + lastName + an email for Kount-enabled merchants (see MayaBuyer). Older or
// Google-created accounts may lack a stored last name, so fall back to the auth profile and finally a
// placeholder instead of blocking the customer's payment over it; a missing email is the one hard stop.
async function buildMayaBuyer(uid: string, authEmail?: string): Promise<MayaBuyer> {
  const snap = await admin.database().ref(`users/${uid}`).get();
  const user = snap.val() ?? {};
  const email = (typeof user.email === "string" && user.email) || authEmail;
  if (!email) {
    throw new HttpsError("failed-precondition", "Your profile needs an email address before you can pay.");
  }
  const clean = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  return {
    firstName: clean(user.firstName) || "Customer",
    lastName: clean(user.lastName) || "Customer",
    email,
    phone: normalizePhPhone(user.phone),
  };
}

export const createCheckout = onCall({ secrets: ALL_MAYA_SECRETS }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) {
    throw new HttpsError("unauthenticated", "Sign in required.");
  }

  const appointmentId = request.data?.appointmentId;
  if (typeof appointmentId !== "string" || !appointmentId) {
    throw new HttpsError("invalid-argument", "appointmentId is required.");
  }

  const reservation = await findReservation(uid, appointmentId);
  if (!reservation) {
    throw new HttpsError("not-found", "Booking not found.");
  }
  const { dateKey, data: booking } = reservation;
  // Read from the reservation record itself rather than requiring every client call site to pass
  // it - older reservations created before branchId was stored on the record just won't have it,
  // which only means a refund can't also update ReservationsByBranch (see performRefund).
  const branchId = booking.branchId;

  if (booking.isPaid) {
    throw new HttpsError("failed-precondition", "This booking has already been paid.");
  }
  if (booking.status !== "pending" && booking.status !== "accepted") {
    throw new HttpsError("failed-precondition", "This booking is not eligible for payment at this stage.");
  }

  const requestReferenceNumber = `${appointmentId}-${Date.now()}`;
  const db = admin.database();
  const buyer = await buildMayaBuyer(uid, request.auth?.token?.email);

  let checkout;
  try {
    checkout = await createMayaCheckout(activePublicKey(), {
      requestReferenceNumber,
      amount: BOOKING_FEE,
      description: `Booking fee - ${appointmentId}`,
      buyer,
      redirectUrl: {
        success: `${FUNCTIONS_BASE_URL}/paymentReturn?ref=${encodeURIComponent(requestReferenceNumber)}&result=success`,
        failure: `${FUNCTIONS_BASE_URL}/paymentReturn?ref=${encodeURIComponent(requestReferenceNumber)}&result=failure`,
        cancel: `${FUNCTIONS_BASE_URL}/paymentReturn?ref=${encodeURIComponent(requestReferenceNumber)}&result=cancel`,
      },
    });
  } catch (err) {
    logger.error("createMayaCheckout failed", err);
    throw new HttpsError("internal", "Could not start payment. Please try again.");
  }

  await db.ref(`Payments/ByReference/${requestReferenceNumber}`).set({
    provider: "maya",
    userId: uid,
    dateKey,
    appointmentId,
    branchId: branchId ?? null,
    amount: BOOKING_FEE,
    currency: "PHP",
    checkoutId: checkout.checkoutId,
    status: "pending",
    createdAt: admin.database.ServerValue.TIMESTAMP,
    updatedAt: admin.database.ServerValue.TIMESTAMP,
  });
  // Reverse index so a refund lookup by appointmentId doesn't need to scan all payment records.
  await db.ref(`Payments/ByAppointment/${appointmentId}`).set(requestReferenceNumber);

  return { redirectUrl: checkout.redirectUrl, requestReferenceNumber };
});

// Admin-triggered refund for a cancelled, refund-eligible booking. Re-checks eligibility itself
// (performRefund never trusts the caller) - this is just an auth/role gate plus a thin wrapper.
export const refundBookingFee = onCall({ secrets: ALL_MAYA_SECRETS }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) {
    throw new HttpsError("unauthenticated", "Sign in required.");
  }

  const roleSnap = await admin.database().ref(`users/${uid}/role`).get();
  const role = roleSnap.val();
  if (role !== "admin" && role !== "supervisor" && role !== "superadmin") {
    throw new HttpsError("permission-denied", "Admin role required.");
  }

  const appointmentId = request.data?.appointmentId;
  if (typeof appointmentId !== "string" || !appointmentId) {
    throw new HttpsError("invalid-argument", "appointmentId is required.");
  }

  const result = await performRefund(appointmentId);
  if (!result.refunded) {
    throw new HttpsError("failed-precondition", result.reason ?? "Refund could not be completed.");
  }
  return result;
});

// The refunds the customer is still waiting on, for the superadmin web app's Refunds page. Only
// superadmins (the owners, who have Maya Business Manager access) may read it: supervisors can
// cancel a booking but cannot send money back, so the list is not theirs.
async function requireSuperadmin(uid: string | undefined): Promise<void> {
  if (!uid) {
    throw new HttpsError("unauthenticated", "Sign in required.");
  }
  const role = (await admin.database().ref(`users/${uid}/role`).get()).val();
  if (role !== "superadmin") {
    throw new HttpsError("permission-denied", "Superadmin role required.");
  }
}

export const listOwedRefunds = onCall(async (request) => {
  await requireSuperadmin(request.auth?.uid);
  return { items: await loadOwedRefunds() };
});

// "Check refund" on the Refunds page. Runs performRefund again, which tries Maya once more and, if
// the owners already refunded the payment in Business Manager, finds it REFUNDED and clears the
// row. Unlike refundBookingFee it answers with the outcome instead of throwing, so the page can
// say what happened.
export const checkOwedRefund = onCall({ secrets: ALL_MAYA_SECRETS }, async (request) => {
  await requireSuperadmin(request.auth?.uid);
  const appointmentId = request.data?.appointmentId;
  if (typeof appointmentId !== "string" || !appointmentId) {
    throw new HttpsError("invalid-argument", "appointmentId is required.");
  }
  return await performRefund(appointmentId);
});

// Permanently deletes the signed-in customer's own account (see accountDeletion.ts for what goes and
// what is kept anonymously). The caller can only ever delete themselves: the uid comes from the
// verified token, never from the request. A recent sign-in is required, which the app satisfies by
// re-entering the password right before the call, so a stolen unlocked phone or an old session
// cannot delete the account on its own.
const DELETE_ACCOUNT_MAX_AUTH_AGE_SECONDS = 5 * 60;

export const deleteMyAccount = onCall(async (request) => {
  const uid = request.auth?.uid;
  if (!uid) {
    throw new HttpsError("unauthenticated", "Sign in required.");
  }

  const authTime = request.auth?.token?.auth_time;
  if (typeof authTime !== "number" || Date.now() / 1000 - authTime > DELETE_ACCOUNT_MAX_AUTH_AGE_SECONDS) {
    throw new HttpsError("failed-precondition", "recent-login-required");
  }

  const outcome = await deleteCustomerAccount(uid);
  if (!outcome.deleted) {
    if (outcome.reason === "not-a-customer") {
      throw new HttpsError("permission-denied", "not-a-customer");
    }
    throw new HttpsError("failed-precondition", outcome.reason);
  }
  return { deleted: true };
});

// Customer-facing pre-payment capacity check. Runs server-side because
// Reservations/ReservationsByBranch is admin/supervisor-only under the RTDB rules - a customer's
// client SDK call would get permission-denied reading it directly.
export const checkCapacity = onCall(async (request) => {
  const uid = request.auth?.uid;
  if (!uid) {
    throw new HttpsError("unauthenticated", "Sign in required.");
  }

  const { branchId, datePath, time, estimatedMinutes } = request.data ?? {};
  if (typeof branchId !== "string" || !branchId) {
    throw new HttpsError("invalid-argument", "branchId is required.");
  }
  if (typeof datePath !== "string" || !datePath) {
    throw new HttpsError("invalid-argument", "datePath is required.");
  }
  if (typeof time !== "string" || !time) {
    throw new HttpsError("invalid-argument", "time is required.");
  }
  if (typeof estimatedMinutes !== "number" || estimatedMinutes < 0) {
    throw new HttpsError("invalid-argument", "estimatedMinutes must be a non-negative number.");
  }

  return checkBranchCapacity(branchId, datePath, time, estimatedMinutes);
});

// HTTPS landing page Maya redirects to after checkout. Deliberately does NOT attempt to deep-link
// back into the app - see the FUNCTIONS_BASE_URL comment above for why. Just tells the user to
// close the tab; the app is already polling for the webhook-confirmed result independently.
export const paymentReturn = onRequest((req, res) => {
  const result = typeof req.query.result === "string" ? req.query.result : "unknown";
  const messages: Record<string, string> = {
    success: "Payment received. You can close this window and return to the app.",
    failure: "Payment failed. You can close this window and try again in the app.",
    cancel: "Payment cancelled. You can close this window and return to the app.",
  };
  const message = escapeHtml(messages[result] ?? "You can close this window and return to the app.");

  res.set("Content-Type", "text/html");
  res.status(200).send(`<!doctype html>
<html>
  <head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
  <body style="font-family: -apple-system, sans-serif; text-align: center; padding-top: 3rem;">
    <p>${message}</p>
  </body>
</html>`);
});

// Payment lookup by reference number first; only if that fails (e.g. a Checkout-only key getting K007)
// does it fall back to the checkout's own paymentStatus - see fetchCheckoutPaymentRecords.
async function verifyMayaPayment(requestReferenceNumber: string, checkoutId?: string): Promise<MayaPaymentRecord[]> {
  try {
    return await fetchPaymentsByReferenceNumber(activeSecretKey(), requestReferenceNumber);
  } catch (err) {
    if (!checkoutId) throw err;
    logger.warn("Maya payment lookup failed, falling back to checkout status", err);
    return fetchCheckoutPaymentRecords(activeSecretKey(), checkoutId);
  }
}

// minInstances: Maya requires a 200 within 5s and retries on timeout; a cold start alone measured ~3.5s,
// which left too little headroom for the DB reads + Maya lookup. One warm instance removes that.
export const mayaWebhook = onRequest({ secrets: ALL_MAYA_SECRETS, minInstances: 1 }, async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).send("Method not allowed");
    return;
  }

  const payload = req.body ?? {};
  const requestReferenceNumber: string | undefined =
    payload.requestReferenceNumber ??
    payload.data?.requestReferenceNumber ??
    payload.paymentRequestReferenceNumber;

  if (!requestReferenceNumber) {
    logger.warn("Maya webhook missing requestReferenceNumber", { payload });
    res.status(200).send("ignored");
    return;
  }

  const db = admin.database();
  const refPath = `Payments/ByReference/${requestReferenceNumber}`;
  const recordSnap = await db.ref(refPath).get();
  if (!recordSnap.exists()) {
    logger.warn("Maya webhook for unknown reference", { requestReferenceNumber });
    res.status(200).send("ignored");
    return;
  }
  const record = recordSnap.val();

  if (record.status === "succeeded" || record.status === "failed") {
    // Already resolved - Maya retries webhooks, ack without redoing work.
    res.status(200).send("ok");
    return;
  }

  let records;
  try {
    records = await verifyMayaPayment(requestReferenceNumber, record.checkoutId);
  } catch (err) {
    logger.error("Failed to verify Maya payment status", err);
    res.status(500).send("verification failed");
    return;
  }

  const succeeded = records.some((r) => r.status === MAYA_SUCCESS_STATUS);
  const failed = !succeeded && records.some((r) => r.status && MAYA_TERMINAL_FAILURE_STATUSES.includes(r.status));

  if (succeeded) {
    // Maya's own payment id (not our locally-generated requestReferenceNumber) - this is what
    // actually lets a receipt be reconciled against Maya's own dashboard/records.
    const mayaPaymentId = records.find((r) => r.status === MAYA_SUCCESS_STATUS)?.id;

    await db.ref(refPath).update({
      status: "succeeded",
      updatedAt: admin.database.ServerValue.TIMESTAMP,
      ...(mayaPaymentId ? { mayaPaymentId } : {}),
    });
    const paidFields = {
      isPaid: true,
      paidAt: admin.database.ServerValue.TIMESTAMP,
      paymentMethod: "maya",
      ...(mayaPaymentId ? { mayaPaymentId } : {}),
    };
    await db
      .ref(`Reservations/ReservationsByUser/${record.userId}/${record.dateKey}/${record.appointmentId}`)
      .update(paidFields);
    // Also sync the branch-side copy - a booking already accepted (and thus copied into
    // ReservationsByBranch) before this webhook fires would otherwise permanently miss
    // isPaid/mayaPaymentId there, since nothing else re-syncs the two copies after that initial
    // copy-on-accept. Older payment records predate branchId being stored here, hence the guard.
    //
    // This path doesn't exist at all yet for a still-pending booking (admin's Pending tab reads
    // ReservationsByUser directly - ReservationsByBranch is only populated once accepted), and
    // the webhook typically fires right after checkout, well before an admin gets to accepting
    // it. update() on a non-existent path creates it with just these 4 fields, so this checks
    // existence first rather than risk writing a partial booking missing status/vehicleDetails/
    // timeSlot/etc.
    if (record.branchId) {
      const branchBookingRef = db.ref(
        `Reservations/ReservationsByBranch/${record.branchId}/${record.dateKey}/${record.appointmentId}`
      );
      const branchBookingSnap = await branchBookingRef.get();
      if (branchBookingSnap.exists()) {
        await branchBookingRef.update(paidFields);
      }

      // This is the moment the booking actually becomes real to staff - it's what the in-app
      // pending list/bell badge already gates on (see hooks/use-pending-branch-bookings.ts),
      // regardless of whether it's been accepted yet, so the push fires here too rather than
      // at raw booking-creation time (before checkout even starts).
      //
      // Best-effort: the payment is already recorded above, and Maya requires a 200 to stop retrying -
      // a staff-push failure (missing index, Expo outage) must never turn into a 500 here.
      try {
        const branchNameSnap = await db.ref(`Branches/${record.branchId}/profile/name`).get();
        await notifyBranchStaffOfNewBooking(record.branchId, record.appointmentId, branchNameSnap.val() ?? null);
      } catch (err) {
        logger.error("Failed to notify branch staff of new booking", err);
      }
    }
  } else if (failed) {
    await db.ref(refPath).update({ status: "failed", updatedAt: admin.database.ServerValue.TIMESTAMP });
  }
  // else: still pending/processing - leave as-is, a later webhook call is expected.

  res.status(200).send("ok");
});

const PAYMENT_WINDOW_MS = 15 * 60 * 1000;
// Client-confirmed policy: a paid-but-unaccepted booking gets 24 hours of the branch's actual
// operating time to be reviewed - not 24 wall-clock hours, since a booking placed at 9pm hasn't
// "used up" any of that budget by 7am the next open-day. See openHoursElapsedMs below.
const PENDING_OPEN_HOURS_BUDGET_MS = 24 * 60 * 60 * 1000;
// Independent hard override: if a paid booking is still pending this close to its own scheduled
// time, cancel it outright regardless of the open-hours budget above. This is what keeps that
// generous budget from ever leaving a customer standing at the branch with an unconfirmed
// booking - most notably for a booking against the very first slot of the day, where the
// open-hours budget hasn't even started ticking yet by the time the appointment arrives.
const APPOINTMENT_CANCEL_BUFFER_MS = 30 * 60 * 1000;
const AUTO_CANCEL_REASON = "Branch might be too busy to accommodate your request at this time.";
const APPOINTMENT_BUFFER_CANCEL_REASON = "Your booking wasn't confirmed in time before your appointment, so it was cancelled.";
const PAYMENT_TIMEOUT_REASON = "Payment wasn't completed in time, so the slot was released.";

// Branch schedule is stored as a single string like "8:00 AM - 6:00 PM" (see Branches/{id}/
// profile/schedule) - mirrors ServicesStep.tsx's own parsing, kept local since that one runs
// client-side.
function parseScheduleHours(schedule: string | undefined | null): { openHour: number; closeHour: number } | null {
  if (!schedule) return null;
  const match = schedule.match(/(\d{1,2}):(\d{2})\s*(AM|PM)\s*-\s*(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!match) return null;
  const to24Hour = (hourStr: string, period: string): number => {
    let hour = parseInt(hourStr, 10);
    const p = period.toUpperCase();
    if (p === "PM" && hour !== 12) hour += 12;
    else if (p === "AM" && hour === 12) hour = 0;
    return hour;
  };
  return { openHour: to24Hour(match[1], match[3]), closeHour: to24Hour(match[4], match[6]) };
}

// Sums the time that actually fell within a branch's daily [openHour, closeHour) window between
// two timestamps - a booking placed at 9pm and reviewed at 8am the next open-day has accrued
// zero "open" time overnight, not 11 hours.
function openHoursElapsedMs(fromMs: number, toMs: number, openHour: number, closeHour: number): number {
  if (toMs <= fromMs || closeHour <= openHour) return 0;

  let elapsedMs = 0;
  const cursor = new Date(fromMs);
  cursor.setHours(0, 0, 0, 0);
  const endDay = new Date(toMs);
  endDay.setHours(0, 0, 0, 0);

  while (cursor.getTime() <= endDay.getTime()) {
    const dayOpen = new Date(cursor);
    dayOpen.setHours(openHour, 0, 0, 0);
    const dayClose = new Date(cursor);
    dayClose.setHours(closeHour, 0, 0, 0);

    const windowStart = Math.max(dayOpen.getTime(), fromMs);
    const windowEnd = Math.min(dayClose.getTime(), toMs);
    if (windowEnd > windowStart) elapsedMs += windowEnd - windowStart;

    cursor.setDate(cursor.getDate() + 1);
  }

  return elapsedMs;
}

async function expireOnePendingBooking(
  branchId: string,
  userId: string,
  dateKey: string,
  appointmentId: string,
  reason: string
): Promise<void> {
  const db = admin.database();
  const cancelledAt = new Date().toISOString();

  const userBookingRef = db.ref(`Reservations/ReservationsByUser/${userId}/${dateKey}/${appointmentId}`);
  const bookingData = (await userBookingRef.get()).val();

  await userBookingRef.update({
    status: "cancelled",
    cancelReason: reason,
    cancelledAt,
    cancelledBy: "system",
    refundEligible: true,
  });

  if (bookingData) {
    await db.ref(`Reservations/ReservationsByBranch/${branchId}/${dateKey}/${appointmentId}`).set({
      ...bookingData,
      status: "cancelled",
      cancelReason: reason,
      cancelledAt,
      cancelledBy: "system",
      refundEligible: true,
    });
  }

  await notifyUser(userId, branchId, {
    title: "Booking Automatically Cancelled",
    body: `Your appointment (${appointmentId}) was automatically cancelled. ${reason}`,
    appointmentId,
    type: "cancelled",
    read: false,
    createdAt: cancelledAt,
  });

  await db.ref(`Notifications/ByBranch/${branchId}/pendingBookings/${appointmentId}`).remove();

  if (bookingData?.isPaid) {
    const result = await performRefund(appointmentId);
    if (!result.refunded) {
      logger.warn("Auto-expiry refund did not complete", { appointmentId, reason: result.reason });
    }
  }
}

// Replaces the old client-side auto-decline (which only ran if an admin happened to have the
// Appointments screen open) - this now has real refund consequences, so it can't depend on that.
//
// Three different thresholds share this one pass:
// - An unpaid hold (customer never finished Maya checkout) releases after PAYMENT_WINDOW_MS,
//   wall-clock, so the slot doesn't sit locked up waiting on a payment that isn't coming.
// - A paid-but-unaccepted booking gets PENDING_OPEN_HOURS_BUDGET_MS worth of the branch's actual
//   operating hours (not wall-clock) - no urgency to free a slot the branch has already been
//   paid to hold, and nobody should be expected to act on it overnight.
// - Regardless of that budget, APPOINTMENT_CANCEL_BUFFER_MS before the booking's own scheduled
//   time is a hard override - this is what stops a customer ever showing up to an unconfirmed
//   booking, including for a booking against the very first slot of the day (where the
//   open-hours budget may not have started ticking at all yet).
// Runs every 5 minutes (rather than every 15) so the 15-minute payment window stays reasonably
// tight in practice.
export const expirePendingBookings = onSchedule(
  { schedule: "every 5 minutes", secrets: ALL_MAYA_SECRETS },
  async () => {
    const db = admin.database();
    const branchesSnap = await db.ref("Notifications/ByBranch").get();
    if (!branchesSnap.exists()) return;

    const now = Date.now();
    const tasks: Promise<void>[] = [];

    // One schedule fetch per branch, shared by every pending booking under it (not one per
    // booking) - concurrent tasks for the same branch await the same cached promise.
    const scheduleCache = new Map<string, Promise<{ openHour: number; closeHour: number } | null>>();
    const getBranchSchedule = (branchId: string) => {
      let cached = scheduleCache.get(branchId);
      if (!cached) {
        cached = db
          .ref(`Branches/${branchId}/profile/schedule`)
          .get()
          .then((snap) => parseScheduleHours(snap.val()));
        scheduleCache.set(branchId, cached);
      }
      return cached;
    };

    branchesSnap.forEach((branchSnap) => {
      const branchId = branchSnap.key as string;
      const pending = branchSnap.child("pendingBookings");
      pending.forEach((entrySnap) => {
        const data = entrySnap.val();
        if (!data?.createdAt || !data.userId || !data.dateKey || !data.appointmentId) return false;

        const createdAtMs = new Date(data.createdAt).getTime();
        const ageMs = now - createdAtMs;
        tasks.push(
          (async () => {
            const bookingSnap = await db
              .ref(`Reservations/ReservationsByUser/${data.userId}/${data.dateKey}/${data.appointmentId}`)
              .get();
            const bookingData = bookingSnap.val();
            const isPaid = bookingData?.isPaid === true;

            if (!isPaid) {
              if (ageMs > PAYMENT_WINDOW_MS) {
                await expireOnePendingBooking(branchId, data.userId, data.dateKey, data.appointmentId, PAYMENT_TIMEOUT_REASON);
              }
              return;
            }

            // No parseable schedule - fail open to plain wall-clock counting rather than let
            // missing/malformed branch data block expiry entirely.
            const schedule = await getBranchSchedule(branchId);
            const openHoursElapsed = schedule
              ? openHoursElapsedMs(createdAtMs, now, schedule.openHour, schedule.closeHour)
              : ageMs;
            const openHoursExpired = openHoursElapsed > PENDING_OPEN_HOURS_BUDGET_MS;

            const appointmentDate = bookingData?.timeSlot?.appointmentDate;
            const appointmentTime = bookingData?.timeSlot?.time;
            const appointmentBufferExpired =
              !!appointmentDate &&
              !!appointmentTime &&
              now >= parseDateTime(appointmentDate, appointmentTime).getTime() - APPOINTMENT_CANCEL_BUFFER_MS;

            if (!openHoursExpired && !appointmentBufferExpired) return;

            await expireOnePendingBooking(
              branchId,
              data.userId,
              data.dateKey,
              data.appointmentId,
              appointmentBufferExpired ? APPOINTMENT_BUFFER_CANCEL_REASON : AUTO_CANCEL_REASON
            );
          })().catch((err) => {
            logger.error("Failed to expire pending booking", { branchId, appointmentId: data.appointmentId, err });
          })
        );
        return false;
      });
      return false;
    });

    await Promise.all(tasks);
  }
);

const REMINDER_LEAD_MS = 30 * 60 * 1000;

// Nudges a customer shortly before their confirmed appointment - partly a nice touch, partly a
// practical no-show reducer (a supervisor can start the wash early via the "Start Wash" button,
// but Confirmed -> Ongoing otherwise still waits on the scheduled time, see
// autoStartAcceptedBookings below, so a customer who simply forgot is the main failure mode worth
// heading off). `reminderSentAt` on the booking is the dedupe guard against re-sending on every
// 5-minute tick; only "accepted" bookings qualify - a still-pending one hasn't even been
// confirmed by the branch yet, so reminding about it would be premature.
export const sendAppointmentReminders = onSchedule(
  { schedule: "every 5 minutes" },
  async () => {
    const db = admin.database();
    const branchesSnap = await db.ref("Reservations/ReservationsByBranch").get();
    if (!branchesSnap.exists()) return;

    const now = Date.now();
    const tasks: Promise<void>[] = [];

    branchesSnap.forEach((branchSnap) => {
      const branchId = branchSnap.key as string;

      branchSnap.forEach((dateSnap) => {
        const dateKey = dateSnap.key as string;

        dateSnap.forEach((bookingSnap) => {
          const booking = bookingSnap.val();
          if (!booking || booking.status !== "accepted" || booking.reminderSentAt || !booking.userId) return false;

          const appointmentAt = parseDateTime(booking.timeSlot?.appointmentDate, booking.timeSlot?.time).getTime();
          if (appointmentAt <= now || appointmentAt - now > REMINDER_LEAD_MS) return false;

          tasks.push(
            (async () => {
              await db
                .ref(`Reservations/ReservationsByBranch/${branchId}/${dateKey}/${bookingSnap.key}/reminderSentAt`)
                .set(new Date().toISOString());

              await notifyUser(booking.userId, branchId, {
                title: "Your Appointment is Coming Up",
                body: `Your wash at ${booking.branchName || "the branch"} is scheduled for ${booking.timeSlot?.time}. We'll be ready for you!`,
                appointmentId: booking.appointmentId,
                date: booking.timeSlot?.appointmentDate,
                type: "reminder",
                read: false,
                createdAt: new Date().toISOString(),
              });
            })().catch((err) => {
              logger.error("Failed to send appointment reminder", { branchId, appointmentId: booking.appointmentId, err });
            })
          );
          return false;
        });
        return false;
      });
      return false;
    });

    await Promise.all(tasks);
  }
);

// Confirmed -> Ongoing's reliable path: a supervisor present can tap "Start Wash" on
// AppointmentCard.tsx for an instant, precise transition (also the way an early arrival gets
// captured). This sweep is the fallback that guarantees the booking still moves even when nobody
// taps it - the exact gap QA hit ("stuck in confirmed, had to move it manually"), and the same
// reason expirePendingBookings above replaced the old client-only auto-decline. Only ever touches
// bookings still at "accepted", so it can never fight a wash a supervisor already started by hand
// (or the client's own best-effort AppointmentsList.tsx#autoStartTodayBookings, kept as an
// instant-on-screen-load nicety layered on top of this).
export const autoStartAcceptedBookings = onSchedule(
  { schedule: "every 5 minutes" },
  async () => {
    const db = admin.database();
    const branchesSnap = await db.ref("Reservations/ReservationsByBranch").get();
    if (!branchesSnap.exists()) return;

    const now = Date.now();
    const tasks: Promise<void>[] = [];

    branchesSnap.forEach((branchSnap) => {
      const branchId = branchSnap.key as string;

      branchSnap.forEach((dateSnap) => {
        const dateKey = dateSnap.key as string;

        dateSnap.forEach((bookingSnap) => {
          const booking = bookingSnap.val();
          if (!booking || booking.status !== "accepted") return false;

          const appointmentAt = parseDateTime(booking.timeSlot?.appointmentDate, booking.timeSlot?.time).getTime();
          if (now < appointmentAt) return false;

          tasks.push(
            (async () => {
              const startedAt = new Date().toISOString();
              await db
                .ref(`Reservations/ReservationsByBranch/${branchId}/${dateKey}/${bookingSnap.key}`)
                .update({ status: "ongoing", startedAt });

              if (booking.userId) {
                await db
                  .ref(`Reservations/ReservationsByUser/${booking.userId}/${dateKey}/${bookingSnap.key}`)
                  .update({ status: "ongoing", startedAt });

                // This fires purely because the clock reached the scheduled time - not because a
                // supervisor confirmed the vehicle showed up - so the copy can't claim the wash
                // itself has started, only that the appointment time has (mirrors the copy the
                // client's own fallback trigger already uses).
                await notifyUser(booking.userId, branchId, {
                  title: "Your Appointment Time Has Arrived",
                  body: `Your scheduled time at ${booking.branchName || "the branch"} has arrived. We'll have your bay ready shortly!`,
                  appointmentId: booking.appointmentId,
                  date: booking.timeSlot?.appointmentDate,
                  type: "ongoing",
                  read: false,
                  createdAt: startedAt,
                });
              }
            })().catch((err) => {
              logger.error("Failed to auto-start booking", { branchId, appointmentId: booking.appointmentId, err });
            })
          );
          return false;
        });
        return false;
      });
      return false;
    });

    await Promise.all(tasks);
  }
);

// How long after a wash starts we assume it's actually done if nobody tapped Complete - the
// booking's own estimated duration plus this cushion, so a supervisor who's just slow to tap the
// button doesn't get their in-progress wash force-completed underneath them.
const AUTO_COMPLETE_BUFFER_MS = 20 * 60 * 1000;

// Ongoing -> Completed has the same reliability gap Confirmed -> Ongoing had: on a day nobody
// with admin access is physically at the branch (see the "not accepting reservations, walk-ins
// only" branch toggle), a wash a supervisor started before leaving - or that autoStartAcceptedBookings
// itself started - would otherwise sit "ongoing" forever with nothing to close it out. This sweep
// force-completes it once its own estimated duration plus a generous cushion has clearly elapsed,
// releasing its bay the same way handleCompleteConfirm does client-side. A supervisor who IS
// present should still just tap Complete for an accurate completedAt - this only ever fires after
// they've had a wide window to do that themselves.
export const autoCompleteOngoingBookings = onSchedule(
  { schedule: "every 10 minutes" },
  async () => {
    const db = admin.database();
    const branchesSnap = await db.ref("Reservations/ReservationsByBranch").get();
    if (!branchesSnap.exists()) return;

    const now = Date.now();
    const tasks: Promise<void>[] = [];

    branchesSnap.forEach((branchSnap) => {
      const branchId = branchSnap.key as string;

      branchSnap.forEach((dateSnap) => {
        const dateKey = dateSnap.key as string;

        dateSnap.forEach((bookingSnap) => {
          const booking = bookingSnap.val();
          if (!booking || booking.status !== "ongoing" || !booking.startedAt) return false;

          const estimatedMinutes =
            parseFloat(String(booking.timeSlot?.estCompletion || "0").replace(/[^\d.]/g, "")) || 0;
          const startedAtMs = parseStoredTimestamp(booking.startedAt);
          if (!Number.isFinite(startedAtMs)) return false;

          const expectedDoneAt = startedAtMs + estimatedMinutes * 60000 + AUTO_COMPLETE_BUFFER_MS;
          if (now < expectedDoneAt) return false;

          tasks.push(
            (async () => {
              const completedAt = new Date().toISOString();
              const branchBookingPath = `Reservations/ReservationsByBranch/${branchId}/${dateKey}/${bookingSnap.key}`;

              let bayNumber = booking.bayNumber;
              if (!bayNumber) {
                const occupancySnap = await db
                  .ref(`Branches/${branchId}/BayOccupancy/${dateKey}/${booking.appointmentId}`)
                  .get();
                bayNumber = occupancySnap.val()?.bayNumber;
              }

              const updates: Record<string, unknown> = {
                [`${branchBookingPath}/status`]: "completed",
                [`${branchBookingPath}/completedAt`]: completedAt,
              };

              if (booking.userId) {
                const userBookingPath = `Reservations/ReservationsByUser/${booking.userId}/${dateKey}/${bookingSnap.key}`;
                updates[`${userBookingPath}/status`] = "completed";
                updates[`${userBookingPath}/completedAt`] = completedAt;
              }

              if (bayNumber) {
                updates[`Branches/${branchId}/Bays/${bayNumber}/currentAppointmentId`] = null;
                updates[`Branches/${branchId}/Bays/${bayNumber}/occupiedUntil`] = null;
                updates[`Branches/${branchId}/Bays/${bayNumber}/lastUpdated`] = completedAt;
                updates[`Branches/${branchId}/BayOccupancy/${dateKey}/${booking.appointmentId}/status`] = "completed";
                updates[`Branches/${branchId}/BayOccupancy/${dateKey}/${booking.appointmentId}/completedAt`] = completedAt;
              }

              // Single multi-path update so a dropped connection can't leave ReservationsByBranch,
              // ReservationsByUser, Bays, and BayOccupancy disagreeing with each other - same
              // reasoning as the client's own handleCompleteConfirm.
              await db.ref().update(updates);

              if (booking.userId) {
                await notifyUser(booking.userId, branchId, {
                  title: "Car Wash Complete!",
                  body: `Your vehicle is clean and ready. Appointment ${booking.appointmentId} has been completed.`,
                  appointmentId: booking.appointmentId,
                  date: booking.timeSlot?.appointmentDate,
                  type: "completed",
                  read: false,
                  createdAt: completedAt,
                });
              }
            })().catch((err) => {
              logger.error("Failed to auto-complete booking", { branchId, appointmentId: booking.appointmentId, err });
            })
          );
          return false;
        });
        return false;
      });
      return false;
    });

    await Promise.all(tasks);
  }
);
