import { ListSkeleton } from '@/components/ui/admin/AdminScreenSkeleton';
import { SelectBayModal, type Bay } from '@/components/ui/admin/dashboard';
import PullToRefresh from '@/components/ui/common/PullToRefresh';
import AppointmentDetailsModal from '@/components/ui/user/history/modals/AppointmentDetailsModal';
import { auth, db } from '@/firebase/firebase';
import { useAlert } from '@/hooks/use-alert';
import { useToast } from '@/hooks/use-toast';
import { useTabBarClearance } from '@/hooks/use-tab-bar-height';
import { BOOKING_FEE } from '@/lib/bookingFee';
import { consumeClientRateLimit } from '@/lib/clientRateLimit';
import { getFeeSplit } from '@/lib/feeSplit';
import { formatPeso } from '@/lib/formatPeso';
import { logError, logWarn } from '@/lib/logger';
import { Ionicons } from '@expo/vector-icons';
import { get, onValue, push, ref, set, update } from 'firebase/database';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { useEffect, useRef, useState } from 'react';
import { AppButton } from '@/components/ui/common/AppButton';
import { Animated, Dimensions, Image, Modal, ScrollView, Text, View, Pressable } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import AppointmentCard from './AppointmentCard';
import CancelReasonModal, { CancelReason } from './CancelReasonModal';
import CompleteConfirmationModal from './CompleteConfirmationModal';
import CorrectVehicleModal from './CorrectVehicleModal';

// Every reason reachable through CancelReasonModal is branch-caused, so refund-eligible by
// construction. No-shows/late arrivals are handled separately via the "Mark No-Show" action,
// which never grants a refund.
const REFUND_ELIGIBLE_REASONS = new Set<CancelReason>([
  'Washer Unavailable',
  'Service Unavailable',
  'Power Interruption',
  'No Capacity',
]);

interface Booking {
  appointmentId: string;
  branchName: string;
  branchAddress: string;
  status: 'pending' | 'accepted' | 'ongoing' | 'completed' | 'cancelled';
  isPaid?: boolean;
  timeSlot: {
    appointmentDate: string;
    time: string;
    estCompletion?: string;
  };
  vehicleDetails: {
    vehicleName: string;
    plateNumber: string;
    classification: string;
  };
  amountDue: number;
  key: string; // Firebase key for updates
  dateKey: string; // Date key in Firebase structure
  // Additional booking details from database
  addOns?: Array<{ name?: string; price?: number | string; estimatedTime?: string | number }>;
  services?: Array<{ name?: string; price?: number | string; estimatedTime?: string | number; status?: string }>;
  paymentMethod?: string;
  // Maya's own payment id (set by functions/src/index.ts's mayaWebhook), not our locally
  // generated requestReferenceNumber - this is what a supervisor would actually reconcile
  // against Maya's own dashboard/records.
  mayaPaymentId?: string;
  note?: string;
  cancelledAt?: string;
  completedAt?: string;
  userId?: string;
}

interface AppointmentsListProps {
  activeTab: string;
  searchQuery: string;
}

// Converts date from MM-DD-YYYY format to "December 6, 2025" format
const formatDateForDisplay = (dateString?: string): string => {
  if (!dateString) return '';
  const parts = dateString.split('-');
  if (parts.length !== 3) return dateString;
  
  const month = parseInt(parts[0], 10);
  const day = parseInt(parts[1], 10);
  const year = parseInt(parts[2], 10);
  
  const monthNames = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"
  ];
  
  if (month < 1 || month > 12) return dateString;
  
  return `${monthNames[month - 1]} ${day}, ${year}`;
};

// Parses appointment date (MM-DD-YYYY) and time into a Date object.
// Handles: "8:00 AM", "11:00 PM", "8:00", "08:00", "8" (hour only), or empty string.
const parseAppointmentDateTime = (appointmentDate: string, time: string): Date => {
  try {
    const [month, day, year] = (appointmentDate || '').split('-').map(Number);
    if (!month || !day || !year) return new Date();

    let hours = 0;
    let minutes = 0;

    if (time) {
      // "8:00 AM" / "11:00 PM"
      const ampmMatch = time.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
      if (ampmMatch) {
        hours = parseInt(ampmMatch[1], 10);
        minutes = parseInt(ampmMatch[2], 10);
        const meridiem = ampmMatch[3].toUpperCase();
        if (meridiem === 'PM' && hours !== 12) hours += 12;
        else if (meridiem === 'AM' && hours === 12) hours = 0;
      } else {
        // "8:00" or "08:00" (no meridiem — treat as 24-hour)
        const colonMatch = time.match(/(\d{1,2}):(\d{2})/);
        if (colonMatch) {
          hours = parseInt(colonMatch[1], 10);
          minutes = parseInt(colonMatch[2], 10);
        } else {
          // "8" or "11" — bare hour number
          const numMatch = time.match(/^(\d{1,2})$/);
          if (numMatch) hours = parseInt(numMatch[1], 10);
        }
      }
    }

    return new Date(year, month - 1, day, hours, minutes);
  } catch {
    return new Date();
  }
};

/**
 * Converts a Date object to ISO string format preserving local time values
 * Extracts local time components and formats as YYYY-MM-DDTHH:mm:ss.SSS (no timezone suffix)
 * Used to store appointment times without UTC conversion
 */
const toLocalISOString = (date: Date): string => {
  // Extracting local timezone components from Date object
  const year = date.getFullYear();
  const month = date.getMonth() + 1; // 0-11 -> 1-12
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = date.getSeconds();
  const milliseconds = date.getMilliseconds();
  
  // Formatting components as zero-padded strings
  const monthStr = String(month).padStart(2, '0');
  const dayStr = String(day).padStart(2, '0');
  const hoursStr = String(hours).padStart(2, '0');
  const minutesStr = String(minutes).padStart(2, '0');
  const secondsStr = String(seconds).padStart(2, '0');
  const msStr = String(milliseconds).padStart(3, '0');
  
  // Returning ISO-like string without timezone suffix (no 'Z')
  return `${year}-${monthStr}-${dayStr}T${hoursStr}:${minutesStr}:${secondsStr}.${msStr}`;
};

/**
 * Parses an ISO string (without timezone) back to a Date object
 * Interprets the time components as local time, not UTC
 */
const parseLocalISOString = (isoString: string): Date => {
  if (!isoString) return new Date();
  // Removing timezone indicators ('Z' or offset) to parse as local time
  const cleanString = isoString.replace(/Z$/, '').replace(/[+-]\d{2}:\d{2}$/, '');
  const [datePart, timePart] = cleanString.split('T');
  if (!datePart || !timePart) return new Date(isoString); // Falling back to standard parsing
  
  const [year, month, day] = datePart.split('-').map(Number);
  const [time, ms] = timePart.split('.');
  const [hours, minutes, seconds] = time.split(':').map(Number);
  const milliseconds = ms ? parseInt(ms, 10) : 0;
  
  // Creating date in local timezone
  return new Date(year, month - 1, day, hours, minutes, seconds || 0, milliseconds);
};

/**
 * Converts date from MM-DD-YYYY to YYYY-MM-DD format
 */
const convertDateToCalendarFormat = (dateString: string): string => {
  if (!dateString) return '';
  const parts = dateString.split('-');
  if (parts.length !== 3) return dateString;
  // MM-DD-YYYY -> YYYY-MM-DD
  return `${parts[2]}-${parts[0].padStart(2, '0')}-${parts[1].padStart(2, '0')}`;
};

/**
 * Extracts hour number from time string (e.g., "8:00 AM" -> "8", "11:00 PM" -> "11")
 */
const extractTimeSlotHour = (timeString: string): string => {
  if (!timeString) return '';
  const timeMatch = timeString.match(/(\d{1,2}):/);
  if (timeMatch) {
    return timeMatch[1];
  }
  // Returning number if timeString is already just a number
  const numMatch = timeString.match(/^(\d+)$/);
  return numMatch ? numMatch[1] : '';
};

/**
 * Formats bay number for calendar (handles both number and string formats)
 */
const formatBayNumberForCalendar = (bayNumber: number | string | undefined): string => {
  if (!bayNumber) return '';
  if (typeof bayNumber === 'number') {
    return `Bay${bayNumber}`;
  }
  if (typeof bayNumber === 'string') {
    // Returning as-is if already has "Bay" prefix, otherwise adding prefix
    if (bayNumber.toLowerCase().startsWith('bay')) {
      return bayNumber;
    }
    return `Bay${bayNumber}`;
  }
  return '';
};

/**
 * Finds userId for an appointment from ReservationsByUser
 */
const findUserIdForAppointment = async (appointmentId: string): Promise<string> => {
  try {
    const reservationsByUserRef = ref(db, 'Reservations/ReservationsByUser');
    const usersSnapshot = await get(reservationsByUserRef);
    
    if (usersSnapshot.exists()) {
      for (const userId in usersSnapshot.val()) {
        const userSnap = usersSnapshot.val()[userId];
        if (userSnap) {
          for (const dateKey in userSnap) {
            const dateSnap = userSnap[dateKey];
            if (dateSnap) {
              for (const bookingKey in dateSnap) {
                const bookingData = dateSnap[bookingKey];
                if (bookingData && bookingData.appointmentId === appointmentId) {
                  return userId;
                }
              }
            }
          }
        }
      }
    }
    return '';
  } catch (error) {
    logError('AppointmentsList.findUserIdByAppointmentId', error, { context: 'Error finding userId' });
    return '';
  }
};

/**
 * Updates or creates calendar entry for cancelled or completed appointments
 */
const updateCalendarEntry = async (
  branchId: string,
  booking: Booking,
  status: 'cancelled' | 'completed',
  bayNumber?: number | string,
  timestamp?: string
) => {
  try {
    const calendarDate = convertDateToCalendarFormat(booking.timeSlot.appointmentDate);
    const timeSlot = extractTimeSlotHour(booking.timeSlot.time);
    const estCompletion = String(booking.timeSlot.estCompletion || '');
    const plateNumber = booking.vehicleDetails.plateNumber || '';
    const vehicleClassification = booking.vehicleDetails.classification || '';
    const formattedBayNumber = formatBayNumberForCalendar(bayNumber);
    const userId = booking.userId || await findUserIdForAppointment(booking.appointmentId);

    const calendarRef = ref(
      db,
      `Calendar/${branchId}/${calendarDate}/${booking.appointmentId}`
    );

    const calendarData: any = {
      appointmentId: booking.appointmentId,
      bayNumber: formattedBayNumber,
      estCompletion: estCompletion,
      plateNumber: plateNumber,
      status: status,
      timeSlot: timeSlot,
      userId: userId,
      vehicleClassification: vehicleClassification,
    };

    // Adding timestamp based on status
    if (status === 'completed' && timestamp) {
      calendarData.completedAt = timestamp;
    } else if (status === 'cancelled' && timestamp) {
      calendarData.cancelledAt = timestamp;
    }

    await set(calendarRef, calendarData);
  } catch (error) {
    logError('AppointmentsList.updateCalendarSlotOnAccept', error, { context: 'Error updating calendar entry' });
    // Logging error without throwing to prevent breaking main flow
  }
};

