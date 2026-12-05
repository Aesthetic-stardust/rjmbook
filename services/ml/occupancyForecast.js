/*
  RJMBook — ML-Powered Resort Booking | Naruwan Resort
  Predictive analytics: occupancy forecasting using linear regression on historical snapshots.
*/
import { linearRegression, linearRegressionLine } from "simple-statistics";
import { OccupancySnapshot, Room, Booking } from "../../models/index.js";
import { Op } from "sequelize";

function getManilaTodayStr() {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * Compute daily occupancy percentage for a range of dates from Bookings.
 */
async function computeDailyRates(startDateStr, numDays, totalRooms) {
  const startDate = new Date(startDateStr + "T00:00:00Z");
  const endDate = new Date(startDate);
  endDate.setUTCDate(endDate.getUTCDate() + numDays - 1);
  const endDateStr = endDate.toISOString().slice(0, 10);

  const bookings = await Booking.findAll({
    where: {
      status: { [Op.in]: ["confirmed", "checked_in", "checked_out"] },
      checkIn: { [Op.lte]: endDateStr },
      checkOut: { [Op.gte]: startDateStr }
    },
    attributes: ["roomId", "checkIn", "checkOut", "earlyCheckoutDate"],
    raw: true
  });

  const series = [];
  for (let i = 0; i < numDays; i++) {
    const d = new Date(startDate);
    d.setUTCDate(d.getUTCDate() + i);
    const dStr = d.toISOString().slice(0, 10);
    const occupiedRooms = new Set();

    for (const b of bookings) {
      const ci = String(b.checkIn).slice(0, 10);
      const co = String(b.earlyCheckoutDate || b.checkOut).slice(0, 10);
      if (ci <= dStr && (co > dStr || (ci === co && ci === dStr))) {
        if (b.roomId) occupiedRooms.add(b.roomId);
      }
    }

    const rate = totalRooms > 0 ? (occupiedRooms.size / totalRooms) * 100 : 0;
    series.push({
      dayIndex: i,
      date: dStr,
      dow: d.getUTCDay(),
      rate
    });
  }
  return series;
}

/**
 * Build historical daily occupancy up to today (Manila time).
 */
async function getOccupancyHistory(days = 90) {
  const totalRooms = await Room.count();
  if (totalRooms === 0) return { totalRooms: 0, series: [] };

  const todayStr = getManilaTodayStr();
  const start = new Date(todayStr + "T00:00:00Z");
  start.setUTCDate(start.getUTCDate() - (days - 1));
  const startStr = start.toISOString().slice(0, 10);

  const series = await computeDailyRates(startStr, days, totalRooms);
  return { totalRooms, todayStr, series };
}

/**
 * Forecast occupancy rate for the next N days using linear regression + weekday seasonality + booked floor.
 */
export async function forecastOccupancy(forwardDays = 14) {
  const { totalRooms, todayStr, series } = await getOccupancyHistory(90);
  if (series.length < 7 || totalRooms === 0) {
    return {
      forecast: [],
      trend: "insufficient_data",
      message: "Add more occupancy data or bookings for accurate forecasting."
    };
  }

  // Use normalized dayIndex (0..N-1) for numerical stability in linearRegression
  const regression = linearRegression(series.map((p) => [p.dayIndex, p.rate]));
  const line = linearRegressionLine(regression);

  // Compute day-of-week adjustment (how much each weekday differs from overall average)
  const overallAvg = series.reduce((s, p) => s + p.rate, 0) / series.length;
  const dowSums = Array(7).fill(0);
  const dowCounts = Array(7).fill(0);
  for (const p of series) {
    dowSums[p.dow] += p.rate;
    dowCounts[p.dow] += 1;
  }
  const dowOffsets = dowSums.map((sum, dow) => {
    if (!dowCounts[dow]) return 0;
    return (sum / dowCounts[dow]) - overallAvg;
  });

  // Also check already-confirmed bookings in the upcoming window as a minimum occupancy floor
  const tomorrow = new Date(todayStr + "T00:00:00Z");
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  const tomorrowStr = tomorrow.toISOString().slice(0, 10);
  const bookedForward = await computeDailyRates(tomorrowStr, forwardDays, totalRooms);

  const lastIndex = series[series.length - 1].dayIndex;
  const forecast = [];

  for (let i = 0; i < forwardDays; i++) {
    const fDay = bookedForward[i];
    const trendVal = line(lastIndex + i + 1);
    const seasonalVal = trendVal + (dowOffsets[fDay.dow] || 0);
    const predicted = Math.max(fDay.rate, Math.max(0, Math.min(100, seasonalVal)));
    forecast.push({
      date: fDay.date,
      predictedOccupancyRate: Math.round(predicted * 100) / 100
    });
  }

  const trend = regression.m > 0.01 ? "increasing" : regression.m < -0.01 ? "decreasing" : "stable";
  return {
    forecast,
    trend,
    slope: regression.m,
    message: `Trend: ${trend}; next ${forwardDays} days forecast generated.`
  };
}

/**
 * Record a daily occupancy snapshot (call via cron or end-of-day job).
 */
export async function recordOccupancySnapshot(date = new Date()) {
  const dateStr = typeof date === "string" ? date : date.toISOString().slice(0, 10);
  const totalRooms = await Room.count();
  
  const bookings = await Booking.findAll({
    where: {
      status: { [Op.in]: ["confirmed", "checked_in", "checked_out"] },
      checkIn: { [Op.lte]: dateStr }
    },
    raw: true
  });
  
  let occupied = 0;
  for (let booking of bookings) {
    const effectiveCheckOut = booking.earlyCheckoutDate || booking.checkOut;
    if (effectiveCheckOut > dateStr) {
      occupied++;
    }
  }
  
  const occupancyRate = totalRooms ? (occupied / totalRooms) * 100 : 0;
  await OccupancySnapshot.upsert({
    date: dateStr,
    totalRooms,
    occupiedRooms: occupied,
    occupancyRate
  });
  return { date: dateStr, totalRooms, occupiedRooms: occupied, occupancyRate };
}
