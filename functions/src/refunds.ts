import * as admin from "firebase-admin";
import { logger } from "firebase-functions/v2";
import {
  activeSecretKey,
  fetchPaymentsByReferenceNumber,
  MAYA_REFUNDED_STATUS,
  MAYA_SUCCESS_STATUS,
  MAYA_VOIDED_STATUS,
  MayaPaymentRecord,
  refundMayaPayment,
  voidMayaPayment,
} from "./maya";
import { notifyUser } from "./notifications";

export interface RefundOutcome {
  refunded: boolean;
  reason?: string;
}

type Reversal = "refund" | "void";

const REVERSAL_REASON = "Booking cancelled - branch caused";

// Maya's tech team confirmed (2026-11-30, via the Nice Day x Maya chat) that the Void and Refund APIs
// only work for card payments at T+1 and told us NOT to call either API for QR Ph and off-us e-wallet
// payments. That matches what we saw: QRPh was rejected for a void (PY0045) and for a refund (PY0047),
// same day and after the cut-off, while canVoid/canRefund said true. So a QR Ph or GCash payment is
// never sent to the API: it is parked as manual_refund_required and the owners email
// business.support@maya.ph (3 to 5 business days). GCash's exact type string is unconfirmed (never
// paid in testing), so the type is compared with punctuation and case ignored ("GCash", "g-cash").
const MANUAL_REFUND_SOURCES = new Set(["qrph", "gcash"]);

function needsManualRefund(record: MayaPaymentRecord): boolean {
  const type = record.fundSource?.type?.toLowerCase().replace(/[^a-z0-9]/g, "");
  return !!type && MANUAL_REFUND_SOURCES.has(type);
}

// What the customer is told about their booking fee. The wording follows Maya's own timelines:
// a Maya wallet refund is instant, a card takes 7 to 14 working days, and a QR Ph or GCash refund is
// sent by hand (Maya says 3 to 5 business days after the email; we tell the customer 4 to 6 to leave
// room for the owners to send it). Each notice is sent once per payment (see sendNoticeOnce).
type NoticeKind = "manual" | "refunded";
type Notice = { title: string; body: string };

function feeLabel(amount: unknown, appointmentId: string): string {
  return `₱${Number(amount) || 0} booking fee for ${appointmentId}`;
}

function manualNotice(amount: unknown, appointmentId: string): Notice {
  return {
    title: "Refund On Its Way",
    body: `We're refunding your ${feeLabel(amount, appointmentId)} to the account you paid with. It should arrive in 4 to 6 business days. Apologies for the inconvenience.`,
  };
}

function refundedNotice(amount: unknown, appointmentId: string, sourceType: string | undefined, viaManual: boolean): Notice {
  const fee = feeLabel(amount, appointmentId);
  if (viaManual) {
    return { title: "Booking Fee Refunded", body: `Your ${fee} has been sent back to the account you paid with.` };
  }
  const type = sourceType?.toLowerCase();
  if (type === "maya-wallet") {
    return { title: "Booking Fee Refunded", body: `Your ${fee} has been refunded to your Maya wallet.` };
  }
  if (type === "card") {
    return {
      title: "Refund On Its Way",
      body: `Your ${fee} is on its way back to your card. It can take 7 to 14 working days to show.`,
    };
  }
  return { title: "Booking Fee Refunded", body: `Your ${fee} has been refunded.` };
}

// Maya decides per payment how the money may go back, and says so on the lookup record: a same-day
// card payment is canVoid only (a refund is rejected with PY0072 until the daily cut-off), a Maya
// wallet payment allows both same-day, and once the cut-off has passed only canRefund remains.
// Refund wins when both are allowed (the path verified for wallets); void is the same-day fallback.
// If Maya sends neither flag at all, keep the old behaviour and attempt a refund; if it sends them
// and both are false there is nothing we can do yet.
function chooseReversal(record: MayaPaymentRecord): Reversal | null {
  if (record.canRefund === true) return "refund";
  if (record.canVoid === true) return "void";
  if (record.canRefund === undefined && record.canVoid === undefined) return "refund";
  return null;
}

// Which reversal Maya has already applied to this payment, if any.
function reversalSeenAtMaya(records: MayaPaymentRecord[]): Reversal | null {
  if (records.some((r) => r.status === MAYA_REFUNDED_STATUS)) return "refund";
  if (records.some((r) => r.status === MAYA_VOIDED_STATUS)) return "void";
  return null;
}

