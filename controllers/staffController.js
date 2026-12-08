/*
  RJMBook — Staff Controller
  Handles staff dashboard, reservations management, guest lookup, and walk-in booking.
*/
import { Booking, Room, RoomType, Guest, Notification, Feedback, PaymentSetting } from "../models/index.js";
import { Op, fn, col, where as sequelizeWhere } from "sequelize";

function getManilaToday() {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// ── Staff Dashboard ──────────────────────────────────────────────────────────
export async function staffDashboard(req, res) {
  try {
    const today = getManilaToday();

    const totalRooms = await Room.count();

    // Today's check-ins (confirmed bookings with checkIn = today)
    const todayCheckIns = await Booking.count({
      where: { checkIn: today, status: { [Op.in]: ["confirmed", "pending"] } }
    });

    // Today's check-outs (checked_in bookings with checkOut = today)
    const todayCheckOuts = await Booking.count({
      where: { checkOut: today, status: "checked_in" }
    });

    // Currently occupied (checked_in)
    const currentlyOccupied = await Booking.count({
      where: { status: "checked_in" }
    });

    // Pending approvals
    const pendingCount = await Booking.count({ where: { status: "pending" } });

    // Recent bookings (last 10)
    const recentBookings = await Booking.findAll({
      order: [["createdAt", "DESC"]],
      limit: 10,
      include: [
        { model: Room, include: [RoomType] },
        { model: Guest }
      ]
    });

    // Today's arrivals (full list)
    const todayArrivals = await Booking.findAll({
      where: { checkIn: today, status: { [Op.in]: ["confirmed", "pending"] } },
      include: [
        { model: Room, include: [RoomType] },
        { model: Guest }
      ],
      order: [["checkIn", "ASC"]]
    });

    // Today's departures (full list)
    const todayDepartures = await Booking.findAll({
      where: { checkOut: today, status: "checked_in" },
      include: [
        { model: Room, include: [RoomType] },
        { model: Guest }
      ],
      order: [["checkOut", "ASC"]]
    });

    const occupancyRate = totalRooms > 0 ? Math.round((currentlyOccupied / totalRooms) * 100) : 0;

    res.render("staff/dashboard", {
      title: "Staff Dashboard | RJM Beach Resort",
      staffName: req.session.userName,
      today,
      totalRooms,
      todayCheckIns,
      todayCheckOuts,
      currentlyOccupied,
      pendingCount,
      occupancyRate,
      recentBookings: recentBookings.map(b => b.toJSON()),
      todayArrivals: todayArrivals.map(b => b.toJSON()),
      todayDepartures: todayDepartures.map(b => b.toJSON())
    });
  } catch (err) {
    console.error("[staffDashboard]", err);
    res.status(500).send(err.message);
  }
}

// ── Staff Reservations ───────────────────────────────────────────────────────
export async function staffReservations(req, res) {
  try {
    const PAGE_SIZE = 15;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const statusFilter = req.query.status || 'all';

    // ── Year / month filter params (default to current month on initial load) ──
    const now = new Date();
    const isInitialLoad = req.query.year === undefined && req.query.month === undefined && req.query.day === undefined;
    const filterYear = isInitialLoad ? now.getFullYear() : (parseInt(req.query.year, 10) || null);
    const filterMonth = isInitialLoad ? (now.getMonth() + 1) : (parseInt(req.query.month, 10) || null);
    const filterDay = parseInt(req.query.day, 10) || null;
    const searchQuery = (req.query.search || '').trim();

    function buildDateWhere() {
      if (!filterYear && !filterMonth && !filterDay) return {};
      const year = filterYear || now.getFullYear();
      if (filterMonth && filterDay) {
        const maxDay = new Date(year, filterMonth, 0).getDate();
        if (filterDay > maxDay) return { id: -1 };
        const start = new Date(year, filterMonth - 1, filterDay, 0, 0, 0);
        const end = new Date(year, filterMonth - 1, filterDay, 23, 59, 59);
        return { checkIn: { [Op.between]: [start, end] } };
      }
      if (filterYear && filterMonth) {
        const start = new Date(filterYear, filterMonth - 1, 1);
        const end = new Date(filterYear, filterMonth, 0, 23, 59, 59);
        return { checkIn: { [Op.between]: [start, end] } };
      }
      if (filterYear && filterDay) {
        const start = new Date(filterYear, 0, 1);
        const end = new Date(filterYear, 11, 31, 23, 59, 59);
        return { [Op.and]: [{ checkIn: { [Op.between]: [start, end] } }, sequelizeWhere(fn('DAY', col('checkIn')), filterDay)] };
      }
      if (filterYear) {
        const start = new Date(filterYear, 0, 1);
        const end = new Date(filterYear, 11, 31, 23, 59, 59);
        return { checkIn: { [Op.between]: [start, end] } };
      }
      if (filterMonth) {
        const start = new Date(year, filterMonth - 1, 1);
        const end = new Date(year, filterMonth, 0, 23, 59, 59);
        return { checkIn: { [Op.between]: [start, end] } };
      }
      return sequelizeWhere(fn('DAY', col('checkIn')), filterDay);
    }
    const dateWhere = buildDateWhere();

    // Get sort parameters from query
    const sortBy = req.query.sortBy || 'checkIn';
    const sortOrder = req.query.sortOrder || 'DESC';
    const sortFieldMap = {
      'id': 'id',
      'guestName': 'Guest.firstName',
      'checkIn': 'checkIn',
      'checkOut': 'checkOut'
    };
    const sortField = sortFieldMap[sortBy] || 'checkIn';
    const validSortOrder = sortOrder.toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

    function buildSearchWhere(qText) {
      if (!qText) return {};
      const q = `%${qText}%`;
      const conditions = [
        { '$Guest.firstName$': { [Op.like]: q } },
        { '$Guest.lastName$': { [Op.like]: q } },
        { '$Guest.email$': { [Op.like]: q } },
        { '$Room.roomNumber$': { [Op.like]: q } },
        { '$Room.RoomType.name$': { [Op.like]: q } },
        sequelizeWhere(fn('CONCAT', col('Guest.firstName'), ' ', col('Guest.lastName')), { [Op.like]: q })
      ];
      const cleanedId = qText.replace(/^#/, '');
      if (/^\d+$/.test(cleanedId)) {
        conditions.push({ id: parseInt(cleanedId, 10) });
      }
      return { [Op.or]: conditions };
    }
    const searchWhere = buildSearchWhere(searchQuery);

    const statusWhereMap = {
      pending:    { status: 'pending' },
      confirmed:  { status: 'confirmed' },
      checked_in: { status: 'checked_in' },
      cancelled:  { status: 'cancelled' },
      completed:  { status: 'checked_out' }
    };
    const where = { ...dateWhere, ...searchWhere, ...(statusWhereMap[statusFilter] || {}) };

    const [
      totalBookings,
      confirmedCount,
      pendingCount,
      cancelledCount,
      completedCount,
      checkedInCount,
      { count: filteredTotal, rows: bookingRows },
      minRow
    ] = await Promise.all([
      Booking.count({ where: dateWhere }),
      Booking.count({ where: { ...dateWhere, status: 'confirmed' } }),
      Booking.count({ where: { ...dateWhere, status: 'pending' } }),
      Booking.count({ where: { ...dateWhere, status: 'cancelled' } }),
      Booking.count({ where: { ...dateWhere, status: 'checked_out' } }),
      Booking.count({ where: { ...dateWhere, status: 'checked_in' } }),
      Booking.findAndCountAll({
        where,
        order: [[sortField, validSortOrder]],
        limit: PAGE_SIZE,
        offset: (page - 1) * PAGE_SIZE,
        include: [
          { model: Room, include: [RoomType] },
          { model: Guest }
        ],
        subQuery: false,
        distinct: true
      }),
      Booking.findOne({ attributes: [[fn('MIN', col('checkIn')), 'minDate']], raw: true })
    ]);

    const minYear = minRow && minRow.minDate ? new Date(minRow.minDate).getFullYear() : now.getFullYear();
    const years = Array.from({ length: now.getFullYear() - minYear + 1 }, (_, i) => minYear + i).reverse();
    const days = Array.from({ length: 31 }, (_, i) => i + 1);

    const totalPages = Math.ceil(filteredTotal / PAGE_SIZE) || 1;
    const pagination = {
      total: filteredTotal,
      page,
      totalPages,
      hasPrev: page > 1,
      hasNext: page < totalPages,
      prevPage: page - 1,
      nextPage: page + 1,
      pages: Array.from({ length: totalPages }, (_, i) => ({
        num: i + 1,
        isCurrent: i + 1 === page
      }))
    };

    res.render("staff/reservations", {
      title: "Reservations | Staff Panel",
      bookings: bookingRows.map(b => b.toJSON()),
      totalBookings,
      confirmedCount,
      pendingCount,
      cancelledCount,
      completedCount,
      checkedInCount,
      pagination,
      statusFilter,
      filterYear: filterYear || '',
      filterMonth: filterMonth || '',
      filterDay: filterDay || '',
      searchQuery,
      years,
      days,
      currentSort: { sortBy, sortOrder: validSortOrder }
    });
  } catch (err) {
    console.error("[staffReservations]", err);
    res.status(500).send(err.message);
  }
}

// ── Staff Guests ─────────────────────────────────────────────────────────────
export async function staffGuests(req, res) {
  try {
    const guests = await Guest.findAll({
      order: [["lastName", "ASC"]],
      include: [{ model: Booking, attributes: ["id", "checkIn", "checkOut", "status", "totalAmount"] }]
    });

    res.render("staff/guests", {
      title: "Guest Directory | Staff Panel",
      guests: guests.map(g => g.toJSON())
    });
  } catch (err) {
    console.error("[staffGuests]", err);
    res.status(500).send(err.message);
  }
}

// ── Walk-in Booking Form ─────────────────────────────────────────────────────
export async function staffBookingForm(req, res) {
  try {
    const allRoomTypes = await RoomType.findAll({
      where: {
        category: { [Op.in]: ["room", "cottage"] },
        isAvailable: true
      },
      raw: true
    });
    
    const rooms = allRoomTypes.filter(rt => rt.category === 'room');
    const cottages = allRoomTypes.filter(rt => rt.category === 'cottage');
    const [setting] = await PaymentSetting.findOrCreate({
      where: { id: 1 },
      defaults: { downPaymentPercent: 100, paymentTimeoutHours: 6 }
    });

    res.render("staff/booking-form", {
      title: "Walk-in Booking | Staff Panel",
      rooms,
      cottages,
      downPaymentPercent: setting.downPaymentPercent ?? 100
    });
  } catch (err) {
    console.error("[staffBookingForm]", err);
    res.status(500).send(err.message);
  }
}

// ── Room Status Overview ─────────────────────────────────────────────────────
export async function staffRoomStatus(req, res) {
  try {
    const today = getManilaToday();

    const rooms = await Room.findAll({
      include: [{ model: RoomType }],
      order: [["roomNumber", "ASC"]]
    });

    // Get all active bookings to determine which rooms/cottages are occupied today
    const activeBookings = await Booking.findAll({
      where: {
        status: { [Op.in]: ["confirmed", "checked_in"] },
        checkIn: { [Op.lte]: today },
        [Op.or]: [
          { checkOut: { [Op.gt]: today } },
          { checkIn: today, checkOut: today }
        ]
      },
      include: [{ model: Guest }]
    });

    const occupiedRoomIds = new Set(activeBookings.map(b => b.roomId));
    const bookingByRoom = {};
    activeBookings.forEach(b => { bookingByRoom[b.roomId] = b.toJSON(); });

    const roomsWithStatus = rooms.map(r => {
      const rj = r.toJSON();
      rj.isOccupied = occupiedRoomIds.has(r.id);
      rj.unitAvailable = rj.isAvailable !== false && rj.RoomType?.isAvailable !== false;
      rj.currentBooking = bookingByRoom[r.id] || null;
      return rj;
    });

    const isReceptionVenue = (r) => /whole\s*resort|event\s*place/i.test(r.RoomType?.name || "");
    const roomItems = roomsWithStatus.filter(r => r.RoomType?.category !== "cottage");
    const cottageItems = roomsWithStatus.filter(r => r.RoomType?.category === "cottage" && !isReceptionVenue(r));
    const venueItems = roomsWithStatus.filter(r => r.RoomType?.category === "cottage" && isReceptionVenue(r));

    const totalRooms    = rooms.length;
    const occupiedCount = occupiedRoomIds.size;
    const availableCount = roomsWithStatus.filter(r => !r.isOccupied && r.unitAvailable).length;

    res.render("staff/room-status", {
      title: "Room/Cottage Availability | Staff Panel",
      rooms: roomsWithStatus,
      roomItems,
      cottageItems,
      venueItems,
      sections: [
        { title: "Rooms", icon: "fa-bed", iconBoxClass: "bg-indigo-100 text-indigo-700", badgeClass: "badge-info", emptyText: "No rooms found", items: roomItems },
        { title: "Cottages & Function Hall", icon: "fa-umbrella-beach", iconBoxClass: "bg-amber-100 text-amber-700", badgeClass: "badge-warning", emptyText: "No cottages found", items: cottageItems },
        { title: "Event Place & Whole Resort", icon: "fa-champagne-glasses", iconBoxClass: "bg-purple-100 text-purple-700", badgeClass: "badge-info", emptyText: "No reception venues found", items: venueItems }
      ],
      totalRooms,
      occupiedCount,
      availableCount,
      today
    });
  } catch (err) {
    console.error("[staffRoomStatus]", err);
    res.status(500).send(err.message);
  }
}

// ── Staff Reservation Calendar ───────────────────────────────────────────────
export async function staffReservationCalendar(req, res) {
  try {
    const { start, end, category } = req.query;
    
    // Default to current month if no dates provided
    const today = new Date();
    const defaultStart = start || new Date(today.getFullYear(), today.getMonth(), 1).toISOString().slice(0, 10);
    const defaultEnd = end || new Date(today.getFullYear(), today.getMonth() + 1, 0).toISOString().slice(0, 10);
    
    // Build query for bookings
    const bookingWhere = {
      status: { [Op.notIn]: ["cancelled"] }
    };
    if (start && end) {
      bookingWhere[Op.or] = [
        { checkIn: { [Op.between]: [start, end] } },
        { checkOut: { [Op.between]: [start, end] } },
        { [Op.and]: [{ checkIn: { [Op.lte]: start } }, { checkOut: { [Op.gte]: end } }] }
      ];
    }
    
    // Filter by room category if provided
    const roomTypeWhere = {};
    if (category && (category === 'room' || category === 'cottage')) {
      roomTypeWhere.category = category;
    }
    
    const bookings = await Booking.findAll({
      where: bookingWhere,
      include: [
        { 
          model: Room,
          required: Object.keys(roomTypeWhere).length > 0,
          include: [{ model: RoomType, where: Object.keys(roomTypeWhere).length > 0 ? roomTypeWhere : {}, required: Object.keys(roomTypeWhere).length > 0 }]
        },
        { model: Guest }
      ],
      order: [["checkIn", "ASC"]]
    });
    
    // Get all room types for filter dropdown
    const roomTypes = await RoomType.findAll({
      where: { category: { [Op.in]: ['room', 'cottage'] } },
      order: [['category', 'ASC'], ['name', 'ASC']]
    });
    
    // Group bookings by date (include same-day / cottage bookings where checkIn === checkOut)
    const bookingsByDate = {};
    bookings.forEach(booking => {
      const bookingData = booking.toJSON();
      const ciStr = String(booking.checkIn).slice(0, 10);
      const coStr = String(booking.checkOut).slice(0, 10);

      if (ciStr >= coStr) {
        if (!bookingsByDate[ciStr]) bookingsByDate[ciStr] = [];
        bookingsByDate[ciStr].push(bookingData);
      } else {
        const checkIn = new Date(ciStr + "T00:00:00Z");
        const checkOut = new Date(coStr + "T00:00:00Z");
        for (let d = new Date(checkIn); d < checkOut; d.setUTCDate(d.getUTCDate() + 1)) {
          const dateStr = d.toISOString().slice(0, 10);
          if (!bookingsByDate[dateStr]) bookingsByDate[dateStr] = [];
          bookingsByDate[dateStr].push(bookingData);
        }
      }
    });
    
    res.render("staff/reservation-calendar", {
      title: "Reservation Calendar | Staff Panel",
      bookings: bookings.map(b => b.toJSON()),
      bookingsByDate: JSON.stringify(bookingsByDate),
      roomTypes,
      selectedCategory: category || '',
      startDate: defaultStart,
      endDate: defaultEnd,
      today: today.toISOString().slice(0, 10),
      sessionUserName: req.session.userName
    });
  } catch (err) {
    console.error("[staffReservationCalendar]", err);
    res.status(500).send(err.message);
  }
}
