/*
  RJMBook — ML-Powered Resort Booking | Naruwan Resort
*/
import { Booking, Room, RoomType, Guest, Notification, PaymentSetting } from "../models/index.js";
import { Op } from "sequelize";
import { recordOccupancySnapshot } from "../services/ml/occupancyForecast.js";
import { emailService } from "../services/emailService.js";
import { writeAuditLog } from "../middleware/auditLogger.js";

function parseDate(str) {
  if (!str) return null;
  const d = new Date(str);
  return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

export async function bookingForm(req, res) {
  try {
    // Fetch ALL room types (both rooms and cottages) including unavailable ones
    // Guests should see all options, with availability checked on date selection
    const allRoomTypesRaw = await RoomType.findAll({
      where: {
        category: { [Op.in]: ['room', 'cottage'] }
      },
      include: [{
        model: Room,
        attributes: ['id', 'isAvailable'],
        required: false
      }],
      order: [['category', 'ASC'], ['name', 'ASC']]
    });

    const allRoomTypes = allRoomTypesRaw.map(rt => {
      const plain = rt.toJSON();
      const roomsList = plain.Rooms || [];
      const hasAvailableRoom = roomsList.length === 0 ? Boolean(plain.isAvailable) : roomsList.some(r => r.isAvailable);
      return {
        ...plain,
        isAvailable: Boolean(plain.isAvailable) && hasAvailableRoom
      };
    });

    // Separate rooms and cottages for easier template rendering
    const rooms = allRoomTypes.filter(rt => rt.category === 'room');
    const cottages = allRoomTypes.filter(rt => rt.category === 'cottage');

    // Get user's name from session
    const userName = req.session.userName || "";
    const userEmail = req.session.userEmail || "";
    const nameParts = userName.split(' ');
    const firstName = nameParts[0] || "";
    const lastName = nameParts.slice(1).join(' ') || "";

    const [setting] = await PaymentSetting.findOrCreate({
      where: { id: 1 },
      defaults: { downPaymentPercent: 100, paymentTimeoutHours: 6 }
    });

    res.render("bookings/form", {
      title: "Book Your Stay | RJM Beach Resort",
      rooms,
      cottages,
      firstName,
      lastName,
      email: userEmail,
      downPaymentPercent: setting.downPaymentPercent || 0
    });
  } catch (err) {
    console.error(err);
    res.status(500).send(err.message);
  }
}

function parseTime12To24(timeStr) {
  const m = String(timeStr || "").trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!m) return null;
  let hh = parseInt(m[1], 10) % 12;
  const mm = parseInt(m[2], 10);
  if (m[3].toUpperCase() === "PM") hh += 12;
  return { hh, mm };
}