/**
 * Updates services availability based on booking status
 */
const updateServicesAvailability = async (
  branchId: string,
  booking: Booking,
  isAvailable: boolean
) => {
  try {
    if (!booking.services || !Array.isArray(booking.services)) return;

    const servicesRef = ref(db, `Branches/${branchId}/Services`);
    const servicesSnapshot = await get(servicesRef);

    if (!servicesSnapshot.exists()) return;

    const updates: any = {};
    servicesSnapshot.forEach((serviceSnap) => {
      const serviceData = serviceSnap.val();
      const serviceName = serviceData.name;
      
      // Checking if this service is in the booking
      const isInBooking = booking.services!.some(
        (s: any) => s.name === serviceName || serviceSnap.key === s.name
      );

      if (isInBooking) {
        updates[`${serviceSnap.key}/isAvailable`] = isAvailable;
      }
    });

    if (Object.keys(updates).length > 0) {
      await update(servicesRef, updates);
    }
  } catch (error) {
    logError('AppointmentsList.updateServiceAvailabilityOnAccept', error, { context: 'Error updating services availability' });
    // Logging error without throwing to prevent breaking main flow
  }
};

/**
 * Updates add-ons availability based on booking status
 */
const updateAddonsAvailability = async (
  branchId: string,
  booking: Booking,
  isAvailable: boolean
) => {
  try {
    if (!booking.addOns || !Array.isArray(booking.addOns)) return;

    const addonsRef = ref(db, `Branches/${branchId}/AddOns`);
    const addonsSnapshot = await get(addonsRef);

    if (!addonsSnapshot.exists()) return;

    const updates: any = {};
    addonsSnapshot.forEach((addonSnap) => {
      const addonData = addonSnap.val();
      const addonName = addonData.name;
      
      // Checking if this add-on is in the booking
      const isInBooking = booking.addOns!.some(
        (a: any) => a.name === addonName || addonSnap.key === a.name
      );

      if (isInBooking) {
        updates[`${addonSnap.key}/isAvailable`] = isAvailable;
      }
    });

    if (Object.keys(updates).length > 0) {
      await update(addonsRef, updates);
    }
  } catch (error) {
    logError('AppointmentsList.updateAddonsAvailabilityOnAccept', error, { context: 'Error updating add-ons availability' });
    // Logging error without throwing to prevent breaking main flow
  }
};

/**
 * Updates time slot status based on booking status
 */
const updateTimeSlotStatus = async (
  branchId: string,
  booking: Booking,
  status: 'available' | 'unavailable'
) => {
  try {
    if (!booking.timeSlot || !booking.timeSlot.time) return;

    const timeSlotsRef = ref(db, `Branches/${branchId}/TimeSlots`);
    const timeSlotsSnapshot = await get(timeSlotsRef);

    if (!timeSlotsSnapshot.exists()) return;

    const timeSlotsData = timeSlotsSnapshot.val();
    const targetTime = booking.timeSlot.time;

    if (Array.isArray(timeSlotsData)) {
      // Finding the index of the matching time slot
      const slotIndex = timeSlotsData.findIndex(
        (slot: any) => slot && slot.time === targetTime
      );

      if (slotIndex !== -1) {
        const updates: any = {};
        updates[`${slotIndex}/status`] = status;
        await update(timeSlotsRef, updates);
      }
    } else if (typeof timeSlotsData === 'object' && timeSlotsData !== null) {
      // Processing object format
      Object.keys(timeSlotsData).forEach((key) => {
        const slot = timeSlotsData[key];
        if (slot && slot.time === targetTime) {
          const slotRef = ref(db, `Branches/${branchId}/TimeSlots/${key}`);
          update(slotRef, { ...slot, status });
        }
      });
    }
  } catch (error) {
    logError('AppointmentsList.updateTimeSlotStatusOnAccept', error, { context: 'Error updating time slot status' });
    // Logging error without throwing to prevent breaking main flow
  }
};

/**
 * Updates bay status based on booking status
 */
const updateBayStatus = async (
  branchId: string,
  bayNumber: number | string | null | undefined,
  status: 'available' | 'unavailable'
) => {
  try {
    if (!bayNumber) return;

    const baysRef = ref(db, `Branches/${branchId}/Bays`);
    const baysSnapshot = await get(baysRef);

    if (!baysSnapshot.exists()) return;

    const baysData = baysSnapshot.val();
    const bayNum = typeof bayNumber === 'string' ? parseInt(bayNumber, 10) : bayNumber;

    if (Array.isArray(baysData)) {
      // Finding the bay at the index matching bayNumber (array format: [null, {status: "available"}, ...])
      if (bayNum > 0 && bayNum < baysData.length) {
        const bay = baysData[bayNum];
        if (bay && bay !== null) {
          const updates: any = {};
          updates[`${bayNum}/status`] = status;
          await update(baysRef, updates);
        }
      }
    } else if (typeof baysData === 'object' && baysData !== null) {
      // Processing object format: { "1": {status: "available"}, "2": {status: "unavailable"}, ... }
      const bayKey = String(bayNum);
      if (baysData[bayKey]) {
        const bayRef = ref(db, `Branches/${branchId}/Bays/${bayKey}`);
        const baySnapshot = await get(bayRef);
        if (baySnapshot.exists()) {
          const bayData = baySnapshot.val();
          await update(bayRef, { ...bayData, status });
        }
      }
    }
  } catch (error) {
    logError('AppointmentsList.updateBayStatusOnAccept', error, { context: 'Error updating bay status' });
    // Logging error without throwing to prevent breaking main flow
  }
};

