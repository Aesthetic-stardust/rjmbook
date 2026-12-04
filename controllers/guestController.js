/*
  RJMBook — ML-Powered Resort Booking | Naruwan Resort
*/
import { Guest, Booking, Room, RoomType } from "../models/index.js";

export async function createGuest(req, res) {
  try {
    const { firstName, lastName, email, phone } = req.body;
    if (!firstName || !lastName || !email) {
      return res.status(400).json({ error: "First name, last name, and email are required" });
    }
    const guest = await Guest.create({ firstName, lastName, email, phone: phone || null });
    res.status(201).json(guest);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function findOrCreateGuest(req, res) {
  try {
    const { email, firstName, lastName, phone } = req.body;
    let guest = await Guest.findOne({ where: { email } });
    if (!guest && firstName && lastName) {
      guest = await Guest.create({ firstName, lastName, email, phone: phone || null });
    }
    if (!guest) return res.status(404).json({ error: "Guest not found" });
    res.json(guest);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function listGuests(req, res) {
  try {
    const guests = await Guest.findAll({
      order: [["lastName", "ASC"]],
      include: [{
        model: Booking,
        attributes: ["id", "checkIn", "checkOut", "status"],
        include: [{ model: Room, attributes: ["id", "roomNumber"] }]
      }]
    });
    res.render("guests/list", { title: "Guests | RJMBook", guests: guests.map(g => g.toJSON()) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function showGuest(req, res) {
  try {
    const guest = await Guest.findByPk(req.params.id, {
      include: [{
        model: Booking,
        include: [{ model: Room, include: [RoomType] }]
      }],
      order: [[Booking, "checkIn", "DESC"], [Booking, "id", "DESC"]]
    });

    if (!guest) {
      return res.status(404).render("error", {
        title: "Guest Not Found | RJMBook",
        message: "Guest not found."
      });
    }

    const guestJson = guest.toJSON();
    const bookings = (guestJson.Bookings || []).map(b => ({
      ...b,
      totalAmountFormatted: parseFloat(b.totalAmount || 0).toLocaleString("en-PH", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
      })
    }));

    const totalBookings = bookings.length;
    const activeBookings = bookings.filter(b => ["pending", "confirmed", "checked_in"].includes(b.status)).length;
    const completedBookings = bookings.filter(b => b.status === "checked_out").length;
    const totalSpent = bookings
      .filter(b => b.status !== "cancelled")
      .reduce((sum, b) => sum + parseFloat(b.totalAmount || 0), 0);

    const isStaffView = req.baseUrl === "/staff" || req.session?.role === "staff";
    res.render(isStaffView ? "staff/guest-show" : "guests/show", {
      title: `${guestJson.firstName} ${guestJson.lastName} — Guest History | RJMBook`,
      guest: guestJson,
      bookings,
      stats: {
        totalBookings,
        activeBookings,
        completedBookings,
        totalSpent: totalSpent.toLocaleString("en-PH", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2
        })
      }
    });
  } catch (err) {
    console.error("[showGuest]", err);
    res.status(500).render("error", {
      title: "Error | RJMBook",
      message: err.message
    });
  }
}
