/*
  RJMBook — ML-Powered Resort Booking | Naruwan Resort
*/
import express from "express";
import { isStaff } from "../middleware/auth.js";
import { createGuest, findOrCreateGuest, listGuests, showGuest } from "../controllers/guestController.js";

const router = express.Router();
router.use(isStaff);
router.get("/", listGuests);
router.get("/:id", showGuest);
router.post("/", createGuest);
router.post("/find-or-create", findOrCreateGuest);

export default router;
