import cron from 'node-cron';
import { Op } from 'sequelize';
import { Booking, Guest, Room, RoomType, Notification } from '../models/index.js';
import { emailService } from '../services/emailService.js';

/**
 * Returns current date ('YYYY-MM-DD') and hour (0-23) in Asia/Manila (UTC+8).
 */
function getManilaNow() {
  const manila = new Date(Date.now() + 8 * 60 * 60 * 1000);
  return {
    today: manila.toISOString().slice(0, 10),
    hour: manila.getUTCHours()
  };
}

/**
 * Immediately auto-cancels no-show bookings (2:00 PM Manila on check-in date)
 * and auto-checks-out overdue stays (12:00 PM Manila on check-out date).
 */
export async function runAutoStatusUpdate() {
  const { today, hour } = getManilaNow();
  console.log(`[Cron] Running auto-status update for ${today} (Manila hour: ${hour})...`);

  try {
    // 1. Auto-cancel: pending or confirmed bookings not checked in by 2:00 PM (14:00) on checkIn date
    //    For cottages (9:00 AM - 10:00 PM), only auto-cancel once checkIn date has passed (< today).
    const noShowCandidates = await Booking.findAll({
      where: {
        status: { [Op.in]: ['pending', 'confirmed'] },
        checkIn: { [Op.lte]: today }
      },
      include: [{ model: Room, include: [RoomType] }]
    });

    let cancelledCount = 0;
    for (const booking of noShowCandidates) {
      const isCottage = booking.Room?.RoomType?.category === 'cottage';
      const isShortStay = booking.rateType === 'day';
      const isPastDate = booking.checkIn < today;
      const createdManila = new Date(new Date(booking.createdAt).getTime() + 8 * 60 * 60 * 1000);
      const createdTodayAfter2PM = createdManila.toISOString().slice(0, 10) === today && createdManila.getUTCHours() >= 14;
      const isRoomPast2PM = !isCottage && !isShortStay && booking.checkIn === today && hour >= 14 && !createdTodayAfter2PM;

      if (isPastDate || isRoomPast2PM) {
        const reason = isRoomPast2PM
          ? 'Automatically cancelled: guest did not check in by 2:00 PM on the scheduled check-in date.'
          : 'Automatically cancelled: guest did not check in by the scheduled date.';
        await booking.update({ status: 'cancelled', cancellationReason: reason });
        await Notification.create({
          bookingId: booking.id,
          type: 'cancelled',
          message: `Booking #${booking.id} was automatically cancelled (${reason})`
        });
        cancelledCount++;
      }
    }
    if (cancelledCount > 0) {
      console.log(`[Cron] Auto-cancelled ${cancelledCount} no-show booking(s).`);
    }

    // 2. Auto-complete: checked_in bookings at 12:00 PM (noon) on check-out date
    //    For cottages, only auto-complete once checkOut date has passed (< today).
    const checkoutCandidates = await Booking.findAll({
      where: {
        status: 'checked_in',
        [Op.or]: [
          { checkOut: { [Op.lte]: today }, earlyCheckoutDate: null },
          { earlyCheckoutDate: { [Op.lte]: today } }
        ]
      },
      include: [{ model: Room, include: [RoomType] }]
    });

    let completedCount = 0;
    for (const booking of checkoutCandidates) {
      const isCottage = booking.Room?.RoomType?.category === 'cottage';
      const isShortStay = booking.rateType === 'day';
      const effectiveOut = booking.earlyCheckoutDate || booking.checkOut;
      const isPastDate = effectiveOut < today;
      const isRoomPastNoon = !isCottage && !isShortStay && effectiveOut === today && hour >= 12;

      if (isPastDate || isRoomPastNoon) {
        await booking.update({ status: 'checked_out' });
        await Notification.create({
          bookingId: booking.id,
          type: 'checked_out',
          message: `Booking #${booking.id} was automatically checked out at 12:00 PM.`
        });
        completedCount++;
      }
    }
    if (completedCount > 0) {
      console.log(`[Cron] Auto-checked-out ${completedCount} overdue booking(s).`);
    }

    // 3. Auto-cancel: pending bookings past their paymentDeadline with no proof submitted
    const [expiredUnpaidCount] = await Booking.update(
      {
        status: 'cancelled',
        cancellationReason: 'Automatically cancelled: proof of payment was not submitted within the time limit.'
      },
      {
        where: {
          status: 'pending',
          paymentStatus: 'unpaid',
          downPaymentPercent: { [Op.gt]: 0 },
          paymentDeadline: { [Op.lt]: new Date() }
        }
      }
    );
    if (expiredUnpaidCount > 0) {
      console.log(`[Cron] Auto-cancelled ${expiredUnpaidCount} unpaid booking(s) past payment deadline.`);
    }
  } catch (error) {
    console.error('[Cron] Error during auto-status update:', error);
  }
}

/**
 * Initializes all cron jobs for the application.
 */
export const initCronJobs = () => {
  console.log('[Cron] Initializing scheduled jobs...');

  // ── Run immediately at startup to catch any bookings that passed their cutoff
  //    while the server was down ──
  runAutoStatusUpdate();

  // Check every 5 minutes for 12:00 PM checkouts, 2:00 PM no-shows, and unpaid deadlines
  cron.schedule('*/5 * * * *', () => {
    runAutoStatusUpdate();
  });

  // Run every day at 8:00 AM
  // Schedule format: 'minute hour dayOfMonth month dayOfWeek'
  cron.schedule('0 8 * * *', async () => {
    console.log('[Cron] Running daily reminder check...');
    try {
      const today = new Date();
      // Calculate target date (2 days from now)
      const targetDate = new Date(today);
      targetDate.setDate(today.getDate() + 2);
      
      const targetDateStr = targetDate.toISOString().split('T')[0];

      // Find all confirmed bookings checking in exactly 2 days from now
      const upcomingBookings = await Booking.findAll({
        where: {
          status: 'confirmed',
          checkIn: targetDateStr
        },
        include: [{ model: Guest }]
      });

      console.log(`[Cron] Found ${upcomingBookings.length} bookings arriving on ${targetDateStr}`);

      for (const booking of upcomingBookings) {
        if (booking.Guest && booking.Guest.email) {
          console.log(`[Cron] Sending reminder to ${booking.Guest.email} for booking #${booking.id}`);
          await emailService.sendIncomingReminder(
            booking.Guest.email,
            booking.Guest.firstName,
            booking
          );
        }
      }
    } catch (error) {
      console.error('[Cron] Error during daily reminder check:', error);
    }
  });

  // ── Run every day at midnight ──
  // Auto-cancel confirmed bookings where check-in date has passed (no-show)
  // Auto-complete checked_in bookings where check-out date has passed
  cron.schedule('0 0 * * *', () => runAutoStatusUpdate());

  console.log('[Cron] Scheduled jobs initialized successfully.');
};