// Shared by both the admin-triggered refundBookingFee callable and the scheduled expiry job, so
// there is exactly one place that decides whether money actually moves. Never trusts the caller's
// claim that a cancellation is refund-eligible - always re-checks the reservation record itself.
//
// "Refund" here means the customer gets the booking fee back, by a Maya refund or, for a payment
// Maya only lets us void (same-day cards), a void. Either way the payment ends up `refunded`, with
// `reversalMethod` saying which one was used.
//
// A QR Ph or GCash payment never reaches Maya's refund or void API (Maya asked us not to use them for
// those). It parks as `manual_refund_required` (reason `manual-refund-required`), the customer is told
// once, and the owners refund it by email to Maya. Re-running it later only reconciles: when Maya's
// record shows REFUNDED the payment is marked refunded by hand.
//
// Safe to call again after a failure: a payment left at `refund_failed` is retried, and if Maya
// already reversed it (the call went through but our response or database write was lost, or two
// calls raced), Maya's own record says REFUNDED or VOIDED and we only reconcile our database
// instead of asking Maya for a second reversal.
export async function performRefund(appointmentId: string): Promise<RefundOutcome> {
  const db = admin.database();

  let foundKey: string | null = (await db.ref(`Payments/ByAppointment/${appointmentId}`).get()).val();
  if (!foundKey) {
    // Fallback for payment records created before the reverse index existed.
    const snap = await db
      .ref("Payments/ByReference")
      .orderByChild("appointmentId")
      .equalTo(appointmentId)
      .get();
    snap.forEach((child) => {
      foundKey = child.key;
      return true;
    });
  }
  if (!foundKey) return { refunded: false, reason: "no-payment-record" };
  const refKey: string = foundKey;

  const paymentSnap = await db.ref(`Payments/ByReference/${refKey}`).get();
  const payment = paymentSnap.val();
  if (!payment) return { refunded: false, reason: "no-payment-record" };
  if (payment.status === "refunded") return { refunded: true };
  // refund_failed and manual_refund_required are deliberately retryable - they are where a failed
  // attempt parks the payment. Calling again after staff refunded by hand in Business Manager
  // reconciles it: Maya's record then says REFUNDED and we only update our database.
  if (
    payment.status !== "succeeded" &&
    payment.status !== "refund_failed" &&
    payment.status !== "manual_refund_required"
  ) {
    return { refunded: false, reason: "not-succeeded" };
  }
  const wasManual = payment.status === "manual_refund_required";

  const reservationRef = db.ref(
    `Reservations/ReservationsByUser/${payment.userId}/${payment.dateKey}/${appointmentId}`
  );
  const reservation = (await reservationRef.get()).val();
  if (!reservation || reservation.status !== "cancelled" || reservation.refundEligible !== true) {
    return { refunded: false, reason: "not-refund-eligible" };
  }

  // Tells the customer, at most once per kind for this payment: a transaction claims a marker on the
  // payment record, so a retry, a "Check refund" click or two racing calls can never repeat it. A
  // failed send releases the marker so a later attempt can still deliver it, and it never throws -
  // the money has already moved (or been parked) by the time this runs.
  const sendNoticeOnce = async (kind: NoticeKind, build: () => Notice): Promise<void> => {
    const marker = db.ref(`Payments/ByReference/${refKey}/notices/${kind}`);
    try {
      const gate = await marker.transaction((current) => (current ? undefined : Date.now()));
      if (!gate.committed) return;
      try {
        const { title, body } = build();
        await notifyUser(payment.userId, payment.branchId, {
          title,
          body,
          appointmentId,
          type: "refund",
          read: false,
          createdAt: new Date().toISOString(),
        });
      } catch (err) {
        await marker.remove().catch(() => undefined);
        throw err;
      }
    } catch (err) {
      logger.error(`Could not send the ${kind} refund notice`, err);
    }
  };

  // Idempotent: every write sets fixed values, so running it twice is harmless. The ids are only
  // written when we have one, so reconciling an already-reversed payment never wipes a stored id.
  const markRefunded = async (
    method: Reversal | "manual",
    ids: { refundId?: string; voidId?: string } = {},
    sourceType?: string
  ): Promise<void> => {
    await db.ref(`Payments/ByReference/${refKey}`).update({
      status: "refunded",
      reversalMethod: method,
      ...(sourceType ? { fundSourceType: sourceType } : {}),
      refundedAt: admin.database.ServerValue.TIMESTAMP,
      ...(ids.refundId ? { refundId: ids.refundId } : {}),
      ...(ids.voidId ? { voidId: ids.voidId } : {}),
      updatedAt: admin.database.ServerValue.TIMESTAMP,
    });
    await reservationRef.update({
      refundStatus: "refunded",
      refundedAt: admin.database.ServerValue.TIMESTAMP,
    });
    if (payment.branchId) {
      await db
        .ref(`Reservations/ReservationsByBranch/${payment.branchId}/${payment.dateKey}/${appointmentId}`)
        .update({ refundStatus: "refunded", refundedAt: admin.database.ServerValue.TIMESTAMP });
    }
    await sendNoticeOnce("refunded", () =>
      refundedNotice(payment.amount, appointmentId, sourceType ?? payment.fundSourceType, method === "manual")
    );
  };

  const markFailed = async (): Promise<void> => {
    await db.ref(`Payments/ByReference/${refKey}`).update({
      status: "refund_failed",
      updatedAt: admin.database.ServerValue.TIMESTAMP,
    });
    await reservationRef.update({ refundStatus: "failed" });
  };

  // Money is owed but only a person can send it back (email to Maya). Written to both reservation
  // copies, like markRefunded, so a branch-side view can pick it up. updatedAt is the "waiting since"
  // time of the owed list, so it is only set when the payment is first parked, not on every re-check.
  const markManual = async (fundSourceType: string): Promise<void> => {
    await db.ref(`Payments/ByReference/${refKey}`).update({
      status: "manual_refund_required",
      fundSourceType,
      ...(wasManual ? {} : { updatedAt: admin.database.ServerValue.TIMESTAMP }),
    });
    await reservationRef.update({ refundStatus: "manual" });
    if (payment.branchId) {
      await db
        .ref(`Reservations/ReservationsByBranch/${payment.branchId}/${payment.dateKey}/${appointmentId}`)
        .update({ refundStatus: "manual" });
    }
    await sendNoticeOnce("manual", () => manualNotice(payment.amount, appointmentId));
  };

  let records: MayaPaymentRecord[];
  try {
    records = await fetchPaymentsByReferenceNumber(activeSecretKey(), refKey);
  } catch (err) {
    logger.error("Failed to look up Maya payment for refund", err);
    return { refunded: false, reason: "maya-lookup-failed" };
  }

  const succeeded = records.find((r) => r.status === MAYA_SUCCESS_STATUS);
  if (!succeeded?.id) {
    const alreadyDone = reversalSeenAtMaya(records);
    if (alreadyDone) {
      logger.info("Maya already reversed this payment, reconciling database", { appointmentId, alreadyDone });
      // A payment parked for manual refund that now shows REFUNDED was refunded by hand.
      await markRefunded(wasManual ? "manual" : alreadyDone);
      return { refunded: true };
    }
    return { refunded: false, reason: "maya-payment-id-not-found" };
  }

  // QR Ph and GCash: Maya says not to call the APIs for these, so park for a manual refund without
  // calling them (the flags on the record are unreliable for them anyway).
  if (needsManualRefund(succeeded)) {
    const fundSourceType = succeeded.fundSource?.type ?? "unknown";
    logger.warn("Manual refund required, QR Ph and GCash are not refunded through Maya's API", {
      appointmentId,
      fundSourceType,
    });
    await markManual(fundSourceType);
    return { refunded: false, reason: "manual-refund-required" };
  }

  const method = chooseReversal(succeeded);
  if (!method) {
    // Both flags false, e.g. a refund before the cut-off on a payment that can no longer be voided.
    // Parked as refund_failed so it shows as owed and can be retried.
    logger.warn("Maya allows neither a refund nor a void for this payment yet", {
      appointmentId,
      canRefund: succeeded.canRefund,
      canVoid: succeeded.canVoid,
    });
    await markFailed();
    return { refunded: false, reason: "maya-cannot-refund-or-void" };
  }

  try {
    if (method === "refund") {
      const result = await refundMayaPayment(activeSecretKey(), succeeded.id, payment.amount, REVERSAL_REASON);
      await markRefunded("refund", { refundId: result.refundId }, succeeded.fundSource?.type);
    } else {
      const result = await voidMayaPayment(activeSecretKey(), succeeded.id, REVERSAL_REASON);
      await markRefunded("void", { voidId: result.voidId }, succeeded.fundSource?.type);
    }
    return { refunded: true };
  } catch (err) {
    logger.error(`Maya ${method} call failed`, err);

    // The failure may not mean it failed: the response can be lost after Maya processed it, or a
    // concurrent call can have won the race (Maya then rejects ours, e.g. PY0048). Ask Maya before
    // recording a failure that would send staff off to refund by hand.
    let alreadyDone: Reversal | null = null;
    try {
      alreadyDone = reversalSeenAtMaya(await fetchPaymentsByReferenceNumber(activeSecretKey(), refKey));
    } catch (lookupErr) {
      logger.error("Could not re-check Maya after a failed refund", lookupErr);
    }
    if (alreadyDone) {
      await markRefunded(alreadyDone, {}, succeeded.fundSource?.type);
      return { refunded: true };
    }

    await markFailed();
    return { refunded: false, reason: "maya-refund-call-failed" };
  }
}