function getBookingWindowMs({ checkIn, checkOut, category, rateType, shortStayStart, roomNotes }) {
  const ciDate = String(checkIn).slice(0, 10);
  const coDate = String(checkOut).slice(0, 10);
  const baseMs = (dStr, hh, mm) => new Date(`${dStr}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00+08:00`).getTime();

  if (category === "cottage") {
    return { start: baseMs(ciDate, 9, 0), end: baseMs(coDate, 22, 0) };
  }

  if (rateType === "day") {
    let hh = 9, mm = 0;
    if (shortStayStart && /^\d{2}:\d{2}$/.test(shortStayStart)) {
      [hh, mm] = shortStayStart.split(":").map(Number);
    } else if (roomNotes) {
      const m = String(roomNotes).match(/Short-Time Stay \(3 Hours:\s*(\d{1,2}:\d{2}\s*[AP]M)/i);
      const parsed = m ? parseTime12To24(m[1]) : null;
      if (parsed) { hh = parsed.hh; mm = parsed.mm; }
    }
    const start = baseMs(ciDate, hh, mm);
    return { start, end: start + 3 * 60 * 60 * 1000 };
  }

  // Overnight room stay: 2:00 PM check-in -> 12:00 PM check-out
  // If same-day overnight (walk-in edge case), treat as 2:00 PM -> next day 12:00 PM
  const start = baseMs(ciDate, 14, 0);
  let end = baseMs(coDate, 12, 0);
  if (end <= start) {
    end = start + 22 * 60 * 60 * 1000;
  }
  return { start, end };
}

function windowsOverlap(a, b) {
  return a.start < b.end && b.start < a.end;
}

function getManilaToday() {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// Resort hours: 9:00 AM – 10:00 PM (09:00 – 22:00). A 3-hour stay must start between 09:00 and 19:00.
function isValidShortStayStart(shortStayStart) {
  if (!shortStayStart || !/^\d{2}:\d{2}$/.test(shortStayStart)) return false;
  const [hh, mm] = shortStayStart.split(":").map(Number);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return false;
  const totalMins = hh * 60 + mm;
  return totalMins >= 9 * 60 && totalMins <= 19 * 60;
}

export async function checkAvailability(req, res) {
  try {
    const checkIn = parseDate(req.query.checkIn);
    const checkOut = parseDate(req.query.checkOut);
    const roomTypeId = req.query.roomTypeId ? parseInt(req.query.roomTypeId, 10) : null;
    const category = req.query.category || null; // 'room' or 'cottage'
    const reqRateType = req.query.rateType || null;
    const reqShortStayStart = req.query.shortStayStart || null;
    if (!checkIn || !checkOut || checkOut < checkIn) {
      return res.json({ available: [], error: "Invalid dates" });
    }
    if (reqRateType === "day" && reqShortStayStart && !isValidShortStayStart(reqShortStayStart)) {
      return res.json({
        available: [],
        error: "Short-time bookings are only available during resort hours (9:00 AM – 10:00 PM). Please pick a start time between 9:00 AM and 7:00 PM."
      });
    }

    const reqWindow = getBookingWindowMs({
      checkIn,
      checkOut,
      category,
      rateType: reqRateType,
      shortStayStart: reqShortStayStart
    });

    const candidateBookings = await Booking.findAll({
      where: {
        status: { [Op.notIn]: ["cancelled", "checked_out"] },
        checkIn: { [Op.lte]: checkOut },
        checkOut: { [Op.gte]: checkIn }
      },
      attributes: ["roomId", "checkIn", "checkOut", "rateType", "roomNotes"],
      include: [{
        model: Room,
        attributes: ["id"],
        required: false,
        include: [{ model: RoomType, attributes: ["id", "name", "category"], required: false }]
      }]
    });

    const overlappingBookings = candidateBookings.filter((b) => {
      const bWindow = getBookingWindowMs({
        checkIn: b.checkIn,
        checkOut: b.checkOut,
        category: b.Room?.RoomType?.category,
        rateType: b.rateType,
        roomNotes: b.roomNotes
      });
      return windowsOverlap(bWindow, reqWindow);
    });

    const wholeResortBooked = overlappingBookings.some((b) => /whole\s*resort/i.test(b.Room?.RoomType?.name || ""));
    if (wholeResortBooked) {
      return res.json({
        available: [],
        error: "Whole Resort is exclusively booked on this date. All rooms and cottages are unavailable."
      });
    }

    const bookedRoomIds = overlappingBookings.map((b) => b.roomId);

    // Get booked room type IDs to check for linked rooms
    const bookedRoomTypes = await Room.findAll({
      where: { id: { [Op.in]: bookedRoomIds.filter(Boolean) } },
      attributes: ["roomTypeId"]
    }).then((rows) => rows.map((r) => r.roomTypeId));

    // Find all linked room types that are booked
    const linkedRoomTypeIds = await RoomType.findAll({
      where: { linkedRoomId: { [Op.in]: bookedRoomTypes } },
      attributes: ["id"]
    }).then((rows) => rows.map((r) => r.id));

    // Check for Lanyo combo conflicts - if any of the Lanyo rooms (1, 2, or combo) are booked
    // then all three become unavailable (they're mutually exclusive)
    const lanyoRoomNames = ["Lanyo 1", "Lanyo 2", "Lanyo 1 + Lanyo 2"];
    const bookedLanyoRoomNames = await Room.findAll({
      where: { id: { [Op.in]: bookedRoomIds.filter(Boolean) } },
      include: [{ model: RoomType, attributes: ["name"] }],
      attributes: ["id"],
      raw: true,
      subQuery: false
    }).then((rows) => rows.map((r) => r["RoomType.name"]).filter(name => lanyoRoomNames.includes(name)));

    // If any Lanyo room is booked, all Lanyo rooms become unavailable
    let unavailableLanyoRoomTypeIds = [];
    if (bookedLanyoRoomNames.length > 0) {
      const lanyoRoomTypes = await RoomType.findAll({
        where: { name: { [Op.in]: lanyoRoomNames } },
        attributes: ["id"]
      }).then((rows) => rows.map((r) => r.id));
      unavailableLanyoRoomTypeIds = lanyoRoomTypes;
    }

    // If any room/cottage is already booked in this window, Whole Resort cannot be booked exclusively
    let unavailableWholeResortTypeIds = [];
    if (bookedRoomIds.filter(Boolean).length > 0) {
      unavailableWholeResortTypeIds = await RoomType.findAll({
        where: { name: "Whole Resort" },
        attributes: ["id"]
      }).then((rows) => rows.map((r) => r.id));
    }

    // Block only linked/mutually-exclusive room types (do NOT block other unbooked units of the same room type)
    const unavailableRoomTypeIds = [...linkedRoomTypeIds, ...unavailableLanyoRoomTypeIds, ...unavailableWholeResortTypeIds];

    const where = { isAvailable: true };
    if (roomTypeId) where.roomTypeId = roomTypeId;

    // Build RoomType filter — always restrict by category
    const roomTypeWhere = { isAvailable: true };

    // If a specific roomTypeId is provided, determine its category and filter by that
    if (roomTypeId) {
      const selectedRoomType = await RoomType.findByPk(roomTypeId);
      if (selectedRoomType) {
        roomTypeWhere.category = selectedRoomType.category;
      }
    } else if (category) {
      // If no specific roomTypeId but category is provided, use the category
      roomTypeWhere.category = category;
    } else {
      // Default to 'room' category if no category specified (prevents cottages from appearing in room searches)
      roomTypeWhere.category = 'room';
    }

    const available = await Room.findAll({
      where: { ...where, id: { [Op.notIn]: bookedRoomIds.filter(Boolean) } },
      include: [{
        model: RoomType,
        where: roomTypeWhere,
        required: true,
        attributes: ["id", "name", "basePricePerNight", "dayPrice", "nightPrice", "maxGuests", "category", "linkedRoomId", "poolFeesIncluded", "roomNotes"]
      }]
    });

    // Filter out rooms with unavailable linked types or Lanyo conflicts
    const filteredAvailable = available.filter(
      room => !unavailableRoomTypeIds.includes(room.RoomType?.id)
    );

    res.json({ available: filteredAvailable });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function createBooking(req, res) {
  try {
    const { guestId, roomId, checkIn, checkOut, adults, children, specialRequests, firstName, lastName, email, phone, rateType, shortStayStart } = req.body;
    const cIn = parseDate(checkIn);
    const cOut = parseDate(checkOut);
    if (!cIn || !cOut || cOut < cIn || !roomId) {
      return res.status(400).json({ error: "Invalid check-in, check-out, or room" });
    }

    const userId = req.session.userId;
    const userEmail = req.session.userEmail;
    const userName = req.session.userName;

    let resolvedGuestId = guestId ? parseInt(guestId, 10) : null;

    // If no guestId provided, create/use guest
    if (!resolvedGuestId) {
      // Check if this is a walk-in booking (staff/admin creating on behalf of guest)
      const isWalkIn = req.session.role === 'admin' || req.session.role === 'staff';

      if (isWalkIn) {
        if (!firstName?.trim() || !lastName?.trim() || !email?.trim() || !phone?.trim()) {
          return res.status(400).json({ error: "First name, last name, email, and phone number are required." });
        }
        // Walk-in booking: create new guest with form data
        const existingGuest = await Guest.findOne({ where: { email: email.trim() } });

        if (existingGuest) {
          if (!existingGuest.phone && phone?.trim()) {
            existingGuest.phone = phone.trim();
            await existingGuest.save();
          }
          resolvedGuestId = existingGuest.id;
        } else {
          // Create new guest record (no userId since it's a walk-in)
          const newGuest = await Guest.create({
            firstName: firstName.trim(),
            lastName: lastName.trim(),
            email: email.trim(),
            phone: phone.trim(),
            userId: null
          });
          resolvedGuestId = newGuest.id;
        }
      } else {
        if (!phone?.trim()) {
          return res.status(400).json({ error: "Phone number is required." });
        }
        // Regular guest booking: use logged-in user's information
        let guest = await Guest.findOne({ where: { email: userEmail } });

        if (guest) {
          let changed = false;
          if (!guest.userId) { guest.userId = userId; changed = true; }
          if (phone?.trim() && !guest.phone) { guest.phone = phone.trim(); changed = true; }
          if (changed) await guest.save();
        } else {
          guest = await Guest.create({
            firstName: userName?.split(' ')[0] || firstName?.trim() || "Guest",
            lastName: userName?.split(' ').slice(1).join(' ') || lastName?.trim() || "",
            email: userEmail,
            phone: phone.trim(),
            userId: userId
          });
        }
        resolvedGuestId = guest.id;
      }
    }

    const room = await Room.findByPk(roomId, { include: [RoomType] });
    if (!room) return res.status(404).json({ error: "Room not found" });

    if (rateType === "day" && room.RoomType?.category !== "cottage" && !isValidShortStayStart(shortStayStart)) {
      return res.status(400).json({
        error: "Short-time bookings are only available during resort hours (9:00 AM – 10:00 PM). Please choose a start time between 9:00 AM and 7:00 PM."
      });
    }

    // Time-slot-aware overlap check on the selected room
    const reqWindow = getBookingWindowMs({
      checkIn: cIn,
      checkOut: cOut,
      category: room.RoomType?.category,
      rateType,
      shortStayStart
    });
    const sameRoomBookings = await Booking.findAll({
      where: {
        roomId,
        status: { [Op.notIn]: ["cancelled", "checked_out"] },
        checkIn: { [Op.lte]: cOut },
        checkOut: { [Op.gte]: cIn }
      },
      attributes: ["id", "checkIn", "checkOut", "rateType", "roomNotes"]
    });
    const hasOverlap = sameRoomBookings.some((b) => {
      const bWindow = getBookingWindowMs({
        checkIn: b.checkIn,
        checkOut: b.checkOut,
        category: room.RoomType?.category,
        rateType: b.rateType,
        roomNotes: b.roomNotes
      });
      return windowsOverlap(bWindow, reqWindow);
    });
    if (hasOverlap) {
      return res.status(409).json({
        error: "This room is already booked during the selected date/time window. Please choose another time or room."
      });
    }

    // Whole Resort exclusivity check (blocks all rooms/cottages, and is blocked if any room/cottage is booked)
    const isBookingWholeResort = /whole\s*resort/i.test(room.RoomType?.name || "");
    const anyOverlappingBookings = await Booking.findAll({
      where: {
        status: { [Op.notIn]: ["cancelled", "checked_out"] },
        checkIn: { [Op.lte]: cOut },
        checkOut: { [Op.gte]: cIn }
      },
      attributes: ["id", "checkIn", "checkOut", "rateType", "roomNotes"],
      include: [{
        model: Room,
        attributes: ["id"],
        required: false,
        include: [{ model: RoomType, attributes: ["name", "category"], required: false }]
      }]
    });
    const overlappingAny = anyOverlappingBookings.filter((b) => {
      const bWindow = getBookingWindowMs({
        checkIn: b.checkIn,
        checkOut: b.checkOut,
        category: b.Room?.RoomType?.category,
        rateType: b.rateType,
        roomNotes: b.roomNotes
      });
      return windowsOverlap(bWindow, reqWindow);
    });
    if (overlappingAny.some((b) => /whole\s*resort/i.test(b.Room?.RoomType?.name || ""))) {
      return res.status(409).json({
        error: "Whole Resort is exclusively booked on these dates. No other rooms or cottages can be booked."
      });
    }
    if (isBookingWholeResort && overlappingAny.length > 0) {
      return res.status(409).json({
        error: "Cannot book Whole Resort because another room or cottage is already booked on these dates."
      });
    }

    // Check for Lanyo room conflicts (linked rooms)
    if (room.RoomType?.linkedRoomId) {
      const linkedRoomType = await RoomType.findByPk(room.RoomType.linkedRoomId);
      if (linkedRoomType) {
        const linkedRooms = await Room.findAll({
          where: { roomTypeId: linkedRoomType.id },
          attributes: ["id"]
        });
        const linkedRoomIds = linkedRooms.map(r => r.id);
        if (linkedRoomIds.length > 0) {
          const candidateLinkedBookings = await Booking.findAll({
            where: {
              roomId: { [Op.in]: linkedRoomIds },
              status: { [Op.notIn]: ["cancelled", "checked_out"] },
              checkIn: { [Op.lte]: cOut },
              checkOut: { [Op.gte]: cIn }
            },
            attributes: ["id", "checkIn", "checkOut", "rateType", "roomNotes"]
          });
          const hasLinkedConflict = candidateLinkedBookings.some((b) => {
            const bWindow = getBookingWindowMs({
              checkIn: b.checkIn,
              checkOut: b.checkOut,
              category: linkedRoomType.category,
              rateType: b.rateType,
              roomNotes: b.roomNotes
            });
            return windowsOverlap(bWindow, reqWindow);
          });
          if (hasLinkedConflict) {
            return res.status(409).json({
              error: `Cannot book ${room.RoomType.name}. The linked room (${linkedRoomType.name}) is already booked for these dates.`
            });
          }
        }
      }
    }

    // Calculate total for number of days (minimum 1 day/night)
    const days = Math.max(1, Math.ceil((new Date(cOut) - new Date(cIn)) / (24 * 60 * 60 * 1000)));

    // Calculate total amount based on room type and rate selection
    let totalAmount = 0;
    let rateApplied = "standard";

    if (room.RoomType?.category === 'cottage') {
      // Flat rate (9:00 AM - 10:00 PM)
      totalAmount = parseFloat(room.RoomType?.basePricePerNight || 0);
      rateApplied = "flat";
    } else if (rateType === 'day') {
      if (!/^standard/i.test(room.RoomType?.name || "")) {
        return res.status(400).json({ error: "Short-time (3-hour) stay is only available for Standard rooms." });
      }
      totalAmount = 700;
      rateApplied = "day";
    } else {
      // For rooms, use standard rate (daily rate * number of days)
      totalAmount = days * parseFloat(room.RoomType?.basePricePerNight || 0);
      rateApplied = "standard";
    }

    // Entrance fee logic for standard rooms: first 2 guests are free, extras are charged
    const FREE_GUESTS = 2;
    const ENTRANCE_FEE_PER_EXTRA_ADULT = 100; // ₱100 per extra adult (day rate)
    const ENTRANCE_FEE_PER_EXTRA_CHILD = 100;  // ₱100 per extra child
    let extraEntranceFeeTotal = 0;
    let extraAdults = 0;
    let extraChildren = 0;

    const totalGuests = (parseInt(adults, 10) || 1) + (parseInt(children, 10) || 0);
    const adultCount = parseInt(adults, 10) || 1;
    const childrenCount = parseInt(children, 10) || 0;

    if (room.RoomType?.category === 'cottage') {
      if (room.RoomType?.poolFeesIncluded === false) {
        extraAdults = adultCount;
        extraChildren = childrenCount;
        extraEntranceFeeTotal = (adultCount + childrenCount) * ENTRANCE_FEE_PER_EXTRA_ADULT;
        totalAmount += extraEntranceFeeTotal;
      }
    } else if (room.RoomType?.poolFeesIncluded !== false) {
      // First FREE_GUESTS guests (adults first) are included
      const freeAdults = Math.min(adultCount, FREE_GUESTS);
      const freeRemaining = Math.max(0, FREE_GUESTS - freeAdults);
      extraAdults = Math.max(0, adultCount - freeAdults);
      extraChildren = Math.max(0, childrenCount - freeRemaining);
      extraEntranceFeeTotal = (extraAdults * ENTRANCE_FEE_PER_EXTRA_ADULT) + (extraChildren * ENTRANCE_FEE_PER_EXTRA_CHILD);
      totalAmount += extraEntranceFeeTotal;
    }

    // Generate room notes based on room type
    let roomNotes = "";

    if (room.RoomType?.category === 'cottage') {
      roomNotes = `• Flat rate (9:00 AM – 10:00 PM): ₱${room.RoomType?.basePricePerNight}\n`;
      if (room.RoomType?.poolFeesIncluded === false) {
        roomNotes += `• Entrance fees (${adultCount} adult(s) + ${childrenCount} child(ren) × ₱100): ₱${extraEntranceFeeTotal}\n`;
        roomNotes += "• Entrance fees included in total.";
      } else if (/event\s*place/i.test(room.RoomType?.name || "")) {
        roomNotes += `• Entrance fees FREE for all ${totalGuests} event guest(s) (NO pool access included).`;
      } else {
        roomNotes += `• Entrance fees FREE for all ${totalGuests} guest(s) (pool access included).`;
      }
      if (/whole\s*resort|event\s*place|function\s*hall/i.test(room.RoomType?.name || "")) {
        roomNotes += "\n• Note: For reception/event bookings, guests are advised to visit the resort in person in advance to discuss event details.";
      }
    } else if (room.RoomType?.poolFeesIncluded === false) {
      roomNotes = "⚠️ Pool fees NOT INCLUDED - must be arranged separately.";
    } else {
      let shortStayLabel = "3 Hours";
      if (rateApplied === "day" && shortStayStart && /^\d{2}:\d{2}$/.test(shortStayStart)) {
        const [hh, mm] = shortStayStart.split(":").map(Number);
        const fmtTime = (h24, m) => {
          const norm = ((h24 % 24) + 24) % 24;
          const ampm = norm >= 12 ? "PM" : "AM";
          const h12 = norm % 12 || 12;
          return `${h12}:${String(m).padStart(2, "0")} ${ampm}`;
        };
        shortStayLabel = `3 Hours: ${fmtTime(hh, mm)} – ${fmtTime(hh + 3, mm)}`;
      }
      roomNotes = rateApplied === "day" ? `⏱️ Short-Time Stay (${shortStayLabel}): ₱700.00\n` : "";
      roomNotes += `✓ Entrance fee: first ${FREE_GUESTS} guests are FREE.\n`;
      if (extraEntranceFeeTotal > 0) {
        if (extraAdults > 0) roomNotes += `• +${extraAdults} extra adult(s) × ₱${ENTRANCE_FEE_PER_EXTRA_ADULT} = ₱${extraAdults * ENTRANCE_FEE_PER_EXTRA_ADULT}\n`;
        if (extraChildren > 0) roomNotes += `• +${extraChildren} extra child(ren) × ₱${ENTRANCE_FEE_PER_EXTRA_CHILD} = ₱${extraChildren * ENTRANCE_FEE_PER_EXTRA_CHILD}\n`;
        roomNotes += `• Extra entrance fees: ₱${extraEntranceFeeTotal} included in total.`;
      } else {
        roomNotes += `• All ${totalGuests} guest(s) covered — no extra entrance fees.`;
      }
    }

    // Add Lanyo-specific notes
    if (room.RoomType?.linkedRoomId) {
      const linkedRoomType = await RoomType.findByPk(room.RoomType.linkedRoomId);
      roomNotes += `\n• Linked with ${linkedRoomType?.name} - cannot be booked simultaneously by other guests.`;
    }

    // ── Payment policy ──────────────────────────────────────────────────────
    // Walk-in / admin bookings:
    //   - Same-day (checkIn <= today): 100% full payment on the spot, checked_in.
    //   - Future date (checkIn > today): configured PaymentSetting advance %, confirmed.
    // Online guest bookings: read the global PaymentSetting to determine how
    // much (0%, 5%, 50%, or 100%) the customer must pay via QR right now.
    const isAdminOrStaff = req.session.role === 'admin' || req.session.role === 'staff';
    const manilaToday = getManilaToday();

    const [setting] = await PaymentSetting.findOrCreate({
      where: { id: 1 },
      defaults: { downPaymentPercent: 100, paymentTimeoutHours: 6 }
    });

    let downPct = setting.downPaymentPercent;           // 0 | 5 | 50 | 100
    let downAmount = parseFloat(((totalAmount * downPct) / 100).toFixed(2));
    let initialPaymentStatus = 'unpaid';
    let initialStatus = 'pending';
    let paymentDeadline = null;

    if (isAdminOrStaff) {
      if (cIn <= manilaToday) {
        downPct = 100;
        downAmount = totalAmount;
        initialPaymentStatus = 'paid';
        initialStatus = 'checked_in';
      } else {
        initialPaymentStatus = downPct > 0 ? 'paid' : 'unpaid';
        initialStatus = 'confirmed';
      }
    } else if (downPct > 0) {
      const timeoutHours = setting.paymentTimeoutHours || 6;
      paymentDeadline = new Date(Date.now() + timeoutHours * 3600 * 1000);
    }

    const booking = await Booking.create({
      guestId: resolvedGuestId,
      roomId,
      checkIn: cIn,
      checkOut: cOut,
      adults: parseInt(adults, 10) || 1,
      children: parseInt(children, 10) || 0,
      totalAmount,
      status: initialStatus,
      specialRequests: specialRequests || null,
      roomNotes: roomNotes,
      rateType: rateApplied === "day" ? "day" : null,
      downPaymentPercent: downPct,
      downPaymentAmount: downAmount,
      paymentStatus: initialPaymentStatus,
      paymentDeadline
    });
    await recordOccupancySnapshot(cIn);

    // --- MANUAL GCASH / MAYA QR PAYMENT ---
    // For online guest bookings where the policy requires upfront payment,
    // redirect to the Manual Payment Page to scan QR and upload proof of payment.
    let checkoutUrl = null;
    if (!isAdminOrStaff && downPct > 0) {
      checkoutUrl = `/bookings/${booking.id}/pay`;
      booking.paymentUrl = checkoutUrl;
      await booking.save();
    }
    // --------------------------------------

    // Send email notification for booking creation
    const recipientEmail = email || userEmail;
    if (recipientEmail && recipientEmail.trim() !== '') {
      await emailService.sendBookingCreated(recipientEmail, firstName || userName || 'Guest', booking, room?.RoomType?.name);
    }

    writeAuditLog(req, {
      action: "BOOKING_CREATED",
      module: "bookings",
      description: `New booking #${booking.id} created for ${cIn} to ${cOut} (Amount: ₱${totalAmount})`,
      targetId: booking.id,
      targetType: "Booking",
      status: "success"
    });

    res.json({ success: true, bookingId: booking.id, checkoutUrl });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
}

export async function showBooking(req, res) {
  try {
    const booking = await Booking.findByPk(req.params.id, {
      include: [
        { model: Room, include: [RoomType] },
        { model: Guest }
      ]
    });
    if (!booking) return res.status(404).send("Booking not found");

    // Ownership check: guests can only view their own bookings
    if (req.session.role !== 'admin' && req.session.role !== 'staff') {
      if (!booking.Guest || booking.Guest.userId !== req.session.userId) {
        return res.status(403).render("error", {
          message: "Access Denied",
          error: "You do not have permission to view this booking."
        });
      }
    }

    // Render different views based on user role
    let view;
    if (req.session.role === 'admin') {
      view = 'bookings/admin-show';
    } else if (req.session.role === 'staff') {
      view = 'bookings/staff-show';
    } else {
      view = 'bookings/guest-show';
    }

    // Calculate cancellation eligibility for guests (not for admin/staff)
    let canCancel = false;

    if (req.session.role !== 'admin' && req.session.role !== 'staff' && (booking.status === 'pending' || booking.status === 'confirmed')) {
      canCancel = true;
    }

    const bookingData = booking.toJSON();

    // Parse short-time start/end labels for detail views
    if (bookingData.rateType === 'day' && bookingData.Room?.RoomType?.category !== 'cottage') {
      const m = String(bookingData.roomNotes || '').match(/Short-Time Stay \(3 Hours:\s*(\d{1,2}:\d{2}\s*[AP]M)\s*[–-]\s*(\d{1,2}:\d{2}\s*[AP]M)\)/i);
      bookingData.shortStayStartLabel = m ? m[1] : '3-Hr Short Stay';
      bookingData.shortStayEndLabel = m ? m[2] : '3-Hr Short Stay';
    }

    // Compute balance due for display (avoids needing a subtract Handlebars helper)
    if (bookingData.downPaymentPercent !== null && bookingData.downPaymentPercent !== undefined) {
      const total = parseFloat(bookingData.totalAmount || 0);
      const paid = parseFloat(bookingData.downPaymentAmount || 0);
      bookingData.balanceDue = (total - paid).toFixed(2);
    }

    // Build chronological status timeline for receipt views
    const fmtTimelineDate = (dt) => {
      if (!dt) return "";
      return new Date(dt).toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZone: "Asia/Manila"
      });
    };

    const typeMeta = {
      pending: { label: "Pending", badgeClass: "bg-amber-100 text-amber-700", dotClass: "bg-amber-100 text-amber-600", icon: "fa-clock" },
      confirmed: { label: "Confirmed", badgeClass: "bg-emerald-100 text-emerald-700", dotClass: "bg-emerald-100 text-emerald-600", icon: "fa-circle-check" },
      checked_in: { label: "Checked In", badgeClass: "bg-blue-100 text-blue-700", dotClass: "bg-blue-100 text-blue-600", icon: "fa-door-open" },
      checked_out: { label: "Checked Out", badgeClass: "bg-gray-100 text-gray-700", dotClass: "bg-gray-200 text-gray-600", icon: "fa-flag-checkered" },
      cancelled: { label: "Cancelled", badgeClass: "bg-red-100 text-red-700", dotClass: "bg-red-100 text-red-600", icon: "fa-circle-xmark" }
    };

    const notifications = await Notification.findAll({
      where: { bookingId: booking.id },
      order: [["createdAt", "ASC"]],
      raw: true
    });

    const notifByType = {};
    for (const n of notifications) {
      if (!notifByType[n.type]) notifByType[n.type] = n;
    }

    const stageOrder = ["pending", "confirmed", "checked_in", "checked_out"];
    let targetStages;
    if (booking.status === "cancelled") {
      targetStages = ["pending"];
      if (notifByType.confirmed) targetStages.push("confirmed");
      if (notifByType.checked_in) targetStages.push("checked_in");
      targetStages.push("cancelled");
    } else {
      const idx = stageOrder.indexOf(booking.status);
      targetStages = idx >= 0 ? stageOrder.slice(0, idx + 1) : ["pending"];
    }

    const defaultMessages = {
      pending: `Booking #${booking.id} was submitted (Pending).`,
      confirmed: `Booking #${booking.id} was confirmed.`,
      checked_in: `Guest checked in for Booking #${booking.id}.`,
      checked_out: booking.earlyCheckoutDate
        ? `Guest checked out early on ${booking.earlyCheckoutDate}.`
        : `Guest checked out for Booking #${booking.id}.`,
      cancelled: booking.cancellationReason
        ? `Booking #${booking.id} was cancelled. Reason: ${booking.cancellationReason}`
        : `Booking #${booking.id} was cancelled.`
    };

    const ciDate = String(booking.checkIn).slice(0, 10);
    const coDate = String(booking.earlyCheckoutDate || booking.checkOut).slice(0, 10);
    const isCottageOrDay = bookingData.Room?.RoomType?.category === "cottage" || booking.rateType === "day";
    const defaultInTime = isCottageOrDay ? "09:00:00+08:00" : "14:00:00+08:00";
    const defaultOutTime = isCottageOrDay ? "22:00:00+08:00" : "12:00:00+08:00";

    const nominalInMs = new Date(`${ciDate}T${defaultInTime}`).getTime();
    const nominalOutMs = Math.max(nominalInMs + 3 * 3600 * 1000, new Date(`${coDate}T${defaultOutTime}`).getTime());
    const createdMs = new Date(booking.createdAt).getTime();
    const updatedMs = new Date(booking.updatedAt).getTime();

    const pendingMs = createdMs <= nominalInMs
      ? createdMs
      : nominalInMs - (2 * 24 * 3600 * 1000) - (3 * 3600 * 1000); // 2 days before check-in (morning)

    const checkedInNotifMs = notifByType.checked_in ? new Date(notifByType.checked_in.createdAt).getTime() : null;
    const checkedInMs = (checkedInNotifMs && checkedInNotifMs >= pendingMs && checkedInNotifMs <= nominalOutMs)
      ? checkedInNotifMs
      : nominalInMs;

    const confirmedNotifMs = notifByType.confirmed ? new Date(notifByType.confirmed.createdAt).getTime() : null;
    const confirmedMs = (confirmedNotifMs && confirmedNotifMs >= pendingMs && confirmedNotifMs <= checkedInMs)
      ? confirmedNotifMs
      : Math.min(checkedInMs - 3600 * 1000, pendingMs + 2 * 3600 * 1000);

    const checkedOutNotifMs = notifByType.checked_out ? new Date(notifByType.checked_out.createdAt).getTime() : null;
    const checkedOutMs = (checkedOutNotifMs && checkedOutNotifMs >= checkedInMs)
      ? checkedOutNotifMs
      : (updatedMs >= checkedInMs && updatedMs <= nominalOutMs + 24 * 3600 * 1000 ? updatedMs : nominalOutMs);

    const cancelledNotifMs = notifByType.cancelled ? new Date(notifByType.cancelled.createdAt).getTime() : null;
    const cancelledMs = cancelledNotifMs ? Math.max(pendingMs, cancelledNotifMs) : Math.max(pendingMs, updatedMs);

    const stageTimestampMs = {
      pending: pendingMs,
      confirmed: confirmedMs,
      checked_in: checkedInMs,
      checked_out: checkedOutMs,
      cancelled: cancelledMs
    };

    const statusTimeline = targetStages.map((stage) => {
      const meta = typeMeta[stage] || typeMeta.pending;
      const n = notifByType[stage];
      return {
        label: meta.label,
        message: n ? n.message : defaultMessages[stage],
        timestamp: fmtTimelineDate(stageTimestampMs[stage] || booking.updatedAt),
        badgeClass: meta.badgeClass,
        dotClass: meta.dotClass,
        icon: meta.icon
      };
    });

    res.render(view, {
      title: "Booking Details | RJM Beach Resort",
      booking: bookingData,
      canCancel,
      statusTimeline
    });
  } catch (err) {
    res.status(500).send(err.message);
  }
}

export async function listBookings(req, res) {
  try {
    const bookings = await Booking.findAll({
      order: [["checkIn", "DESC"]],
      include: [
        { model: Room, include: [RoomType] },
        { model: Guest }
      ]
    });
    res.render("bookings/list", { title: "Reservations | RJM Beach Resort", bookings: bookings.map(b => b.toJSON()) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function updateBooking(req, res) {
  try {
    const { id } = req.params;
    const { status, cancellationReason, earlyCheckoutDate } = req.body;
    const role = req.session.role;
    const userId = req.session.userId;

    const booking = await Booking.findByPk(id, {
      include: [
        { model: Room, include: [RoomType] },
        { model: Guest }
      ]
    });

    if (!booking) {
      return res.status(404).json({ success: false, error: "Booking not found" });
    }

    // Ownership check: guests can only update their own bookings
    if (role !== 'admin' && role !== 'staff') {
      const guestBelongsToUser = await Guest.findOne({
        where: { id: booking.guestId, userId }
      });
      if (!guestBelongsToUser) {
        return res.status(403).json({ success: false, error: "Access denied" });
      }
      // Guests can only cancel their own pending/confirmed bookings
      const allowedGuestStatuses = ['cancelled'];
      if (!allowedGuestStatuses.includes(status)) {
        return res.status(403).json({ success: false, error: "Guests can only cancel bookings" });
      }

      // Require cancellation reason for guests
      if (!cancellationReason || cancellationReason.trim() === '') {
        return res.status(400).json({
          success: false,
          error: "Please provide a reason for cancellation."
        });
      }
    }

    // Prevent confirming/reactivating a booking whose check-in date has already passed
    if (status === 'confirmed' && (booking.status === 'pending' || booking.status === 'cancelled')) {
      const today = getManilaToday();
      const bookingCheckIn = String(booking.checkIn).slice(0, 10);
      if (bookingCheckIn < today) {
        return res.status(400).json({
          success: false,
          error: `Cannot ${booking.status === 'cancelled' ? 'reactivate' : 'confirm'} this booking — the check-in date (${bookingCheckIn}) has already passed.`
        });
      }
    }

    // When reactivating a cancelled booking, ensure the room (or Whole Resort) isn't already taken
    if (status === 'confirmed' && booking.status === 'cancelled') {
      const reqWindow = getBookingWindowMs({
        checkIn: booking.checkIn,
        checkOut: booking.checkOut,
        category: booking.Room?.RoomType?.category,
        rateType: booking.rateType,
        roomNotes: booking.roomNotes
      });
      const isWholeResort = /whole\s*resort/i.test(booking.Room?.RoomType?.name || "");
      const candidates = await Booking.findAll({
        where: {
          id: { [Op.ne]: booking.id },
          status: { [Op.notIn]: ["cancelled", "checked_out"] },
          checkIn: { [Op.lte]: booking.checkOut },
          checkOut: { [Op.gte]: booking.checkIn }
        },
        attributes: ["id", "roomId", "checkIn", "checkOut", "rateType", "roomNotes"],
        include: [{
          model: Room,
          attributes: ["id"],
          required: false,
          include: [{ model: RoomType, attributes: ["name", "category"], required: false }]
        }]
      });
      const conflict = candidates.find((b) => {
        const bIsWhole = /whole\s*resort/i.test(b.Room?.RoomType?.name || "");
        if (!isWholeResort && !bIsWhole && b.roomId !== booking.roomId) return false;
        const bWindow = getBookingWindowMs({
          checkIn: b.checkIn,
          checkOut: b.checkOut,
          category: b.Room?.RoomType?.category,
          rateType: b.rateType,
          roomNotes: b.roomNotes
        });
        return windowsOverlap(bWindow, reqWindow);
      });
      if (conflict) {
        return res.status(409).json({
          success: false,
          error: "Cannot reactivate this booking — the room (or Whole Resort) is already booked for these dates."
        });
      }
    }

    // Prevent check-in before the actual check-in date
    if (status === 'checked_in') {
      const today = getManilaToday();
      const bookingCheckIn = String(booking.checkIn).slice(0, 10);
      if (today < bookingCheckIn) {
        return res.status(400).json({
          success: false,
          error: `Cannot check in before the check-in date (${bookingCheckIn}).`
        });
      }
    }

    const hadPendingPaymentProof = status === 'confirmed' && booking.paymentStatus === 'for_verification';
    booking.status = status;
    if (status === 'confirmed') {
      booking.paymentStatus = 'paid';
      if (booking.downPaymentAmount === null || booking.downPaymentAmount === undefined) {
        const pct = booking.downPaymentPercent ?? 0;
        booking.downPaymentAmount = parseFloat(((parseFloat(booking.totalAmount || 0) * pct) / 100).toFixed(2));
      }
    }
    if (cancellationReason) booking.cancellationReason = cancellationReason;
    if (earlyCheckoutDate) booking.earlyCheckoutDate = earlyCheckoutDate;

    await booking.save();

    const statusMessages = {
      pending: `Your booking (ID: ${booking.id}) is pending approval`,
      confirmed: hadPendingPaymentProof
        ? `Your payment (${booking.paymentMethod || 'Online'} Ref: ${booking.paymentReference || 'N/A'}) for Booking #${booking.id} has been verified and your booking is confirmed!`
        : `Your booking (ID: ${booking.id}) has been confirmed!`,
      checked_in: `You have checked in for booking (ID: ${booking.id})`,
      checked_out: earlyCheckoutDate ? `You have checked out early from booking (ID: ${booking.id}) on ${earlyCheckoutDate}` : `You have checked out from booking (ID: ${booking.id})`,
      cancelled: `Your booking (ID: ${booking.id}) has been cancelled. Reason: ${cancellationReason || 'No reason provided'}`
    };

    await Notification.create({
      bookingId: booking.id,
      type: status,
      message: statusMessages[status]
    });

    // Send email if confirmed or cancelled
    if (status === 'confirmed' && booking.Guest && booking.Guest.email) {
      await emailService.sendPaymentSuccess(
        booking.Guest.email,
        booking.Guest.firstName,
        booking,
        booking.Room?.RoomType?.name
      );
    } else if (status === 'cancelled' && booking.Guest && booking.Guest.email) {
      await emailService.sendBookingCancelled(
        booking.Guest.email,
        booking.Guest.firstName,
        booking,
        cancellationReason
      );
    }

    writeAuditLog(req, {
      action: "BOOKING_STATUS_CHANGED",
      module: "bookings",
      description: `Booking #${booking.id} status changed to ${status}${cancellationReason ? ` (Reason: ${cancellationReason})` : ''}`,
      targetId: booking.id,
      targetType: "Booking",
      status: "success"
    });

    res.json({ success: true, booking });
  } catch (err) {
    console.error(`[updateBooking] Error:`, err.message);
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Update guest count (adults/children) on check-in day or before and recalculate totalAmount
 */
export async function updateBookingGuests(req, res) {
  try {
    if (req.session.role !== "admin" && req.session.role !== "staff") {
      return res.status(403).json({ success: false, error: "Access denied" });
    }

    const booking = await Booking.findByPk(req.params.id, {
      include: [{ model: Room, include: [RoomType] }]
    });
    if (!booking) {
      return res.status(404).json({ success: false, error: "Booking not found" });
    }
    if (["cancelled", "checked_out"].includes(booking.status)) {
      return res.status(400).json({ success: false, error: "Cannot edit guests on a cancelled or checked-out booking." });
    }

    const newAdults = parseInt(req.body.adults, 10);
    const newChildren = parseInt(req.body.children, 10);
    if (isNaN(newAdults) || newAdults < 1 || isNaN(newChildren) || newChildren < 0) {
      return res.status(400).json({ success: false, error: "Adults must be at least 1 and children cannot be negative." });
    }

    const rt = booking.Room?.RoomType;
    const isCottage = rt?.category === "cottage";
    let baseAmount = 0;
    if (isCottage) {
      baseAmount = parseFloat(rt?.basePricePerNight || 0);
    } else if (booking.rateType === "day") {
      baseAmount = 700;
    } else {
      const days = Math.max(1, Math.ceil((new Date(booking.checkOut) - new Date(booking.checkIn)) / (24 * 60 * 60 * 1000)));
      baseAmount = days * parseFloat(rt?.basePricePerNight || 0);
    }

    const FEE = 100;
    let extraFee = 0;
    let roomNotes = "";
    const totalGuests = newAdults + newChildren;

    if (isCottage) {
      roomNotes = `• Flat rate (9:00 AM – 10:00 PM): ₱${rt?.basePricePerNight}\n`;
      if (rt?.poolFeesIncluded === false) {
        extraFee = totalGuests * FEE;
        roomNotes += `• Entrance fees (${newAdults} adult(s) + ${newChildren} child(ren) × ₱100): ₱${extraFee}\n`;
        roomNotes += "• Entrance fees included in total.";
      } else if (/event\s*place/i.test(rt?.name || "")) {
        roomNotes += `• Entrance fees FREE for all ${totalGuests} event guest(s) (NO pool access included).`;
      } else {
        roomNotes += `• Entrance fees FREE for all ${totalGuests} guest(s) (pool access included).`;
      }
      if (/whole\s*resort|event\s*place|function\s*hall/i.test(rt?.name || "")) {
        roomNotes += "\n• Note: For reception/event bookings, guests are advised to visit the resort in person in advance to discuss event details.";
      }
    } else if (rt?.poolFeesIncluded === false) {
      roomNotes = "⚠️ Pool fees NOT INCLUDED - must be arranged separately.";
    } else {
      const FREE_GUESTS = 2;
      const freeAdults = Math.min(newAdults, FREE_GUESTS);
      const freeRemaining = Math.max(0, FREE_GUESTS - freeAdults);
      const extraAdults = Math.max(0, newAdults - freeAdults);
      const extraChildren = Math.max(0, newChildren - freeRemaining);
      extraFee = (extraAdults + extraChildren) * FEE;

      const shortLine = String(booking.roomNotes || "")
        .split("\n")
        .find((l) => /Short-Time Stay/i.test(l));
      roomNotes = shortLine ? `${shortLine}\n` : "";
      roomNotes += `✓ Entrance fee: first ${FREE_GUESTS} guests are FREE.\n`;
      if (extraFee > 0) {
        if (extraAdults > 0) roomNotes += `• +${extraAdults} extra adult(s) × ₱100 = ₱${extraAdults * FEE}\n`;
        if (extraChildren > 0) roomNotes += `• +${extraChildren} extra child(ren) × ₱100 = ₱${extraChildren * FEE}\n`;
        roomNotes += `• Extra entrance fees: ₱${extraFee} included in total.`;
      } else {
        roomNotes += `• All ${totalGuests} guest(s) covered — no extra entrance fees.`;
      }
    }

    const linkedLine = String(booking.roomNotes || "")
      .split("\n")
      .find((l) => /Linked with/i.test(l));
    if (linkedLine) roomNotes += `\n${linkedLine}`;

    const newTotal = parseFloat((baseAmount + extraFee).toFixed(2));
    booking.adults = newAdults;
    booking.children = newChildren;
    booking.totalAmount = newTotal;
    booking.roomNotes = roomNotes;
    await booking.save();

    writeAuditLog(req, {
      action: "BOOKING_GUESTS_UPDATED",
      module: "bookings",
      description: `Booking #${booking.id} guests updated to ${newAdults} adult(s), ${newChildren} child(ren); total ₱${newTotal.toFixed(2)}`,
      targetId: booking.id,
      targetType: "Booking",
      status: "success"
    });

    res.json({ success: true, adults: newAdults, children: newChildren, totalAmount: newTotal });
  } catch (err) {
    console.error("[updateBookingGuests] Error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Get customer's reservations (current and history)
 */
export async function customerReservations(req, res) {
  try {
    const userId = req.session.userId;
    if (!userId) return res.redirect("/login");

    // Find guest records associated with this user
    const guests = await Guest.findAll({
      where: { userId }
    });

    if (!guests || guests.length === 0) {
      return res.render("bookings/my-reservations", {
        title: "My Reservations | RJM Beach Resort",
        currentReservations: [],
        pastReservations: [],
        userName: req.session.userName
      });
    }

    const guestIds = guests.map(g => g.id);

    // Get all bookings for these guests
    const currentReservations = await Booking.findAll({
      where: {
        guestId: { [Op.in]: guestIds },
        status: { [Op.in]: ["pending", "confirmed", "checked_in"] }
      },
      include: [
        { model: Room, include: [RoomType] },
        { model: Guest }
      ],
      order: [["checkIn", "ASC"]]
    });

    const pastReservations = await Booking.findAll({
      where: {
        guestId: { [Op.in]: guestIds },
        status: { [Op.in]: ["checked_out", "cancelled"] }
      },
      include: [
        { model: Room, include: [RoomType] },
        { model: Guest }
      ],
      order: [["checkIn", "DESC"]]
    });

    res.render("bookings/my-reservations", {
      title: "My Reservations | RJM Beach Resort",
      currentReservations,
      pastReservations,
      userName: req.session.userName,
      today: new Date().toISOString().slice(0, 10)
    });
  } catch (err) {
    console.error(err);
    res.status(500).send(err.message);
  }
}

/**
 * Get customer's reservation history (upcoming and past bookings)
 */
export async function reservationHistory(req, res) {
  try {
    const userId = req.session.userId;
    if (!userId) return res.redirect("/login");

    // Find guest records associated with this user
    let guests = await Guest.findAll({
      where: { userId }
    });

    // If no guests found with userId, try to find unlinked guests by email and link them
    if (!guests || guests.length === 0) {
      const userEmail = req.session.userEmail;
      console.log(`[reservationHistory] No guests found for userId ${userId}. Trying to link by email: ${userEmail}`);

      if (userEmail) {
        const unlinkedGuests = await Guest.findAll({
          where: { email: userEmail, userId: null }
        });
        console.log(`[reservationHistory] Found ${unlinkedGuests.length} unlinked guests for email ${userEmail}`);

        if (unlinkedGuests.length > 0) {
          console.log(`[reservationHistory] Linking ${unlinkedGuests.length} guests to userId ${userId}`);
          for (const guest of unlinkedGuests) {
            guest.userId = userId;
            await guest.save();
          }
          guests = unlinkedGuests;
        }
      }
    }

    // If still no guests, create a fallback query by email
    let currentReservations = [];
    let pastReservations = [];
    const today = new Date().toISOString().slice(0, 10);

    if (guests && guests.length > 0) {
      const guestIds = guests.map(g => g.id);

      // Get current bookings (pending or confirmed)
      currentReservations = await Booking.findAll({
        where: {
          guestId: { [Op.in]: guestIds },
          status: { [Op.in]: ["pending", "confirmed"] }
        },
        include: [
          { model: Room, include: [RoomType] },
          { model: Guest }
        ],
        order: [["checkIn", "ASC"]]
      });

      // Get history bookings (checked out, including early checkout, and cancelled)
      pastReservations = await Booking.findAll({
        where: {
          guestId: { [Op.in]: guestIds },
          status: { [Op.in]: ["checked_out", "cancelled"] }
        },
        include: [
          { model: Room, include: [RoomType] },
          { model: Guest }
        ],
        order: [["checkIn", "DESC"]]
      });
    } else {
      // Fallback: search by user email directly
      const userEmail = req.session.userEmail;
      if (userEmail) {
        console.log(`[reservationHistory] Fallback: searching bookings by email ${userEmail}`);
        const bookingsViaEmail = await Booking.findAll({
          include: [
            {
              model: Guest,
              where: { email: userEmail }
            },
            { model: Room, include: [RoomType] }
          ]
        });

        // Link the guests to this user if not already linked
        if (bookingsViaEmail.length > 0) {
          const guestIds = [...new Set(bookingsViaEmail.map(b => b.Guest.id))];
          await Guest.update(
            { userId },
            { where: { id: { [Op.in]: guestIds } } }
          );
        }

        currentReservations = bookingsViaEmail.filter(b =>
          ["pending", "confirmed"].includes(b.status)
        ).sort((a, b) => new Date(a.checkIn) - new Date(b.checkIn));

        pastReservations = bookingsViaEmail.filter(b =>
          ["checked_out", "cancelled"].includes(b.status)
        ).sort((a, b) => new Date(b.checkIn) - new Date(a.checkIn));
      }
    }

    // Convert to plain objects and add nights calculation
    currentReservations = currentReservations.map(booking => {
      const b = booking.toJSON ? booking.toJSON() : booking;
      b.nights = Math.ceil((new Date(b.checkOut) - new Date(b.checkIn)) / (24 * 60 * 60 * 1000));
      return b;
    });

    // Convert past reservations to plain objects first
    pastReservations = pastReservations.map(booking => {
      const b = booking.toJSON ? booking.toJSON() : booking;
      b.nights = Math.ceil((new Date(b.checkOut) - new Date(b.checkIn)) / (24 * 60 * 60 * 1000));
      return b;
    });

    // Calculate statistics for past reservations - ONLY non-cancelled bookings
    const confirmedReservations = pastReservations.filter(b => b.status !== "cancelled");
    const totalStays = confirmedReservations.length;
    let totalSpent = 0;
    let totalNights = 0;
    const roomTypeCount = {};
    const stayDurations = [];

    confirmedReservations.forEach(booking => {
      totalSpent += parseFloat(booking.totalAmount) || 0;
      const nights = Math.ceil((new Date(booking.checkOut) - new Date(booking.checkIn)) / (24 * 60 * 60 * 1000));
      totalNights += nights;
      stayDurations.push(nights);

      // Count room types
      const roomTypeName = booking.Room?.RoomType?.name || "Unknown";
      roomTypeCount[roomTypeName] = (roomTypeCount[roomTypeName] || 0) + 1;
    });

    // Find most visited room type
    let mostVisitedRoomType = "N/A";
    if (Object.keys(roomTypeCount).length > 0) {
      mostVisitedRoomType = Object.keys(roomTypeCount).reduce((a, b) =>
        roomTypeCount[a] > roomTypeCount[b] ? a : b
      );
    }

    // Calculate average stay duration
    const avgStayDuration = stayDurations.length > 0
      ? (stayDurations.reduce((a, b) => a + b, 0) / stayDurations.length).toFixed(1)
      : 0;

    // Mark all unread notifications for this user's bookings as read
    try {
      const allGuestIds = (guests && guests.length > 0)
        ? guests.map(g => g.id)
        : [];
      if (allGuestIds.length > 0) {
        const bookingIds = [...currentReservations, ...pastReservations].map(b => b.id);
        if (bookingIds.length > 0) {
          await Notification.update(
            { isRead: true },
            { where: { bookingId: { [Op.in]: bookingIds }, isRead: false } }
          );
        }
      }
    } catch (markErr) {
      // Non-critical — don't block the page render
    }

    res.render("bookings/reservations", {
      title: "My Reservations | RJM Beach Resort",
      currentReservations,
      pastReservations,
      userName: req.session.userName,
      totalStays,
      totalSpent: totalSpent.toFixed(2),
      totalNights,
      totalHistoryNights: totalNights,
      totalHistoryAmount: totalSpent.toFixed(2),
      mostVisitedRoomType,
      avgStayDuration
    });
  } catch (err) {
    console.error(err);
    res.status(500).send(err.message);
  }
}

/**
 * Delete a booking permanently
 */
export async function deleteBooking(req, res) {
  try {
    const { id } = req.params;
    const role = req.session.role;
    const userId = req.session.userId;

    const booking = await Booking.findByPk(id);
    if (!booking) {
      return res.status(404).json({ success: false, error: "Booking not found" });
    }

    // Ownership check: only admin/staff can hard-delete; guests cannot delete bookings
    if (role !== 'admin' && role !== 'staff') {
      return res.status(403).json({ success: false, error: "Access denied" });
    }

    await booking.destroy();

    writeAuditLog(req, {
      action: "BOOKING_DELETED",
      module: "bookings",
      description: `Booking #${id} deleted`,
      targetId: id,
      targetType: "Booking",
      status: "success"
    });

    res.json({ success: true, message: "Booking deleted successfully" });
  } catch (err) {
    console.error(`[deleteBooking] Error:`, err.message);
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Handle Maya Webhook for payment confirmation
 */
export async function handleMayaWebhook(req, res) {
  try {
    const { requestReferenceNumber, status, paymentStatus } = req.body;

    // In Maya, successful payments usually have paymentStatus === 'PAYMENT_SUCCESS'
    if (requestReferenceNumber && paymentStatus === 'PAYMENT_SUCCESS') {
      const booking = await Booking.findByPk(requestReferenceNumber);
      if (booking && booking.paymentStatus !== 'paid') {
        booking.paymentStatus = 'paid';
        booking.status = 'confirmed';
        await booking.save();

        await Notification.create({
          bookingId: booking.id,
          type: 'confirmed',
          message: `Payment received via Maya. Your booking (ID: ${booking.id}) has been confirmed!`
        });

        // Fetch guest details for email
        const guest = await Guest.findByPk(booking.guestId);
        if (guest && guest.email) {
          await emailService.sendPaymentSuccess(guest.email, guest.firstName, booking);
        }
      }
    }

    // Always return 200 OK so Maya knows we received it
    res.status(200).send('OK');
  } catch (err) {
    console.error("Maya Webhook Error:", err);
    res.status(500).send('Error');
  }
}

/**
 * Render the Manual GCash / Maya QR Payment Page for a booking
 */
export async function manualPaymentPage(req, res) {
  try {
    const booking = await Booking.findByPk(req.params.id, {
      include: [
        { model: Room, include: [RoomType] },
        { model: Guest }
      ]
    });
    if (!booking) return res.status(404).send("Booking not found");

    // Ownership check: guests can only view their own bookings
    if (req.session.role !== 'admin' && req.session.role !== 'staff') {
      if (!booking.Guest || booking.Guest.userId !== req.session.userId) {
        return res.status(403).render("error", {
          message: "Access Denied",
          error: "You do not have permission to view this booking."
        });
      }
    }

    const role = req.session.role;
    const userId = req.session.userId;
    if (role !== 'admin' && role !== 'staff') {
      const owns = await Guest.findOne({ where: { id: booking.guestId, userId } });
      if (!owns) return res.status(403).send("Access denied");
    }

    const [setting] = await PaymentSetting.findOrCreate({
      where: { id: 1 },
      defaults: { downPaymentPercent: 100, paymentTimeoutHours: 6 }
    });

    const bookingData = booking.toJSON();
    const total = parseFloat(bookingData.totalAmount || 0);
    const amountDue = parseFloat(bookingData.downPaymentAmount || bookingData.totalAmount || 0);
    const balanceDue = Math.max(0, total - amountDue).toFixed(2);

    res.render("bookings/manual-payment", {
      title: `Pay Booking #${booking.id} | RJM Beach Resort`,
      booking: bookingData,
      setting: setting.toJSON(),
      hasAnyAccount: Boolean(setting.gcashQrImage || setting.gcashNumber || setting.mayaQrImage || setting.mayaNumber),
      amountDue: amountDue.toFixed(2),
      balanceDue,
      error: req.query.error || null
    });
  } catch (err) {
    console.error("[manualPaymentPage]", err);
    res.status(500).send(err.message);
  }
}

/**
 * Guest submits Proof of Payment (Payment Method, Reference Number, Receipt Screenshot)
 */
export async function submitPaymentProof(req, res) {
  try {
    const booking = await Booking.findByPk(req.params.id, {
      include: [{ model: Guest }]
    });
    if (!booking) return res.status(404).send("Booking not found");

    // Ownership check: guests can only view their own bookings
    if (req.session.role !== 'admin' && req.session.role !== 'staff') {
      if (!booking.Guest || booking.Guest.userId !== req.session.userId) {
        return res.status(403).render("error", {
          message: "Access Denied",
          error: "You do not have permission to view this booking."
        });
      }
    }

    const role = req.session.role;
    const userId = req.session.userId;
    if (role !== 'admin' && role !== 'staff') {
      const owns = await Guest.findOne({ where: { id: booking.guestId, userId } });
      if (!owns) return res.status(403).send("Access denied");
    }

    const { paymentMethod, paymentReference } = req.body;
    if (!paymentMethod || !paymentReference || !paymentReference.trim()) {
      return res.redirect(`/bookings/${booking.id}/pay?error=${encodeURIComponent("Please select a payment method and enter your reference number.")}`);
    }
    if (!req.file) {
      return res.redirect(`/bookings/${booking.id}/pay?error=${encodeURIComponent("Please upload a screenshot of your payment receipt.")}`);
    }

    booking.paymentMethod = paymentMethod.trim();
    booking.paymentReference = paymentReference.trim();
    booking.paymentReceipt = `/uploads/receipts/${req.file.filename}`;
    booking.paymentSubmittedAt = new Date();
    booking.paymentStatus = 'for_verification';
    await booking.save();

    await Notification.create({
      bookingId: booking.id,
      type: 'pending',
      message: `Payment proof submitted for Booking #${booking.id} (${booking.paymentMethod}, Ref: ${booking.paymentReference}). Pending admin verification.`
    });

    writeAuditLog(req, {
      action: "PAYMENT_PROOF_SUBMITTED",
      module: "bookings",
      description: `Proof of payment submitted for Booking #${booking.id} (${booking.paymentMethod} Ref: ${booking.paymentReference})`,
      targetId: booking.id,
      targetType: "Booking",
      status: "success"
    });

    res.redirect(`/bookings/${booking.id}?proof=submitted`);
  } catch (err) {
    console.error("[submitPaymentProof]", err);
    res.redirect(`/bookings/${req.params.id}/pay?error=${encodeURIComponent(err.message)}`);
  }
}

/**
 * Admin / Staff approves or rejects manual payment proof
 */
export async function verifyBookingPayment(req, res) {
  try {
    const role = req.session.role;
    if (role !== 'admin' && role !== 'staff') {
      return res.status(403).json({ success: false, error: "Access denied" });
    }

    const { action, reason } = req.body;
    const booking = await Booking.findByPk(req.params.id, {
      include: [
        { model: Room, include: [RoomType] },
        { model: Guest }
      ]
    });
    if (!booking) return res.status(404).json({ success: false, error: "Booking not found" });

    if (action === 'approve') {
      const wasPending = booking.status === 'pending';
      booking.paymentStatus = 'paid';
      if (wasPending) {
        booking.status = 'confirmed';
      }
      await booking.save();

      await Notification.create({
        bookingId: booking.id,
        type: 'confirmed',
        message: wasPending
          ? `Your payment (${booking.paymentMethod || 'Online'} Ref: ${booking.paymentReference || 'N/A'}) for Booking #${booking.id} has been verified and your booking is confirmed!`
          : `Your payment (${booking.paymentMethod || 'Online'} Ref: ${booking.paymentReference || 'N/A'}) for Booking #${booking.id} has been verified and confirmed!`
      });

      if (booking.Guest?.email) {
        await emailService.sendPaymentSuccess(
          booking.Guest.email,
          booking.Guest.firstName,
          booking,
          booking.Room?.RoomType?.name
        );
      }

      writeAuditLog(req, {
        action: "PAYMENT_APPROVED",
        module: "bookings",
        description: `Approved manual payment for Booking #${booking.id} (${booking.paymentMethod || ''} Ref: ${booking.paymentReference || ''})`,
        targetId: booking.id,
        targetType: "Booking",
        status: "success"
      });

      return res.json({ success: true, booking });
    }

    if (action === 'reject') {
      booking.paymentStatus = 'unpaid';
      await booking.save();

      await Notification.create({
        bookingId: booking.id,
        type: 'pending',
        message: `Your payment proof for Booking #${booking.id} could not be verified${reason ? `: ${reason}` : ''}. Please re-submit a valid receipt.`
      });

      writeAuditLog(req, {
        action: "PAYMENT_REJECTED",
        module: "bookings",
        description: `Rejected payment proof for Booking #${booking.id}${reason ? ` (${reason})` : ''}`,
        targetId: booking.id,
        targetType: "Booking",
        status: "warning"
      });

      return res.json({ success: true, booking });
    }

    return res.status(400).json({ success: false, error: "Invalid action" });
  } catch (err) {
    console.error("[verifyBookingPayment]", err);
    res.status(500).json({ success: false, error: err.message });
  }
}