export default function AppointmentsList({ activeTab, searchQuery }: AppointmentsListProps) {
  const { alert, AlertComponent } = useAlert();
  const { showToast, ToastComponent } = useToast();
  const tabBarClearance = useTabBarClearance();
  const insets = useSafeAreaInsets();
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [loading, setLoading] = useState(true);
  const [branchId, setBranchId] = useState<string | null>(null);
  const [branchImageUrl, setBranchImageUrl] = useState<string | null>(null);
  // Bumped by pull-to-refresh to force the listeners below to unsubscribe/resubscribe, which
  // delivers a fresh snapshot immediately (onValue always fires on subscribe, not just on change).
  const [refreshKey, setRefreshKey] = useState(0);
  const [cancelModalVisible, setCancelModalVisible] = useState(false);
  const [selectedCancelReason, setSelectedCancelReason] = useState<CancelReason | null>(null);
  const [bookingToCancel, setBookingToCancel] = useState<Booking | null>(null);
  // The ref is the real guard (state updates land a render late, so a fast second tap would slip
  // past it); the state only drives the button's disabled look.
  const cancelInFlight = useRef(false);
  const [isCancelling, setIsCancelling] = useState(false);
  // const [bookingToOngoing, setBookingToOngoing] = useState<Booking | null>(null);
  const [completeModalVisible, setCompleteModalVisible] = useState(false);
  const [bookingToComplete, setBookingToComplete] = useState<Booking | null>(null);
  
  // State for Select Bay Modal
  const [isSelectBayModalVisible, setIsSelectBayModalVisible] = useState(false);
  const [bookingToAccept, setBookingToAccept] = useState<Booking | null>(null);
  const [selectedBay, setSelectedBay] = useState<number | null>(null);
  const [bays, setBays] = useState<Bay[]>([]);
  const [loadingBays, setLoadingBays] = useState(false);
  
  // State for Appointment Details Modal
  const [selectedBooking, setSelectedBooking] = useState<Booking | null>(null);
  const [showDetailsModal, setShowDetailsModal] = useState(false);
  const [customerName, setCustomerName] = useState<string>('');
  const [customerPhone, setCustomerPhone] = useState<string>('');
  const [correctVehicleBooking, setCorrectVehicleBooking] = useState<Booking | null>(null);
  
  // State for Time Slot Unavailable bottom sheet
  const [showTimeSlotSheet, setShowTimeSlotSheet] = useState(false);
  const [blockedTimeSlot, setBlockedTimeSlot] = useState('');
  const timeSlotSlideAnim = useRef(new Animated.Value(Dimensions.get('window').height)).current;

  const canRunAdminMutation = (action: string, windowMs = 4000) => {
    const gate = consumeClientRateLimit(`admin-write:${action}:${branchId ?? 'unknown'}`, {
      windowMs,
      maxAttempts: 1,
    });
    if (!gate.allowed) {
      const waitSeconds = Math.ceil(gate.retryAfterMs / 1000);
      alert('Please wait', `Action temporarily throttled. Try again in ${waitSeconds}s.`);
      return false;
    }
    return true;
  };

  const openTimeSlotSheet = (time: string) => {
    setBlockedTimeSlot(time);
    timeSlotSlideAnim.setValue(Dimensions.get('window').height);
    setShowTimeSlotSheet(true);
    requestAnimationFrame(() => {
      Animated.spring(timeSlotSlideAnim, {
        toValue: 0,
        useNativeDriver: true,
        damping: 22,
        stiffness: 220,
      }).start();
    });
  };

  const closeTimeSlotSheet = () => {
    Animated.timing(timeSlotSlideAnim, {
      toValue: Dimensions.get('window').height,
      duration: 240,
      useNativeDriver: true,
    }).start(() => setShowTimeSlotSheet(false));
  };

  useEffect(() => {
    const fetchAdminBranch = async () => {
      const uid = auth.currentUser?.uid;
      if (!uid) {
        setLoading(false);
        return;
      }

      try {
        const snapshot = await get(ref(db, `users/${uid}`));
        if (snapshot.exists()) {
          const userData = snapshot.val();
          const adminBranchId = userData.branchId || userData.branch;
          if (adminBranchId) {
            setBranchId(adminBranchId);

            get(ref(db, `Branches/${adminBranchId}/profile/imageUrl`)).then((imgSnap) => {
              if (typeof imgSnap.val() === 'string') setBranchImageUrl(imgSnap.val());
            });

            await autoStartTodayBookings(adminBranchId);
            // 24h pending-expiry auto-decline now runs server-side (functions/src/index.ts,
            // expirePendingBookings) since it carries real refund consequences and can't depend
            // on an admin having this screen open.
          } else {
            setLoading(false);
          }
        } else {
          setLoading(false);
        }
      } catch (error) {
        logError('AppointmentsList.fetchAdminBranch', error, { context: 'Error fetching admin branch' });
        setLoading(false);
      }
    };

    fetchAdminBranch();
  }, []);

  useEffect(() => {
    // Pending is sourced exclusively from the separate Notifications/ByBranch listener below -
    // subscribing here too would race it and intermittently clobber its resolved list with [].
    if (!branchId || activeTab === 'pending') return;

    const bookingsRef = ref(db, `Reservations/ReservationsByBranch/${branchId}`);

    const unsubscribe = onValue(bookingsRef, (snapshot) => {
      const bookingsList: Booking[] = [];

      snapshot.forEach((dateSnap) => {
        const dateKey = dateSnap.key || '';
        dateSnap.forEach((bookingSnap) => {
          const data = bookingSnap.val();
          if (data) {
            // Converting addOns to array format (handles null, array, or object with numeric keys)
            const addOnsObj = data.addOns;
            let addOns: any[] = [];
            if (Array.isArray(addOnsObj)) {
              addOns = addOnsObj;
            } else if (addOnsObj && typeof addOnsObj === 'object') {
              addOns = Object.keys(addOnsObj).map((k) => addOnsObj[k]);
            }

            // Converting services to array format (handles null, array, or object with numeric keys)
            const servicesObj = data.services;
            let services: any[] = [];
            if (Array.isArray(servicesObj)) {
              services = servicesObj;
            } else if (servicesObj && typeof servicesObj === 'object') {
              services = Object.keys(servicesObj).map((k) => servicesObj[k]);
            }

            const booking: Booking = {
              appointmentId: data.appointmentId || bookingSnap.key || '',
              branchName: data.branchName || '',
              branchAddress: data.branchAddress || '',
              status: data.status || 'pending',
              isPaid: data.isPaid !== undefined ? data.isPaid : false,
              timeSlot: data.timeSlot || { appointmentDate: '', time: '', estCompletion: undefined },
              vehicleDetails: data.vehicleDetails || {
                vehicleName: '',
                plateNumber: '',
                classification: '',
              },
              amountDue: data.amountDue || 0,
              key: bookingSnap.key || '',
              dateKey: dateKey,
              cancelledAt: data.cancelledAt || undefined,
              completedAt: data.completedAt || undefined,
              addOns: addOns,
              services: services,
              paymentMethod: data.paymentMethod || '',
              mayaPaymentId: data.mayaPaymentId || undefined,
              note: data.note || '',
              userId: data.userId || undefined,
            };

            // Filtering by active tab
            // Pending bookings are now sourced from Notifications/ByBranch pendingBookings (separate useEffect)
            const statusMatchesTab =
              (activeTab === 'confirmed' && booking.status === 'accepted') ||
              (activeTab === 'ongoing' && booking.status === 'ongoing') ||
              (activeTab === 'history' && (booking.status === 'completed' || booking.status === 'cancelled'));
            
            if (statusMatchesTab) {
              // Filtering by search query
              const searchLower = searchQuery.toLowerCase();
              if (
                !searchQuery ||
                booking.appointmentId.toLowerCase().includes(searchLower) ||
                booking.vehicleDetails.vehicleName.toLowerCase().includes(searchLower) ||
                booking.vehicleDetails.plateNumber.toLowerCase().includes(searchLower)
              ) {
                bookingsList.push(booking);
              }
            }
          }
        });
      });

      // Sorting by appointment date/time (newest first)
      bookingsList.sort((a, b) => {
        const dateA = parseAppointmentDateTime(a.timeSlot.appointmentDate, a.timeSlot.time);
        const dateB = parseAppointmentDateTime(b.timeSlot.appointmentDate, b.timeSlot.time);
        return dateB.getTime() - dateA.getTime();
      });

      setBookings(bookingsList);
      setLoading(false);
    });

    return () => unsubscribe();
  }, [branchId, activeTab, searchQuery, refreshKey]);

  // Separate listener for pending bookings sourced from Notifications/ByBranch pendingBookings.
  // Only bookings whose Maya deposit is confirmed (isPaid) are shown here - an abandoned/unpaid
  // checkout still creates the reservation + notification entry (to hold the slot), but shouldn't
  // reach the branch until the webhook confirms payment. Each entry is a live onValue (not a
  // one-time get) so a booking appears the moment isPaid flips true, without needing a manual refresh.
  useEffect(() => {
    if (!branchId || activeTab !== 'pending') return;

    const pendingNotifRef = ref(db, `Notifications/ByBranch/${branchId}/pendingBookings`);
    const bookingUnsubscribes: Record<string, () => void> = {};
    const bookingData: Record<string, Booking> = {};
    const searchLower = searchQuery.toLowerCase();

    const recompute = () => {
      const bookingsList = Object.values(bookingData).filter((booking) => {
        if (!booking.isPaid) return false;
        if (!searchQuery) return true;
        return (
          booking.appointmentId.toLowerCase().includes(searchLower) ||
          booking.vehicleDetails.vehicleName.toLowerCase().includes(searchLower) ||
          booking.vehicleDetails.plateNumber.toLowerCase().includes(searchLower)
        );
      });

      bookingsList.sort((a, b) => {
        const dateA = parseAppointmentDateTime(a.timeSlot.appointmentDate, a.timeSlot.time);
        const dateB = parseAppointmentDateTime(b.timeSlot.appointmentDate, b.timeSlot.time);
        return dateB.getTime() - dateA.getTime();
      });

      setBookings(bookingsList);
      setLoading(false);
    };

    const unsubscribeIndex = onValue(pendingNotifRef, (snapshot) => {
      const currentIds = new Set<string>();

      snapshot.forEach((snap) => {
        const entry = snap.val();
        if (!entry || !entry.userId || !entry.dateKey || !entry.appointmentId) return;
        const { userId, dateKey, appointmentId } = entry;
        currentIds.add(appointmentId);

        if (bookingUnsubscribes[appointmentId]) return;

        const userBookingRef = ref(db, `Reservations/ReservationsByUser/${userId}/${dateKey}/${appointmentId}`);
        bookingUnsubscribes[appointmentId] = onValue(
          userBookingRef,
          (bookingSnap) => {
            const data = bookingSnap.val();
            if (!data) {
              delete bookingData[appointmentId];
              recompute();
              return;
            }

            const addOnsObj = data.addOns;
            let addOns: any[] = [];
            if (Array.isArray(addOnsObj)) {
              addOns = addOnsObj;
            } else if (addOnsObj && typeof addOnsObj === 'object') {
              addOns = Object.keys(addOnsObj).map((k) => addOnsObj[k]);
            }

            const servicesObj = data.services;
            let services: any[] = [];
            if (Array.isArray(servicesObj)) {
              services = servicesObj;
            } else if (servicesObj && typeof servicesObj === 'object') {
              services = Object.keys(servicesObj).map((k) => servicesObj[k]);
            }

            bookingData[appointmentId] = {
              appointmentId: data.appointmentId || appointmentId,
              branchName: data.branchName || '',
              branchAddress: data.branchAddress || '',
              status: data.status || 'pending',
              isPaid: data.isPaid !== undefined ? data.isPaid : false,
              timeSlot: data.timeSlot || { appointmentDate: '', time: '', estCompletion: undefined },
              vehicleDetails: data.vehicleDetails || { vehicleName: '', plateNumber: '', classification: '' },
              amountDue: data.amountDue || 0,
              key: appointmentId,
              dateKey,
              cancelledAt: data.cancelledAt || undefined,
              completedAt: data.completedAt || undefined,
              addOns,
              services,
              paymentMethod: data.paymentMethod || '',
              mayaPaymentId: data.mayaPaymentId || undefined,
              note: data.note || '',
              userId,
            };
            recompute();
          },
          (error) => {
            logError('AppointmentsList.fetchPendingBookingById', error, { context: 'Error fetching pending booking' });
          }
        );
      });

      // Stop listening to entries that dropped off pendingBookings (accepted/cancelled/expired elsewhere)
      Object.keys(bookingUnsubscribes).forEach((id) => {
        if (!currentIds.has(id)) {
          bookingUnsubscribes[id]();
          delete bookingUnsubscribes[id];
          delete bookingData[id];
        }
      });

      recompute();
    });

    return () => {
      unsubscribeIndex();
      Object.values(bookingUnsubscribes).forEach((unsub) => unsub());
    };
  }, [branchId, activeTab, searchQuery, refreshKey]);

  // Fetches bay availability from Firebase, checking for conflicts with ongoing appointments
  const fetchBayAvailability = async (appointmentDate: string, appointmentTime: string) => {
    if (!branchId) return;

    setLoadingBays(true);
    try {
      // Getting all ongoing appointments for this branch to check bay conflicts
      const bookingsRef = ref(db, `Reservations/ReservationsByBranch/${branchId}`);
      const snapshot = await get(bookingsRef);

      const occupiedBays = new Set<number>();
      const appointmentDateTime = parseAppointmentDateTime(appointmentDate, appointmentTime);

      // Checking all ongoing appointments for bay conflicts
      snapshot.forEach((dateSnap) => {
        dateSnap.forEach((bookingSnap) => {
          const data = bookingSnap.val();
          if (data && data.status === 'ongoing' && data.bayNumber) {
            // Checking for time overlap between existing and new appointment
            const existingDateTime = parseAppointmentDateTime(
              data.timeSlot?.appointmentDate || '',
              data.timeSlot?.time || ''
            );
            // Converting estCompletion minutes to milliseconds for time calculation
            const estCompletionMinutes = parseFloat(String(data.timeSlot?.estCompletion || '0').replace(/[^\d.]/g, '')) || 0;
            const existingEndTime = new Date(existingDateTime.getTime() + estCompletionMinutes * 60 * 1000);

            // Marking bay as unavailable if appointments overlap
            if (
              appointmentDateTime < existingEndTime &&
              appointmentDateTime >= existingDateTime
            ) {
              occupiedBays.add(data.bayNumber);
            }
          }
        });
      });

      // Also checking BayOccupancy records for real-time status
      const bayOccupancyRef = ref(db, `Branches/${branchId}/BayOccupancy`);
      const occupancySnapshot = await get(bayOccupancyRef);
      
      if (occupancySnapshot.exists()) {
        occupancySnapshot.forEach((dateSnap) => {
          dateSnap.forEach((occupancySnap) => {
            const occupancy = occupancySnap.val();
            if (occupancy && occupancy.status === 'ongoing' && occupancy.bayNumber) {
              // Checking if occupancy overlaps
              if (occupancy.estimatedEndTime) {
                // Parsing as local time (stored without timezone)
                const endTime = parseLocalISOString(occupancy.estimatedEndTime);
                if (appointmentDateTime < endTime) {
                  occupiedBays.add(occupancy.bayNumber);
                }
              }
            }
          });
        });
      }

      // Fetching all bays from database
      const baysRef = ref(db, `Branches/${branchId}/Bays`);
      const baysSnapshot = await get(baysRef);
      const bayList: Bay[] = [];

      if (baysSnapshot.exists()) {
        // Processing all bays from database
        baysSnapshot.forEach((baySnap) => {
          const bayNumber = parseInt(baySnap.key || '0', 10);
          if (bayNumber > 0) {
            const bayData = baySnap.val();
            let bayStatus: 'available' | 'unavailable' = 'available';

            // Admin-set unavailability (maintenance OR manually toggled off with no active booking)
            const adminBlocked =
              bayData.status === 'maintenance' ||
              (bayData.status === 'unavailable' && !bayData.currentAppointmentId);
            if (adminBlocked || occupiedBays.has(bayNumber)) {
              bayStatus = 'unavailable';
            }

            bayList.push({ number: bayNumber, status: bayStatus });
          }
        });

        // Sorting bays by number
        bayList.sort((a, b) => a.number - b.number);
      }

      // Setting empty list if no bays exist in database
      setBays(bayList);
    } catch (error) {
      logError('AppointmentsList.fetchBayAvailability', error, { context: 'Error fetching bay availability' });
      // Attempting to get list of bays from database without conflict checking
      try {
        const baysRef = ref(db, `Branches/${branchId}/Bays`);
        const baysSnapshot = await get(baysRef);
        const bayList: Bay[] = [];

        if (baysSnapshot.exists()) {
          const baysData = baysSnapshot.val();
          
          // Handle array format: [null, {status: "available"}, {status: "unavailable"}, ...]
          if (Array.isArray(baysData)) {
            baysData.forEach((bay: any, index: number) => {
              if (bay && bay !== null) {
                const bayNumber = bay.id || index;
                const adminBlocked = bay.status === 'maintenance' ||
                  (bay.status === 'unavailable' && !bay.currentAppointmentId);
                const bayStatus: 'available' | 'unavailable' = adminBlocked ? 'unavailable' : 'available';
                bayList.push({ number: bayNumber, status: bayStatus });
              }
            });
          } else if (typeof baysData === 'object' && baysData !== null) {
            // Handle object format: { "1": {status: "available"}, "2": {status: "unavailable"}, ... }
            baysSnapshot.forEach((baySnap) => {
              const bayNumber = parseInt(baySnap.key || '0', 10);
              if (bayNumber > 0) {
                const bayData = baySnap.val();
                const adminBlocked = bayData.status === 'maintenance' ||
                  (bayData.status === 'unavailable' && !bayData.currentAppointmentId);
                const bayStatus: 'available' | 'unavailable' = adminBlocked ? 'unavailable' : 'available';
                bayList.push({ number: bayNumber, status: bayStatus });
              }
            });
          }
          
          bayList.sort((a, b) => a.number - b.number);
        }
        setBays(bayList);
      } catch (fallbackError) {
        logError('AppointmentsList.fetchBayAvailabilityFallback', fallbackError, { context: 'Error in fallback bay fetch' });
        // Setting empty list if fallback also fails
        setBays([]);
      }
    } finally {
      setLoadingBays(false);
    }
  };

  const isSameDay = (dateString: string) => {
  const [month, day, year] = dateString.split('-').map(Number);

  const bookingDate = new Date(year, month - 1, day);
  const today = new Date();

  return (
    bookingDate.getFullYear() === today.getFullYear() &&
    bookingDate.getMonth() === today.getMonth() &&
    bookingDate.getDate() === today.getDate()
  );
};

  const handleAccept = async (booking: Booking) => {
    if (!branchId) return;

    try {
      // Validating that services/addons/time slots are still available
      const servicesRef = ref(db, `Branches/${branchId}/Services`);
      const addonsRef = ref(db, `Branches/${branchId}/AddOns`);
      const timeSlotsRef = ref(db, `Branches/${branchId}/TimeSlots`);

      const [servicesSnapshot, addonsSnapshot, timeSlotsSnapshot] = await Promise.all([
        get(servicesRef),
        get(addonsRef),
        get(timeSlotsRef),
      ]);

      // Checking services availability
      if (booking.services && Array.isArray(booking.services)) {
        const unavailableServices: string[] = [];
        booking.services.forEach((service: any) => {
          if (servicesSnapshot.exists()) {
            servicesSnapshot.forEach((serviceSnap) => {
              if (serviceSnap.key === service.name || serviceSnap.val().name === service.name) {
                const serviceData = serviceSnap.val();
                if (serviceData.isAvailable === false) {
                  unavailableServices.push(service.name || serviceData.name);
                }
              }
            });
          }
        });
        if (unavailableServices.length > 0) {
          alert(
            'Service Unavailable',
            `The following services are no longer available: ${unavailableServices.join(', ')}. Please inform the customer.`
          );
          return;
        }
      }

      // Check addons availability
      if (booking.addOns && Array.isArray(booking.addOns)) {
        const unavailableAddons: string[] = [];
        booking.addOns.forEach((addon: any) => {
          if (addonsSnapshot.exists()) {
            addonsSnapshot.forEach((addonSnap) => {
              if (addonSnap.key === addon.name || addonSnap.val().name === addon.name) {
                const addonData = addonSnap.val();
                if (addonData.isAvailable === false) {
                  unavailableAddons.push(addon.name || addonData.name);
                }
              }
            });
          }
        });
        if (unavailableAddons.length > 0) {
          alert(
            'Add-on Unavailable',
            `The following add-ons are no longer available: ${unavailableAddons.join(', ')}. Please inform the customer.`
          );
          return;
        }
      }

      // Checking time slot availability — only block if admin explicitly set it to unavailable
      if (booking.timeSlot && booking.timeSlot.time) {
        let timeSlotBlockedByAdmin = false;
        if (timeSlotsSnapshot.exists()) {
          const timeSlotsData = timeSlotsSnapshot.val();
          const slots: any[] = Array.isArray(timeSlotsData)
            ? timeSlotsData
            : Object.values(timeSlotsData);
          const matchingSlot = slots.find(
            (slot: any) => slot && slot.time === booking.timeSlot.time
          );
          // Only block if the slot is explicitly marked unavailable by admin
          // (not because of a booking — bookings no longer change slot status)
          if (matchingSlot && matchingSlot.status === 'unavailable') {
            timeSlotBlockedByAdmin = true;
          }
        }
        if (timeSlotBlockedByAdmin) {
          openTimeSlotSheet(booking.timeSlot.time);
          return;
        }
      }

          // Determine if appointment is today
      const shouldStartImmediately = isSameDay(booking.timeSlot.appointmentDate);

    // Set booking status based on date
      const updatedBooking: Booking = {
        ...booking,
        status: shouldStartImmediately ? 'ongoing' : 'accepted',
      };

      setBookingToAccept(updatedBooking);
      setSelectedBay(null);
      // Fetching real-time bay availability before showing modal
      await fetchBayAvailability(booking.timeSlot.appointmentDate, booking.timeSlot.time);
      setIsSelectBayModalVisible(true);
    } catch (error) {
      logError('AppointmentsList.validateBookingAvailability', error, { context: 'Error validating booking availability' });
      alert('Error', 'Failed to validate booking availability. Please try again.');
    }
  };

  // Confirmed -> Ongoing is fully automatic (client decision: a manual "Start Wash" button was
  // extra friction for supervisors mid-shift) - this is the only mechanism, triggered by the
  // scheduled appointment time itself having arrived. It only runs when this screen loads/the
  // branch resolves, not on a server-side timer, so an accepted booking sits in Confirmed until
  // the next time a supervisor opens this screen after its scheduled time - acceptable given the
  // client's own explicit preference for zero extra taps over split-second precision.
  //
  // Previously this checked only the booking's *date*, not its time, so it flipped every
  // accepted booking dated today straight to "ongoing" the instant this screen loaded -
  // including ones scheduled hours in the future. It also only ever wrote to
  // ReservationsByBranch, never ReservationsByUser, so a customer's own view of their booking
  // never reflected the change at all.
  const autoStartTodayBookings = async (branchId: string) => {
    try {
      const bookingsRef = ref(db, `Reservations/ReservationsByBranch/${branchId}`);
      const snapshot = await get(bookingsRef);

      if (!snapshot.exists()) return;

      const now = Date.now();
      const tasks: Promise<void>[] = [];

      snapshot.forEach((dateSnap) => {
        const dateKey = dateSnap.key;

        dateSnap.forEach((bookingSnap) => {
          const booking = bookingSnap.val();
          if (!booking || booking.status !== 'accepted') return false;

          const appointmentDateTime = parseAppointmentDateTime(
            booking.timeSlot?.appointmentDate,
            booking.timeSlot?.time
          );
          if (now < appointmentDateTime.getTime()) return false;

          const startedAtTimestamp = toLocalISOString(new Date());
          const updates: Record<string, any> = {
            [`Reservations/ReservationsByBranch/${branchId}/${dateKey}/${bookingSnap.key}/status`]: 'ongoing',
            [`Reservations/ReservationsByBranch/${branchId}/${dateKey}/${bookingSnap.key}/startedAt`]: startedAtTimestamp,
          };

          const userId = booking.userId || '';
          if (userId) {
            const userBookingPath = `Reservations/ReservationsByUser/${userId}/${dateKey}/${bookingSnap.key}`;
            updates[`${userBookingPath}/status`] = 'ongoing';
            updates[`${userBookingPath}/startedAt`] = startedAtTimestamp;

            // This fires purely because the clock reached the scheduled time - not because a
            // supervisor confirmed the vehicle showed up - so the copy can't claim the wash
            // itself has started, only that the appointment time has.
            const startedNotification = {
              title: 'Your Appointment Time Has Arrived',
              body: `Your scheduled time at ${booking.branchName || 'the branch'} has arrived. We'll have your bay ready shortly!`,
              appointmentId: booking.appointmentId,
              date: booking.timeSlot?.appointmentDate,
              type: 'ongoing',
              read: false,
              createdAt: startedAtTimestamp,
            };
            const branchNotifKey = push(ref(db, `Notifications/ByBranch/${branchId}/userNotifications/${userId}`)).key;
            const userNotifKey = push(ref(db, `Notifications/ByUser/${userId}`)).key;
            updates[`Notifications/ByBranch/${branchId}/userNotifications/${userId}/${branchNotifKey}`] = startedNotification;
            updates[`Notifications/ByUser/${userId}/${userNotifKey}`] = startedNotification;
          }

          tasks.push(update(ref(db), updates));
          return false;
        });
        return false;
      });

      await Promise.all(tasks);
    } catch (error) {
      logError('AppointmentsList.autoStartAcceptedBookings', error, { context: 'Auto start booking check failed' });
    }
  };

  // The primary, precise Confirmed -> Ongoing trigger: a supervisor taps this the moment the
  // vehicle actually shows up (including early arrivals the scheduled-time-only autoStartTodayBookings/
  // functions/src/index.ts#autoStartAcceptedBookings fallback wouldn't catch until the slot's own
  // time arrived).
  const handleStartWash = async (booking: Booking) => {
    if (!branchId) return;
    if (!canRunAdminMutation('start-wash')) return;

    try {
      const startedAtTimestamp = toLocalISOString(new Date());
      const updates: Record<string, any> = {
        [`Reservations/ReservationsByBranch/${branchId}/${booking.dateKey}/${booking.key}/status`]: 'ongoing',
        [`Reservations/ReservationsByBranch/${branchId}/${booking.dateKey}/${booking.key}/startedAt`]: startedAtTimestamp,
      };

      const userId = booking.userId || '';
      if (userId) {
        const userBookingPath = `Reservations/ReservationsByUser/${userId}/${booking.dateKey}/${booking.key}`;
        updates[`${userBookingPath}/status`] = 'ongoing';
        updates[`${userBookingPath}/startedAt`] = startedAtTimestamp;

        const startedNotification = {
          title: 'Your Wash Has Started',
          body: `We've started washing your vehicle at ${booking.branchName || 'the branch'}.`,
          appointmentId: booking.appointmentId,
          date: booking.timeSlot?.appointmentDate,
          type: 'ongoing',
          read: false,
          createdAt: startedAtTimestamp,
        };
        const branchNotifKey = push(ref(db, `Notifications/ByBranch/${branchId}/userNotifications/${userId}`)).key;
        const userNotifKey = push(ref(db, `Notifications/ByUser/${userId}`)).key;
        updates[`Notifications/ByBranch/${branchId}/userNotifications/${userId}/${branchNotifKey}`] = startedNotification;
        updates[`Notifications/ByUser/${userId}/${userNotifKey}`] = startedNotification;
      }

      await update(ref(db), updates);
    } catch (error) {
      logError('AppointmentsList.handleStartWash', error, { context: 'Error starting wash' });
      alert('Error', 'Failed to start wash. Please try again.');
    }
  };

  const handleBaySelect = (bayNumber: number) => {
    setSelectedBay(bayNumber);
  };

  const handleFinishBaySelection = async () => {
    if (!selectedBay || !bookingToAccept || !branchId) return;
    if (!canRunAdminMutation('accept-booking')) return;

    const adminUserId = auth.currentUser?.uid;
    if (!adminUserId) {
      alert('Error', 'Admin user not found');
      return;
    }

    try {
      // Checking for conflicts one more time before assigning
      const conflictCheck = await checkBayConflict(selectedBay, bookingToAccept);
      if (conflictCheck.hasConflict) {
        alert(
          'Bay Unavailable',
          conflictCheck.reason || 'This bay is no longer available. Please select another bay.'
        );
        // Refreshing bay availability
        await fetchBayAvailability(
          bookingToAccept.timeSlot.appointmentDate,
          bookingToAccept.timeSlot.time
        );
        return;
      }

      const acceptedAt = toLocalISOString(new Date());
      // Parsing estCompletion: value represents minutes (converted from totalEstimatedTime in booking flow)
      const estCompletionStr = (bookingToAccept.timeSlot as any)?.estCompletion || '0';
      const estCompletionMinutes = typeof estCompletionStr === 'number'
        ? estCompletionStr
        : parseFloat(String(estCompletionStr).replace(/[^\d.]/g, '')) || 0;

      const appointmentDateTime = parseAppointmentDateTime(
        bookingToAccept.timeSlot.appointmentDate,
        bookingToAccept.timeSlot.time
      );

      // Calculating end time by adding estimated completion minutes (converting minutes to milliseconds)
      const estimatedEndTime = new Date(appointmentDateTime.getTime() + estCompletionMinutes * 60 * 1000);

      // Fetching full booking from ReservationsByUser to write to ReservationsByBranch
      const userId = bookingToAccept.userId || '';
      let customerName = 'Customer';
      let fullBookingData: any = null;

      if (userId) {
        const userBookingRef = ref(
          db,
          `Reservations/ReservationsByUser/${userId}/${bookingToAccept.dateKey}/${bookingToAccept.key}`
        );
        const userBookingSnap = await get(userBookingRef);
        fullBookingData = userBookingSnap.val();

        // Fetching customer name
        try {
          const userInfoSnapshot = await get(ref(db, `users/${userId}`));
          if (userInfoSnapshot.exists()) {
            const userInfo = userInfoSnapshot.val();
            customerName = `${userInfo.firstName || ''} ${userInfo.lastName || ''}`.trim() || 'Customer';
          }
        } catch (error) {
          logError('AppointmentsList.fetchCustomerName', error, { context: 'Error fetching customer name' });
        }
      }

      const startTimeValue = toLocalISOString(appointmentDateTime);
      const estimatedEndTimeValue = toLocalISOString(estimatedEndTime);
      const bayLastUpdated = toLocalISOString(new Date());

      // Single multi-path update so a dropped connection can't leave ReservationsByBranch,
      // ReservationsByUser, Bays, and BayOccupancy disagreeing with each other.
      const updates: Record<string, any> = {
        [`Reservations/ReservationsByBranch/${branchId}/${bookingToAccept.dateKey}/${bookingToAccept.key}`]: {
          ...(fullBookingData || {}),
          status: 'accepted',
          isPaid: false,
          bayNumber: selectedBay,
          acceptedAt,
          assignedBy: adminUserId,
          userId,
        },
        [`Notifications/ByBranch/${branchId}/pendingBookings/${bookingToAccept.appointmentId}`]: null,
        [`Branches/${branchId}/Bays/${selectedBay}/currentAppointmentId`]: bookingToAccept.appointmentId,
        [`Branches/${branchId}/Bays/${selectedBay}/occupiedUntil`]: estimatedEndTimeValue,
        [`Branches/${branchId}/Bays/${selectedBay}/lastUpdated`]: bayLastUpdated,
        [`Branches/${branchId}/BayOccupancy/${bookingToAccept.dateKey}/${bookingToAccept.appointmentId}`]: {
          bayNumber: selectedBay,
          appointmentId: bookingToAccept.appointmentId,
          // Appointment times stored as local time values (no UTC conversion)
          startTime: startTimeValue,
          estimatedEndTime: estimatedEndTimeValue,
          status: 'ongoing',
          assignedBy: adminUserId,
          acceptedAt,
        },
      };

      if (userId) {
        const userBookingPath = `Reservations/ReservationsByUser/${userId}/${bookingToAccept.dateKey}/${bookingToAccept.key}`;
        updates[`${userBookingPath}/status`] = 'accepted';
        updates[`${userBookingPath}/isPaid`] = false;
        updates[`${userBookingPath}/bayNumber`] = selectedBay;
        updates[`${userBookingPath}/acceptedAt`] = acceptedAt;
        updates[`${userBookingPath}/assignedBy`] = adminUserId;

        // Sending notification to customer in both branch and user channels, folded into
        // this same multi-path update for atomicity
        const acceptedNotification = {
          title: 'Booking Confirmed',
          body: `Your appointment (${bookingToAccept.appointmentId}) has been confirmed. Bay ${selectedBay} assigned.`,
          appointmentId: bookingToAccept.appointmentId,
          date: bookingToAccept.timeSlot.appointmentDate,
          type: 'accepted',
          read: false,
          createdAt: acceptedAt,
        };
        const branchNotifKey = push(ref(db, `Notifications/ByBranch/${branchId}/userNotifications/${userId}`)).key;
        const userNotifKey = push(ref(db, `Notifications/ByUser/${userId}`)).key;
        updates[`Notifications/ByBranch/${branchId}/userNotifications/${userId}/${branchNotifKey}`] = acceptedNotification;
        updates[`Notifications/ByUser/${userId}/${userNotifKey}`] = acceptedNotification;
      }

      await update(ref(db), updates);

      // Time slot status is admin-managed only — not modified by bookings

      // Routine confirmation: a short self-dismissing toast, not a sheet that needs a tap
      showToast(`Appointment accepted and assigned to Bay ${selectedBay}`);
      handleCloseBayModal();
    } catch (error) {
      logError('AppointmentsList.handleAcceptAppointment', error, { context: 'Error accepting appointment' });
      alert('Error', 'Failed to accept appointment. Please try again.');
    }
  };

  // Checks if bay has conflicts with existing appointments
  const checkBayConflict = async (bayNumber: number, booking: Booking) => {
    if (!branchId) return { hasConflict: false };

    try {
      // Checking if bay is manually set to maintenance (admin-only block)
      const bayRef = ref(db, `Branches/${branchId}/Bays/${bayNumber}`);
      const baySnapshot = await get(bayRef);
      if (baySnapshot.exists()) {
        const bayData = baySnapshot.val();
        if (bayData.status === 'maintenance') {
          return { hasConflict: true, reason: 'Bay is under maintenance' };
        }
        // Also check admin-set unavailable (manual toggle from Services page)
        if (bayData.status === 'unavailable' && !bayData.currentAppointmentId) {
          return { hasConflict: true, reason: 'Bay is set as unavailable' };
        }
      }

      // Checking for overlapping appointments
      const appointmentDateTime = parseAppointmentDateTime(
        booking.timeSlot.appointmentDate,
        booking.timeSlot.time
      );
      // Converting estCompletion from minutes to milliseconds
      const estCompletionMinutes = parseFloat(String((booking.timeSlot as any)?.estCompletion || '0').replace(/[^\d.]/g, '')) || 0;
      const appointmentEndTime = new Date(appointmentDateTime.getTime() + estCompletionMinutes * 60 * 1000);

      const bookingsRef = ref(db, `Reservations/ReservationsByBranch/${branchId}`);
      const snapshot = await get(bookingsRef);

      let hasConflict = false;
      snapshot.forEach((dateSnap) => {
        dateSnap.forEach((bookingSnap) => {
          const data = bookingSnap.val();
          if (
            data &&
            data.status === 'ongoing' &&
            data.bayNumber === bayNumber &&
            data.appointmentId !== booking.appointmentId
          ) {
            const existingDateTime = parseAppointmentDateTime(
              data.timeSlot?.appointmentDate || '',
              data.timeSlot?.time || ''
            );
            const existingEstCompletion = parseInt(data.timeSlot?.estCompletion || '0', 10);
            const existingEndTime = new Date(
              existingDateTime.getTime() + existingEstCompletion * 60000
            );

            // Checking for time overlap
            if (
              (appointmentDateTime >= existingDateTime && appointmentDateTime < existingEndTime) ||
              (appointmentEndTime > existingDateTime && appointmentEndTime <= existingEndTime) ||
              (appointmentDateTime <= existingDateTime && appointmentEndTime >= existingEndTime)
            ) {
              hasConflict = true;
            }
          }
        });
      });

      return { hasConflict, reason: hasConflict ? 'Bay is already assigned to another appointment at this time' : undefined };
    } catch (error) {
      logError('AppointmentsList.handleConfirmBaySelection', error, { context: 'Error checking bay conflict' });
      return { hasConflict: false };
    }
  };

  const handleCloseBayModal = () => {
    setIsSelectBayModalVisible(false);
    setBookingToAccept(null);
    setSelectedBay(null);
  };


  const handleComplete = (booking: Booking) => {
    setBookingToComplete(booking);
    setCompleteModalVisible(true);
  };

  const handleCompleteModalClose = () => {
    setCompleteModalVisible(false);
    setBookingToComplete(null);
  };

  const handleCompleteConfirm = async () => {
    if (!bookingToComplete || !branchId) return;
    if (!canRunAdminMutation('complete-booking')) return;

    try {
      // Getting bay number before updating status
      const branchBookingRef = ref(
        db,
        `Reservations/ReservationsByBranch/${branchId}/${bookingToComplete.dateKey}/${bookingToComplete.key}`
      );
      const bookingSnapshot = await get(branchBookingRef);
      let bayNumber = bookingSnapshot.val()?.bayNumber;

      // Trying to get bayNumber from bayOccupancy if not found in booking
      if (!bayNumber) {
        const bayOccupancyRef = ref(
          db,
          `Branches/${branchId}/BayOccupancy/${bookingToComplete.dateKey}/${bookingToComplete.appointmentId}`
        );
        const occupancySnapshot = await get(bayOccupancyRef);
        if (occupancySnapshot.exists()) {
          bayNumber = occupancySnapshot.val()?.bayNumber;
        }
      }

      const completedAtTimestamp = toLocalISOString(new Date());

      // Single multi-path update so a dropped connection can't leave ReservationsByBranch,
      // ReservationsByUser, Bays, and BayOccupancy disagreeing with each other.
      const updates: Record<string, any> = {
        [`Reservations/ReservationsByBranch/${branchId}/${bookingToComplete.dateKey}/${bookingToComplete.key}/status`]: 'completed',
        [`Reservations/ReservationsByBranch/${branchId}/${bookingToComplete.dateKey}/${bookingToComplete.key}/completedAt`]: completedAtTimestamp,
      };

      const userId = bookingToComplete.userId || '';
      if (userId) {
        const userBookingPath = `Reservations/ReservationsByUser/${userId}/${bookingToComplete.dateKey}/${bookingToComplete.key}`;
        updates[`${userBookingPath}/status`] = 'completed';
        updates[`${userBookingPath}/completedAt`] = completedAtTimestamp;

        // Sending notification to customer in both branch and user channels, folded into
        // this same multi-path update for atomicity
        const completedNotification = {
          title: 'Car Wash Complete!',
          body: `Your vehicle is clean and ready. Appointment ${bookingToComplete.appointmentId} has been completed.`,
          appointmentId: bookingToComplete.appointmentId,
          date: bookingToComplete.timeSlot.appointmentDate,
          type: 'completed',
          read: false,
          createdAt: completedAtTimestamp,
        };
        const branchNotifKey = push(ref(db, `Notifications/ByBranch/${branchId}/userNotifications/${userId}`)).key;
        const userNotifKey = push(ref(db, `Notifications/ByUser/${userId}`)).key;
        updates[`Notifications/ByBranch/${branchId}/userNotifications/${userId}/${branchNotifKey}`] = completedNotification;
        updates[`Notifications/ByUser/${userId}/${userNotifKey}`] = completedNotification;
      }

      if (bayNumber) {
        updates[`Branches/${branchId}/Bays/${bayNumber}/currentAppointmentId`] = null;
        updates[`Branches/${branchId}/Bays/${bayNumber}/occupiedUntil`] = null;
        updates[`Branches/${branchId}/Bays/${bayNumber}/lastUpdated`] = completedAtTimestamp;

        const bayOccupancyRef = ref(
          db,
          `Branches/${branchId}/BayOccupancy/${bookingToComplete.dateKey}/${bookingToComplete.appointmentId}`
        );
        const occupancySnapshot = await get(bayOccupancyRef);
        if (occupancySnapshot.exists()) {
          updates[`Branches/${branchId}/BayOccupancy/${bookingToComplete.dateKey}/${bookingToComplete.appointmentId}/status`] = 'completed';
          updates[`Branches/${branchId}/BayOccupancy/${bookingToComplete.dateKey}/${bookingToComplete.appointmentId}/completedAt`] = completedAtTimestamp;
        }
      }

      await update(ref(db), updates);

      // Calendar is a reporting mirror, not transactionally critical — kept as a secondary,
      // best-effort write after the atomic update above.
      await updateCalendarEntry(branchId, bookingToComplete, 'completed', bayNumber, completedAtTimestamp);

      // Time slot status is admin-managed only — not modified by bookings

      showToast('Appointment marked as completed');
      handleCompleteModalClose();
    } catch (error) {
      logError('AppointmentsList.handleCompleteAppointment', error, { context: 'Error completing appointment' });
      alert('Error', 'Failed to complete appointment');
    }
  };

  const handleCancel = (booking: Booking) => {
    setBookingToCancel(booking);
    setSelectedCancelReason(null);
    setCancelModalVisible(true);
  };

  const handleCancelModalClose = () => {
    setCancelModalVisible(false);
    setSelectedCancelReason(null);
    setBookingToCancel(null);
  };

  const handleFinishCancel = async () => {
    if (!bookingToCancel || !selectedCancelReason || !branchId) return;
    if (cancelInFlight.current) return;
    if (!canRunAdminMutation('cancel-booking')) return;

    cancelInFlight.current = true;
    setIsCancelling(true);
    try {
      // Getting bay number before updating status (only exists if booking was already in ReservationsByBranch)
      const branchBookingRef = ref(
        db,
        `Reservations/ReservationsByBranch/${branchId}/${bookingToCancel.dateKey}/${bookingToCancel.key}`
      );
      const bookingSnapshot = await get(branchBookingRef);
      const branchBookingData = bookingSnapshot.val();
      const bayNumber = branchBookingData?.bayNumber;
      const wasPending = !bookingSnapshot.exists();
      const wasOngoing = branchBookingData?.status === 'ongoing';

      const cancelledAtTimestamp = toLocalISOString(new Date());
      const refundEligible = REFUND_ELIGIBLE_REASONS.has(selectedCancelReason);

      const userId = bookingToCancel.userId || '';
      let userBookingData: any = null;
      if (userId) {
        const userBookingSnap = await get(
          ref(db, `Reservations/ReservationsByUser/${userId}/${bookingToCancel.dateKey}/${bookingToCancel.key}`)
        );
        userBookingData = userBookingSnap.val();
      }

      let bayOccupancyExists = false;
      if (bayNumber && wasOngoing) {
        const occupancySnapshot = await get(
          ref(db, `Branches/${branchId}/BayOccupancy/${bookingToCancel.dateKey}/${bookingToCancel.appointmentId}`)
        );
        bayOccupancyExists = occupancySnapshot.exists();
      }

      // Single multi-path update so a dropped connection can't leave ReservationsByBranch,
      // ReservationsByUser, Bays, and BayOccupancy disagreeing with each other.
      const updates: Record<string, any> = {};
      const branchBookingPath = `Reservations/ReservationsByBranch/${branchId}/${bookingToCancel.dateKey}/${bookingToCancel.key}`;

      if (wasPending && userBookingData) {
        // Booking was never accepted, so ReservationsByBranch has no record yet — write the full
        // cancelled record now (mirrors the previous set() behavior for this case).
        updates[branchBookingPath] = {
          ...userBookingData,
          status: 'cancelled',
          cancelReason: selectedCancelReason,
          cancelledAt: cancelledAtTimestamp,
          cancelledBy: 'admin',
          refundEligible,
          userId,
        };
      } else {
        updates[`${branchBookingPath}/status`] = 'cancelled';
        updates[`${branchBookingPath}/cancelReason`] = selectedCancelReason;
        updates[`${branchBookingPath}/cancelledAt`] = cancelledAtTimestamp;
        updates[`${branchBookingPath}/cancelledBy`] = 'admin';
        updates[`${branchBookingPath}/refundEligible`] = refundEligible;
      }

      if (userId) {
        const userBookingPath = `Reservations/ReservationsByUser/${userId}/${bookingToCancel.dateKey}/${bookingToCancel.key}`;
        updates[`${userBookingPath}/status`] = 'cancelled';
        updates[`${userBookingPath}/cancelReason`] = selectedCancelReason;
        updates[`${userBookingPath}/cancelledAt`] = cancelledAtTimestamp;
        updates[`${userBookingPath}/cancelledBy`] = 'admin';
        updates[`${userBookingPath}/refundEligible`] = refundEligible;

        // Sending notification to customer in both branch and user channels, folded into
        // this same multi-path update for atomicity
        const cancelledNotification = {
          title: 'Booking Cancelled',
          body: `Your appointment (${bookingToCancel.appointmentId}) was cancelled. Reason: ${selectedCancelReason}.`,
          appointmentId: bookingToCancel.appointmentId,
          date: bookingToCancel.timeSlot.appointmentDate,
          type: 'cancelled',
          read: false,
          createdAt: cancelledAtTimestamp,
        };
        const branchNotifKey = push(ref(db, `Notifications/ByBranch/${branchId}/userNotifications/${userId}`)).key;
        const userNotifKey = push(ref(db, `Notifications/ByUser/${userId}`)).key;
        updates[`Notifications/ByBranch/${branchId}/userNotifications/${userId}/${branchNotifKey}`] = cancelledNotification;
        updates[`Notifications/ByUser/${userId}/${userNotifKey}`] = cancelledNotification;
      }

      // Remove from pending bookings notification queue if it was a pending booking
      if (wasPending) {
        updates[`Notifications/ByBranch/${branchId}/pendingBookings/${bookingToCancel.appointmentId}`] = null;
      }

      // Releasing bay occupancy without changing admin-set status
      if (bayNumber && wasOngoing) {
        updates[`Branches/${branchId}/Bays/${bayNumber}/currentAppointmentId`] = null;
        updates[`Branches/${branchId}/Bays/${bayNumber}/occupiedUntil`] = null;
        updates[`Branches/${branchId}/Bays/${bayNumber}/lastUpdated`] = cancelledAtTimestamp;

        if (bayOccupancyExists) {
          updates[`Branches/${branchId}/BayOccupancy/${bookingToCancel.dateKey}/${bookingToCancel.appointmentId}/status`] = 'cancelled';
          updates[`Branches/${branchId}/BayOccupancy/${bookingToCancel.dateKey}/${bookingToCancel.appointmentId}/cancelledAt`] = cancelledAtTimestamp;
        }
      }

      await update(ref(db), updates);

      // Calendar is a reporting mirror, not transactionally critical — kept as a secondary,
      // best-effort write after the atomic update above.
      await updateCalendarEntry(branchId, bookingToCancel, 'cancelled', bayNumber, cancelledAtTimestamp);

      // Time slot status is admin-managed only — not modified by bookings

      // Cancellation is already committed above regardless of what happens below - a refund
      // failure must never roll back the cancellation itself. The modal closes now rather than
      // after the refund call: that call can take several seconds (cold start plus two Maya
      // requests) and an open modal over an already-vanished booking invites a second tap.
      // isPaid flips to false the moment staff accept a booking, so on a confirmed or ongoing
      // booking it can't say whether the booking fee was paid, and a cancel from those tabs used
      // to skip the refund entirely. mayaPaymentId and paidAt are written by the payment webhook
      // and survive the accept. The server still checks the payment record before any money moves.
      const feePaid = (booking: any) => !!booking && (booking.isPaid === true || !!booking.mayaPaymentId || !!booking.paidAt);
      const wasPaid = feePaid(userBookingData) || feePaid(branchBookingData);
      const cancelledAppointmentId = bookingToCancel.appointmentId;
      handleCancelModalClose();
      // The cancellation itself is done, so release the guard here: the refund below runs on its
      // own and must not block cancelling a different booking in the meantime.
      cancelInFlight.current = false;
      setIsCancelling(false);

      let cancelOutcome = 'Appointment cancelled';
      let refundProblem: 'manual-source' | 'failed' | null = null;
      if (refundEligible && wasPaid) {
        try {
          await httpsCallable(getFunctions(), 'refundBookingFee')({
            appointmentId: cancelledAppointmentId,
          });
          cancelOutcome = 'Appointment cancelled and booking fee refunded';
        } catch (refundError) {
          // QR Ph and GCash payments cannot be reversed through Maya's API, so the server parks
          // them for a manual refund and answers failed-precondition "manual-refund-required".
          // That is an expected outcome, not a fault - keep it out of the error log.
          if (refundError instanceof Error && refundError.message === 'manual-refund-required') {
            logWarn('AppointmentsList.handleFinishCancel', 'Booking fee needs a manual refund', {
              appointmentId: cancelledAppointmentId,
            });
            refundProblem = 'manual-source';
          } else {
            logError('AppointmentsList.handleFinishCancel', refundError, { context: 'Refund failed' });
            refundProblem = 'failed';
          }
        }
      }

      if (refundProblem === 'manual-source') {
        // Supervisors have no Maya Business Manager access, only the owners do, so the next step
        // is telling them. Staff have something to do here, so this stays a sheet and waits for a tap.
        alert(
          'Refund needed',
          `Appointment cancelled. ${cancelledAppointmentId} was paid by QR Ph or GCash, which can't be refunded from the app. Please let the owners know so they can refund it through Maya.`
        );
      } else if (refundProblem === 'failed') {
        alert(
          'Refund needed',
          `Appointment cancelled, but the booking fee for ${cancelledAppointmentId} could not be refunded automatically. Please let the owners know so they can refund it through Maya.`
        );
      } else {
        showToast(cancelOutcome);
      }
    } catch (error) {
      logError('AppointmentsList.handleConfirmCancelAppointment', error, { context: 'Error cancelling appointment' });
      alert('Error', 'Failed to cancel appointment');
    } finally {
      cancelInFlight.current = false;
      setIsCancelling(false);
    }
  };

  // Marks an ongoing booking as a no-show/late arrival. Unlike handleFinishCancel, this never
  // triggers a refund — per policy, the ₱25 fee is only forfeited for customer-caused misses.
  const handleMarkNoShow = (booking: Booking) => {
    alert(
      'Mark as No-Show?',
      `This marks appointment ${booking.appointmentId} as a no-show/late arrival. The ${formatPeso(BOOKING_FEE)} booking fee will NOT be refunded, per policy.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Confirm No-Show', style: 'destructive', onPress: () => finishMarkNoShow(booking) },
      ]
    );
  };

  const finishMarkNoShow = async (booking: Booking) => {
    if (!branchId) return;
    if (!canRunAdminMutation('no-show-booking')) return;

    try {
      const noShowAtTimestamp = toLocalISOString(new Date());

      const branchBookingRef = ref(
        db,
        `Reservations/ReservationsByBranch/${branchId}/${booking.dateKey}/${booking.key}`
      );
      const bookingSnapshot = await get(branchBookingRef);
      const bayNumber = bookingSnapshot.val()?.bayNumber;

      let bayOccupancyExists = false;
      if (bayNumber) {
        const occupancySnapshot = await get(
          ref(db, `Branches/${branchId}/BayOccupancy/${booking.dateKey}/${booking.appointmentId}`)
        );
        bayOccupancyExists = occupancySnapshot.exists();
      }

      // Single multi-path update so a dropped connection can't leave ReservationsByBranch,
      // ReservationsByUser, Bays, and BayOccupancy disagreeing with each other.
      const branchBookingPath = `Reservations/ReservationsByBranch/${branchId}/${booking.dateKey}/${booking.key}`;
      const updates: Record<string, any> = {
        [`${branchBookingPath}/status`]: 'cancelled',
        [`${branchBookingPath}/cancelReason`]: 'No-Show',
        [`${branchBookingPath}/cancelledAt`]: noShowAtTimestamp,
        [`${branchBookingPath}/cancelledBy`]: 'admin',
        [`${branchBookingPath}/refundEligible`]: false,
        [`${branchBookingPath}/isNoShow`]: true,
      };

      const userId = booking.userId || '';
      if (userId) {
        const userBookingPath = `Reservations/ReservationsByUser/${userId}/${booking.dateKey}/${booking.key}`;
        updates[`${userBookingPath}/status`] = 'cancelled';
        updates[`${userBookingPath}/cancelReason`] = 'No-Show';
        updates[`${userBookingPath}/cancelledAt`] = noShowAtTimestamp;
        updates[`${userBookingPath}/cancelledBy`] = 'admin';
        updates[`${userBookingPath}/refundEligible`] = false;
        updates[`${userBookingPath}/isNoShow`] = true;

        const noShowNotification = {
          title: 'Booking Cancelled',
          body: `Your appointment (${booking.appointmentId}) was marked as a no-show and cancelled. The booking fee is non-refundable per policy.`,
          appointmentId: booking.appointmentId,
          date: booking.timeSlot.appointmentDate,
          type: 'cancelled',
          read: false,
          createdAt: noShowAtTimestamp,
        };
        const branchNotifKey = push(ref(db, `Notifications/ByBranch/${branchId}/userNotifications/${userId}`)).key;
        const userNotifKey = push(ref(db, `Notifications/ByUser/${userId}`)).key;
        updates[`Notifications/ByBranch/${branchId}/userNotifications/${userId}/${branchNotifKey}`] = noShowNotification;
        updates[`Notifications/ByUser/${userId}/${userNotifKey}`] = noShowNotification;
      }

      // Releasing bay occupancy without changing admin-set status
      if (bayNumber) {
        updates[`Branches/${branchId}/Bays/${bayNumber}/currentAppointmentId`] = null;
        updates[`Branches/${branchId}/Bays/${bayNumber}/occupiedUntil`] = null;
        updates[`Branches/${branchId}/Bays/${bayNumber}/lastUpdated`] = noShowAtTimestamp;

        if (bayOccupancyExists) {
          updates[`Branches/${branchId}/BayOccupancy/${booking.dateKey}/${booking.appointmentId}/status`] = 'cancelled';
          updates[`Branches/${branchId}/BayOccupancy/${booking.dateKey}/${booking.appointmentId}/cancelledAt`] = noShowAtTimestamp;
        }
      }

      await update(ref(db), updates);

      // Calendar is a reporting mirror, not transactionally critical — kept as a secondary,
      // best-effort write after the atomic update above.
      await updateCalendarEntry(branchId, booking, 'cancelled', bayNumber, noShowAtTimestamp);

      showToast('Appointment marked as no-show, booking fee not refunded');
    } catch (error) {
      logError('AppointmentsList.finishMarkNoShow', error, { context: 'Error marking no-show' });
      alert('Error', 'Failed to mark as no-show');
    }
  };

  const handleViewMore = async (booking: Booking) => {
    setSelectedBooking(booking);
    setShowDetailsModal(true);
    setCustomerPhone('');

    // Fetching customer name + contact number using stored userId
    try {
      const userId = booking.userId || '';
      if (userId) {
        const userInfoSnapshot = await get(ref(db, `users/${userId}`));
        if (userInfoSnapshot.exists()) {
          const userInfo = userInfoSnapshot.val();
          const firstName = userInfo.firstName || '';
          const lastName = userInfo.lastName || '';
          setCustomerName(`${firstName} ${lastName}`.trim() || 'Customer');
          // Not every account has added a phone number yet (older accounts predate this field,
          // or just haven't gotten to it) - modal falls back to "No contact number on file".
          if (userInfo.phone) {
            setCustomerPhone(`${userInfo.countryCode || '+63'} ${userInfo.phone}`);
          }
          return;
        }
      }
      setCustomerName('Customer');
    } catch (error) {
      logError('AppointmentsList.fetchCustomerNameByUserId', error, { context: 'Error fetching customer name' });
      setCustomerName('Customer');
    }
  };

  const handleCloseDetailsModal = () => {
    setShowDetailsModal(false);
    setSelectedBooking(null);
  };

  const renderAppointmentCard = (booking: Booking) => (
    <AppointmentCard
      key={`${booking.dateKey}-${booking.key}`}
      date={booking.timeSlot.appointmentDate}
      time={booking.timeSlot.time}
      vehicleName={booking.vehicleDetails.vehicleName}
      classification={booking.vehicleDetails.classification}
      amountDue={booking.amountDue}
      status={booking.status}
      isPaid={booking.isPaid}
      cancelledAt={booking.cancelledAt}
      completedAt={booking.completedAt}
      onAccept={() => handleAccept(booking)}
      onCancel={() => handleCancel(booking)}
      onComplete={() => handleComplete(booking)}
      onNoShow={() => handleMarkNoShow(booking)}
      onStartWash={() => handleStartWash(booking)}
      onViewMore={() => handleViewMore(booking)}
    />
  );

  // History groups Completed and Cancelled into labeled sections (mirroring the customer-side
  // Ongoing/History screen) since both are terminal, no-action states for staff - only the
  // label distinguishes them once merged into one tab.
  const historySections =
    activeTab === 'history'
      ? [
          { label: 'Completed', items: bookings.filter((b) => b.status === 'completed') },
          { label: 'Cancelled', items: bookings.filter((b) => b.status === 'cancelled') },
        ].filter((section) => section.items.length > 0)
      : null;

  if (loading) {
    return (
      <View className="flex-1">
        <ListSkeleton rowCount={6} />
      </View>
    );
  }

  return (
    <View className="flex-1" style={{ backgroundColor: 'transparent' }}>
      <PullToRefresh
        onRefresh={() => setRefreshKey((k) => k + 1)}
        showsVerticalScrollIndicator={false}
        bounces
        style={{ backgroundColor: 'transparent', flex: 1 }}
        className="pt-4"
        contentContainerStyle={
          bookings.length === 0
            ? { flexGrow: 1, paddingBottom: tabBarClearance, backgroundColor: 'transparent' }
            : { paddingBottom: tabBarClearance, backgroundColor: 'transparent' }
        }
      >
        {bookings.length > 0 ? (
          historySections ? (
            historySections.map((section) => (
              <View key={section.label}>
                <Text className="px-5 pb-2 text-[12px] font-bold text-[#999] uppercase tracking-wide">
                  {section.label}
                </Text>
                {section.items.map((booking) => renderAppointmentCard(booking))}
              </View>
            ))
          ) : (
            bookings.map((booking) => renderAppointmentCard(booking))
          )
        ) : (
          <View className="flex-1 justify-center items-center px-10">
            <Image
              source={require('../../../../assets/images/empty.png')}
              style={{ width: 160, height: 160 }}
              resizeMode="contain"
            />
            <Text className="text-[19px] font-bold text-[#1A1A1A] mt-4 mb-1.5 text-center">
              {{
                pending: 'No pending requests',
                confirmed: 'No confirmed bookings',
                ongoing: 'No ongoing washes',
                history: 'No history yet',
              }[activeTab]}
            </Text>
            <Text
              className="text-[13.5px] text-[#999] text-center leading-5"
              style={{ maxWidth: 280 }}
            >
              {searchQuery
                ? 'Try a different search term'
                : {
                    pending: 'New booking requests will show up here',
                    confirmed: 'Accepted bookings will appear here',
                    ongoing: 'Bookings in progress will appear here',
                    history: 'Completed and cancelled bookings will appear here',
                  }[activeTab]}
            </Text>
          </View>
        )}
      </PullToRefresh>

      {/* Cancel Reason Modal */}
      <CancelReasonModal
        visible={cancelModalVisible}
        selectedReason={selectedCancelReason}
        onReasonSelect={setSelectedCancelReason}
        onClose={handleCancelModalClose}
        onFinish={handleFinishCancel}
        submitting={isCancelling}
      />

      {/* Complete Confirmation Modal */}
      <CompleteConfirmationModal
        visible={completeModalVisible}
        onClose={handleCompleteModalClose}
        onConfirm={handleCompleteConfirm}
      />

      {/* Select Bay Modal */}
      <SelectBayModal
        visible={isSelectBayModalVisible}
        bays={bays}
        selectedBay={selectedBay}
        onClose={handleCloseBayModal}
        onBaySelect={handleBaySelect}
        onFinish={handleFinishBaySelection}
        loading={loadingBays}
      />

      {/* Appointment Details Modal */}
      {selectedBooking && (
        <AppointmentDetailsModal
          visible={showDetailsModal}
          branchName={selectedBooking.branchName}
          branchAddress={selectedBooking.branchAddress}
          branchImage={branchImageUrl ? { uri: branchImageUrl } : require('../../../../assets/images/samplebranch.png')}
          customerName={customerName}
          customerPhone={customerPhone}
          vehicleName={selectedBooking.vehicleDetails.vehicleName}
          plateNumber={selectedBooking.vehicleDetails.plateNumber}
          classification={selectedBooking.vehicleDetails.classification}
          date={selectedBooking.timeSlot.appointmentDate}
          time={selectedBooking.timeSlot.time}
          orderSummary={[
            ...(selectedBooking.services?.map((s) => ({
              label: (s?.name ?? 'Service') as string,
              price: `₱${s?.price ?? '0'}`,
            })) ?? []),
            ...(selectedBooking.addOns?.map((a) => ({
              label: (a?.name ?? 'Add-on') as string,
              price: `₱${a?.price ?? '0'}`,
            })) ?? []),
            { label: 'Booking Fee', price: formatPeso(BOOKING_FEE) },
          ]}
          amountDue={`₱${selectedBooking.amountDue.toFixed(2)}`}
          feeSplit={getFeeSplit(selectedBooking)}
          paymentMethod={selectedBooking.paymentMethod || ''}
          estimatedCompletion={
            selectedBooking.timeSlot.estCompletion != null
              ? String(selectedBooking.timeSlot.estCompletion)
              : undefined
          }
          note={selectedBooking.note}
          status={selectedBooking.status}
          isPaid={selectedBooking.isPaid}
          appointmentId={selectedBooking.appointmentId}
          paymentReferenceId={selectedBooking.mayaPaymentId}
          isAdminView={true}
          onClose={handleCloseDetailsModal}
          onAccept={() => {
            handleCloseDetailsModal();
            handleAccept(selectedBooking);
          }}
          onCancel={() => {
            handleCloseDetailsModal();
            handleCancel(selectedBooking);
          }}
          onComplete={() => {
            handleCloseDetailsModal();
            handleComplete(selectedBooking);
          }}
          onNoShow={() => {
            handleCloseDetailsModal();
            handleMarkNoShow(selectedBooking);
          }}
          onStartWash={() => {
            handleCloseDetailsModal();
            handleStartWash(selectedBooking);
          }}
          onCorrectVehicle={() => {
            handleCloseDetailsModal();
            setCorrectVehicleBooking(selectedBooking);
          }}
        />
      )}

      <CorrectVehicleModal
        visible={!!correctVehicleBooking}
        branchId={branchId}
        booking={correctVehicleBooking}
        onClose={() => setCorrectVehicleBooking(null)}
      />

      {ToastComponent}
      {AlertComponent}

      {/* Time Slot Unavailable bottom sheet */}
      <Modal
        visible={showTimeSlotSheet}
        transparent
        animationType="none"
        onRequestClose={closeTimeSlotSheet}
      >
        <View style={{ flex: 1 }}>
          <Pressable
            style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.35)' }}
            onPress={closeTimeSlotSheet}
          />
          <Animated.View
            style={{
              transform: [{ translateY: timeSlotSlideAnim }],
              backgroundColor: '#FFFFFF',
              borderTopLeftRadius: 24,
              borderTopRightRadius: 24,
              paddingBottom: insets.bottom + 36,
              shadowColor: '#000',
              shadowOffset: { width: 0, height: -3 },
              shadowOpacity: 0.08,
              shadowRadius: 16,
              elevation: 24,
            }}
          >
            {/* Handle */}
            <View style={{ alignItems: 'center', paddingTop: 12, paddingBottom: 4 }}>
              <View style={{ width: 40, height: 4, borderRadius: 2, backgroundColor: '#E0E0E0' }} />
            </View>

            {/* Header row */}
            <View style={{ flexDirection: 'row', alignItems: 'flex-start', paddingHorizontal: 20, paddingTop: 10, paddingBottom: 8 }}>
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 18, fontWeight: '700', color: '#1A1A1A' }}>
                  Time Slot Unavailable
                </Text>
              </View>
              <AppButton
                onPress={closeTimeSlotSheet}
                style={{ width: 32, height: 32, borderRadius: 16, backgroundColor: '#F5F5F5', alignItems: 'center', justifyContent: 'center' }}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              >
                <Text style={{ fontSize: 16, color: '#666', fontWeight: '600' }}>✕</Text>
              </AppButton>
            </View>

            <View style={{ height: 1, backgroundColor: '#F0F0F0', marginHorizontal: 20, marginBottom: 20 }} />

            {/* Icon + message */}
            <View style={{ paddingHorizontal: 20, alignItems: 'center' }}>
              <View style={{ width: 56, height: 56, borderRadius: 28, backgroundColor: '#FFF3F3', alignItems: 'center', justifyContent: 'center', marginBottom: 16 }}>
                <Ionicons name="time-outline" size={28} color="#B42318" />
              </View>
              <Text style={{ fontSize: 14, fontWeight: '600', color: '#1A1A1A', textAlign: 'center', marginBottom: 8 }}>
                {blockedTimeSlot} is currently unavailable
              </Text>
              <Text style={{ fontSize: 13, color: '#999', textAlign: 'center', lineHeight: 20 }}>
                This time slot has been disabled by the branch. Please inform the customer and reschedule.
              </Text>
            </View>

            {/* Close button */}
            <View style={{ paddingHorizontal: 20, marginTop: 24 }}>
              <AppButton
                onPress={closeTimeSlotSheet}
                style={{ backgroundColor: '#F9EF08', borderRadius: 16, paddingVertical: 15, alignItems: 'center' }}
              >
                <Text style={{ fontSize: 14, fontWeight: '700', color: '#1A1A00' }}>Got it</Text>
              </AppButton>
            </View>
          </Animated.View>
        </View>
      </Modal>
    </View>
  );
}