// Sandbox-era payments that are stuck at refund_failed can never be reversed under the production
// keys (Maya answers "payment does not exist"), so they must not show up as money owed. Production
// Maya went live on 2026-11-25 at 17:05 UTC; anything created before 17:00 UTC is ignored.
const PRODUCTION_LIVE_FROM_MS = Date.parse("2026-11-25T17:00:00Z");

export interface OwedRefund {
  referenceNumber: string;
  appointmentId: string;
  amount: number;
  status: "manual_refund_required" | "refund_failed";
  fundSourceType: string | null;
  mayaPaymentId: string | null;
  branchName: string | null;
  customerName: string | null;
  createdAt: number | null;
  parkedAt: number | null;
}

// Refunds the customer is still waiting on: parked for a manual refund (QR Ph, GCash) or failed and
// awaiting a retry. Oldest first, since those have waited longest. Read by the superadmin web app's
// Refunds page through the listOwedRefunds callable, because clients cannot read Payments directly.
export async function listOwedRefunds(): Promise<OwedRefund[]> {
  const db = admin.database();
  const statuses: OwedRefund["status"][] = ["manual_refund_required", "refund_failed"];
  const snaps = await Promise.all(
    statuses.map((status) => db.ref("Payments/ByReference").orderByChild("status").equalTo(status).get())
  );

  const rows: { referenceNumber: string; status: OwedRefund["status"]; value: any }[] = [];
  snaps.forEach((snap, i) => {
    snap.forEach((child) => {
      const value = child.val();
      if (!value || typeof value.createdAt !== "number" || value.createdAt < PRODUCTION_LIVE_FROM_MS) return;
      rows.push({ referenceNumber: child.key as string, status: statuses[i], value });
    });
  });

  const nameCache = new Map<string, Promise<string | null>>();
  const lookup = (path: string): Promise<string | null> => {
    if (!nameCache.has(path)) {
      nameCache.set(
        path,
        db
          .ref(path)
          .get()
          .then((s) => s.val() ?? null)
          .catch(() => null)
      );
    }
    return nameCache.get(path) as Promise<string | null>;
  };

  const owed = await Promise.all(
    rows.map(async ({ referenceNumber, status, value }): Promise<OwedRefund> => {
      const [branchName, first, last] = await Promise.all([
        value.branchId ? lookup(`Branches/${value.branchId}/profile/name`) : Promise.resolve(null),
        value.userId ? lookup(`users/${value.userId}/firstName`) : Promise.resolve(null),
        value.userId ? lookup(`users/${value.userId}/lastName`) : Promise.resolve(null),
      ]);
      const customerName = [first, last].filter(Boolean).join(" ") || null;
      return {
        referenceNumber,
        appointmentId: value.appointmentId,
        amount: value.amount,
        status,
        fundSourceType: value.fundSourceType ?? null,
        mayaPaymentId: value.mayaPaymentId ?? null,
        branchName,
        customerName,
        createdAt: value.createdAt ?? null,
        parkedAt: typeof value.updatedAt === "number" ? value.updatedAt : null,
      };
    })
  );

  return owed.sort((a, b) => (a.parkedAt ?? a.createdAt ?? 0) - (b.parkedAt ?? b.createdAt ?? 0));
}
