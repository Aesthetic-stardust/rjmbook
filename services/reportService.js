/*
  RJMBook Report Service
  Generates on-page printable HTML previews and PDF reports for bookings, revenue, occupancy, and guests.
*/

import { Booking, Room, RoomType, Guest, OccupancySnapshot } from "../models/index.js";
import { Op } from "sequelize";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Scoped Report CSS — works identically for both on-page preview (.report-sheet) and A4 PDF.
 */
const REPORT_CSS = `
  .report-sheet {
    font-family: 'Inter', 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
    font-size: 12.5px;
    color: #1e293b;
    background: #ffffff;
    line-height: 1.55;
  }
  .report-sheet * { box-sizing: border-box; }

  /* ── Top Branded Banner ── */
  .report-sheet .rs-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 20px;
    padding: 18px 20px;
    margin-bottom: 24px;
    background: linear-gradient(135deg, #f8fafc 0%, #f0fdfa 100%);
    border: 1px solid #e2e8f0;
    border-left: 5px solid var(--rs-accent, #0f766e);
    border-radius: 10px;
  }
  .report-sheet .rs-brand {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--rs-accent, #0f766e);
    margin-bottom: 6px;
  }
  .report-sheet .rs-brand-dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: var(--rs-accent, #0f766e);
    display: inline-block;
  }
  .report-sheet .rs-header h1 {
    font-size: 24px;
    font-weight: 800;
    color: #0f172a;
    letter-spacing: -0.4px;
    margin: 0;
  }
  .report-sheet .rs-subtitle {
    font-size: 12.5px;
    color: #64748b;
    margin-top: 4px;
  }
  .report-sheet .rs-meta {
    text-align: right;
    font-size: 11.5px;
    color: #64748b;
    line-height: 1.75;
    background: #f8fafc;
    border: 1px solid #e2e8f0;
    border-radius: 8px;
    padding: 10px 14px;
    min-width: 210px;
  }
  .report-sheet .rs-meta strong { color: #0f172a; }

  /* ── Section ── */
  .report-sheet .rs-section {
    margin: 22px 0;
    page-break-inside: avoid;
  }
  .report-sheet .rs-section-title {
    font-size: 12px;
    font-weight: 700;
    color: #0f172a;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    border-bottom: 1.5px solid #e2e8f0;
    padding-bottom: 7px;
    margin-bottom: 14px;
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .report-sheet .rs-section-note {
    font-size: 11px;
    font-weight: 500;
    color: #64748b;
    text-transform: none;
    letter-spacing: 0;
  }

  /* ── KPI Stat Cards ── */
  .report-sheet .rs-stats {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 12px;
  }
  .report-sheet .rs-stats-3 { grid-template-columns: repeat(3, 1fr); }
  .report-sheet .rs-stats-2 { grid-template-columns: repeat(2, 1fr); }
  .report-sheet .rs-stat {
    background: #f8fafc;
    border: 1px solid #e2e8f0;
    border-top: 3px solid var(--rs-accent, #0f766e);
    border-radius: 8px;
    padding: 13px 14px;
  }
  .report-sheet .rs-stat.teal   { border-top-color: #0f766e; }
  .report-sheet .rs-stat.green  { border-top-color: #059669; }
  .report-sheet .rs-stat.red    { border-top-color: #dc2626; }
  .report-sheet .rs-stat.amber  { border-top-color: #d97706; }
  .report-sheet .rs-stat.blue   { border-top-color: #2563eb; }
  .report-sheet .rs-stat.purple { border-top-color: #7c3aed; }
  .report-sheet .rs-stat-label {
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: #64748b;
  }
  .report-sheet .rs-stat-value {
    font-size: 20px;
    font-weight: 800;
    color: #0f172a;
    margin-top: 5px;
    line-height: 1.2;
  }
  .report-sheet .rs-stat-sub {
    font-size: 10.5px;
    color: #94a3b8;
    margin-top: 3px;
  }

  /* ── Two-column layout ── */
  .report-sheet .rs-two-col {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 16px;
  }

  /* ── Tables ── */
  .report-sheet table {
    width: 100%;
    border-collapse: collapse;
    font-size: 11.5px;
    border: 1px solid #e2e8f0;
    border-radius: 8px;
    overflow: hidden;
  }
  .report-sheet thead th {
    background: #0f172a;
    color: #ffffff;
    padding: 9px 11px;
    text-align: left;
    font-weight: 600;
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .report-sheet thead th.num,
  .report-sheet tbody td.num { text-align: right; }
  .report-sheet thead th.ctr,
  .report-sheet tbody td.ctr { text-align: center; }
  .report-sheet tbody td {
    padding: 8px 11px;
    border-bottom: 1px solid #f1f5f9;
    vertical-align: middle;
    color: #334155;
  }
  .report-sheet tbody tr:nth-child(even) { background: #f8fafc; }
  .report-sheet tbody tr:last-child td { border-bottom: none; }

  /* ── Status badges ── */
  .report-sheet .rs-badge {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 9.5px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    white-space: nowrap;
  }
  .report-sheet .badge-confirmed        { background: #dcfce7; color: #166534; }
  .report-sheet .badge-pending          { background: #fef9c3; color: #854d0e; }
  .report-sheet .badge-checked_in       { background: #dbeafe; color: #1e40af; }
  .report-sheet .badge-checked_out      { background: #ede9fe; color: #5b21b6; }
  .report-sheet .badge-cancelled        { background: #fee2e2; color: #991b1b; }
  .report-sheet .badge-paid             { background: #dcfce7; color: #166534; }
  .report-sheet .badge-for_verification { background: #fef3c7; color: #92400e; }
  .report-sheet .badge-unpaid           { background: #fee2e2; color: #991b1b; }
  .report-sheet .badge-failed           { background: #fee2e2; color: #991b1b; }
  .report-sheet .badge-refunded         { background: #f1f5f9; color: #475569; }

  /* ── Progress / distribution bar ── */
  .report-sheet .rs-bar-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .report-sheet .rs-bar-wrap {
    background: #e2e8f0;
    border-radius: 999px;
    height: 7px;
    flex: 1;
    overflow: hidden;
  }
  .report-sheet .rs-bar-fill {
    background: var(--rs-accent, #0f766e);
    border-radius: 999px;
    height: 7px;
  }

  /* ── Empty state ── */
  .report-sheet .rs-empty {
    text-align: center;
    color: #94a3b8;
    padding: 24px 12px;
    font-style: italic;
  }

  /* ── Footer ── */
  .report-sheet .rs-footer {
    margin-top: 32px;
    padding-top: 12px;
    border-top: 1px solid #e2e8f0;
    display: flex;
    justify-content: space-between;
    font-size: 10px;
    color: #94a3b8;
  }

  @media (max-width: 768px) {
    .report-sheet .rs-header { flex-direction: column; }
    .report-sheet .rs-meta { text-align: left; width: 100%; }
    .report-sheet .rs-stats,
    .report-sheet .rs-stats-3,
    .report-sheet .rs-stats-2,
    .report-sheet .rs-two-col { grid-template-columns: 1fr 1fr; }
  }
`;

export class ReportService {
  constructor() {
    this.reportsDir = path.join(__dirname, "../reports");
    this.ensureReportsDirectory();
  }

  ensureReportsDirectory() {
    if (!fs.existsSync(this.reportsDir)) {
      fs.mkdirSync(this.reportsDir, { recursive: true });
    }
  }

  /**
   * Normalize start/end date inputs into YYYY-MM-DD strings (for DATEONLY columns)
   * and full-day Date objects (for timestamp columns).
   */
  resolveDateRange(startDate = null, endDate = null, defaultDays = 90) {
    const pad = (n) => String(n).padStart(2, "0");
    const toDateStr = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

    const now = new Date();
    const fallbackStart = new Date(now.getTime() - defaultDays * 24 * 60 * 60 * 1000);

    const startStr = startDate && /^\d{4}-\d{2}-\d{2}/.test(startDate)
      ? startDate.slice(0, 10)
      : toDateStr(fallbackStart);

    const endStr = endDate && /^\d{4}-\d{2}-\d{2}/.test(endDate)
      ? endDate.slice(0, 10)
      : toDateStr(now);

    const [sy, sm, sd] = startStr.split("-").map(Number);
    const [ey, em, ed] = endStr.split("-").map(Number);

    const startObj = new Date(sy, sm - 1, sd, 0, 0, 0, 0);
    const endObj = new Date(ey, em - 1, ed, 23, 59, 59, 999);

    return { startStr, endStr, startObj, endObj };
  }

  formatCurrency(amount) {
    return new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(Number(amount) || 0);
  }

  formatDate(date) {
    if (!date) return "N/A";
    const d = typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date)
      ? new Date(`${date}T00:00:00`)
      : new Date(date);
    return d.toLocaleDateString("en-PH", { year: "numeric", month: "long", day: "numeric" });
  }

  formatDateShort(date) {
    if (!date) return "N/A";
    const d = typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date)
      ? new Date(`${date}T00:00:00`)
      : new Date(date);
    return d.toLocaleDateString("en-PH", { year: "numeric", month: "short", day: "numeric" });
  }

  escapeHtml(str) {
    if (str == null) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /** Wrap report sheet HTML for standalone PDF rendering */
  wrapHtml(title, accentColor, sheetHtml) {
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>${this.escapeHtml(title)}</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { background: #fff; padding: 32px 36px; }
    ${REPORT_CSS}
    .report-sheet { --rs-accent: ${accentColor}; }
  </style>
</head>
<body>${sheetHtml}</body>
</html>`;
  }

  /** Return either on-page preview payload or generated PDF payload */
  async buildResult({ reportType, title, accentColor, periodLabel, sheetHtml, filename, preview = false }) {
    if (preview) {
      return {
        success: true,
        reportType,
        title,
        accentColor,
        periodLabel,
        css: REPORT_CSS,
        html: sheetHtml
      };
    }
    return this.htmlToPdf(this.wrapHtml(title, accentColor, sheetHtml), filename);
  }

  /* ─────────────────────────────────────────────
     1. BOOKING REPORT
  ───────────────────────────────────────────── */
  async generateBookingReport(startDate = null, endDate = null, options = {}) {
    try {
      const { startStr, endStr } = this.resolveDateRange(startDate, endDate, 90);
      const periodLabel = `${this.formatDateShort(startStr)} – ${this.formatDateShort(endStr)}`;

      const bookings = await Booking.findAll({
        where: { checkIn: { [Op.between]: [startStr, endStr] } },
        include: [
          { model: Guest, attributes: ["firstName", "lastName", "email", "phone"], required: false },
          {
            model: Room, attributes: ["roomNumber"], required: false,
            include: [{ model: RoomType, attributes: ["name", "category"], required: false }]
          }
        ],
        order: [["checkIn", "DESC"], ["id", "DESC"]],
        limit: 500,
        raw: false,
        subQuery: false
      });

      const total = bookings.length;
      const confirmed = bookings.filter(b => b.status === "confirmed").length;
      const checkedIn = bookings.filter(b => b.status === "checked_in").length;
      const checkedOut = bookings.filter(b => b.status === "checked_out").length;
      const cancelled = bookings.filter(b => b.status === "cancelled").length;
      const pending = bookings.filter(b => b.status === "pending").length;

      const paid = bookings.filter(b => b.paymentStatus === "paid").length;
      const forVerification = bookings.filter(b => b.paymentStatus === "for_verification").length;
      const unpaid = bookings.filter(b => b.paymentStatus === "unpaid").length;
      const refunded = bookings.filter(b => b.paymentStatus === "refunded").length;

      const activeBookings = bookings.filter(b => ["confirmed", "checked_in", "checked_out"].includes(b.status));
      const totalRevenue = activeBookings.reduce((s, b) => s + (parseFloat(b.totalAmount) || 0), 0);

      const roomTypeMap = {};
      bookings.forEach(b => {
        const key = b.Room?.RoomType?.name || "Unassigned";
        if (!roomTypeMap[key]) roomTypeMap[key] = { count: 0, revenue: 0 };
        roomTypeMap[key].count++;
        if (b.status !== "cancelled") {
          roomTypeMap[key].revenue += parseFloat(b.totalAmount) || 0;
        }
      });

      const roomTypeRows = Object.entries(roomTypeMap)
        .sort((a, b) => b[1].count - a[1].count)
        .map(([name, d]) => {
          const share = total > 0 ? ((d.count / total) * 100).toFixed(1) : "0.0";
          return `
            <tr>
              <td><strong>${this.escapeHtml(name)}</strong></td>
              <td class="ctr">${d.count}</td>
              <td>
                <div class="rs-bar-row">
                  <div class="rs-bar-wrap"><div class="rs-bar-fill" style="width:${share}%;"></div></div>
                  <span style="min-width:44px;text-align:right;">${share}%</span>
                </div>
              </td>
              <td class="num">${this.formatCurrency(d.revenue)}</td>
            </tr>`;
        }).join("");

      const cancelReasons = bookings
        .filter(b => b.status === "cancelled")
        .slice(0, 10)
        .map(b => `
          <tr>
            <td>${b.Guest ? this.escapeHtml(`${b.Guest.firstName} ${b.Guest.lastName}`) : "Walk-in"}</td>
            <td>${this.formatDateShort(b.checkIn)}</td>
            <td>${this.escapeHtml(b.cancellationReason || "No reason provided")}</td>
          </tr>`).join("");

      const bookingRows = bookings.slice(0, 150).map(b => `
        <tr>
          <td style="color:#64748b;font-weight:600;">#${b.id}</td>
          <td>${b.Guest ? this.escapeHtml(`${b.Guest.firstName} ${b.Guest.lastName}`) : "Walk-in"}</td>
          <td>${this.escapeHtml(b.Room?.roomNumber || "N/A")}</td>
          <td>${this.escapeHtml(b.Room?.RoomType?.name || "N/A")}</td>
          <td>${this.formatDateShort(b.checkIn)}</td>
          <td>${this.formatDateShort(b.checkOut)}</td>
          <td class="ctr">${(b.adults || 0) + (b.children || 0)}</td>
          <td class="num"><strong>${this.formatCurrency(b.totalAmount)}</strong></td>
          <td class="ctr"><span class="rs-badge badge-${b.status}">${b.status.replace("_", " ")}</span></td>
          <td class="ctr"><span class="rs-badge badge-${b.paymentStatus}">${b.paymentStatus.replace("_", " ")}</span></td>
        </tr>`).join("");

      const sheetHtml = `
        <div class="report-sheet" style="--rs-accent:#059669;">
          <div class="rs-header">
            <div>
              <div class="rs-brand"><span class="rs-brand-dot"></span>RJMBook • RJM Beach Resort</div>
              <h1>Booking Report</h1>
              <div class="rs-subtitle">Reservations, room assignments, and booking status summary</div>
            </div>
            <div class="rs-meta">
              <div><strong>Period:</strong> ${periodLabel}</div>
              <div><strong>Generated:</strong> ${this.formatDate(new Date())}</div>
              <div><strong>Total Records:</strong> ${total}</div>
            </div>
          </div>

          <div class="rs-section">
            <div class="rs-section-title">Booking Overview</div>
            <div class="rs-stats">
              <div class="rs-stat green"><div class="rs-stat-label">Total Bookings</div><div class="rs-stat-value">${total}</div><div class="rs-stat-sub">in selected period</div></div>
              <div class="rs-stat teal"><div class="rs-stat-label">Confirmed &amp; Active</div><div class="rs-stat-value">${confirmed + checkedIn + checkedOut}</div><div class="rs-stat-sub">${checkedIn} in-house • ${checkedOut} completed</div></div>
              <div class="rs-stat amber"><div class="rs-stat-label">Pending</div><div class="rs-stat-value">${pending}</div><div class="rs-stat-sub">awaiting confirmation</div></div>
              <div class="rs-stat red"><div class="rs-stat-label">Cancelled</div><div class="rs-stat-value">${cancelled}</div><div class="rs-stat-sub">${total > 0 ? ((cancelled / total) * 100).toFixed(1) : "0.0"}% cancellation rate</div></div>
            </div>
          </div>

          <div class="rs-two-col">
            <div class="rs-section" style="margin:0;">
              <div class="rs-section-title">Payment Breakdown</div>
              <div class="rs-stats rs-stats-2">
                <div class="rs-stat green"><div class="rs-stat-label">Paid</div><div class="rs-stat-value">${paid}</div></div>
                <div class="rs-stat amber"><div class="rs-stat-label">For Verification</div><div class="rs-stat-value">${forVerification}</div></div>
                <div class="rs-stat red"><div class="rs-stat-label">Unpaid</div><div class="rs-stat-value">${unpaid}</div></div>
                <div class="rs-stat"><div class="rs-stat-label">Refunded</div><div class="rs-stat-value">${refunded}</div></div>
              </div>
            </div>
            <div class="rs-section" style="margin:0;">
              <div class="rs-section-title">Active Booking Value</div>
              <div class="rs-stats rs-stats-2">
                <div class="rs-stat blue"><div class="rs-stat-label">Active Revenue</div><div class="rs-stat-value" style="font-size:17px;">${this.formatCurrency(totalRevenue)}</div><div class="rs-stat-sub">${activeBookings.length} active bookings</div></div>
                <div class="rs-stat purple"><div class="rs-stat-label">Avg per Active Booking</div><div class="rs-stat-value" style="font-size:17px;">${this.formatCurrency(activeBookings.length > 0 ? totalRevenue / activeBookings.length : 0)}</div><div class="rs-stat-sub">excluding cancelled</div></div>
              </div>
            </div>
          </div>

          <div class="rs-section">
            <div class="rs-section-title">Bookings by Room / Cottage Type</div>
            <table>
              <thead><tr><th>Room / Cottage Type</th><th class="ctr">Bookings</th><th>Share</th><th class="num">Revenue</th></tr></thead>
              <tbody>${roomTypeRows || `<tr><td colspan="4" class="rs-empty">No bookings found for this period.</td></tr>`}</tbody>
            </table>
          </div>

          ${cancelled > 0 ? `
          <div class="rs-section">
            <div class="rs-section-title">Cancellation Log <span class="rs-section-note">Latest ${Math.min(cancelled, 10)}</span></div>
            <table>
              <thead><tr><th>Guest</th><th>Check-in</th><th>Reason</th></tr></thead>
              <tbody>${cancelReasons}</tbody>
            </table>
          </div>` : ""}

          <div class="rs-section">
            <div class="rs-section-title">Booking Details <span class="rs-section-note">Showing ${Math.min(total, 150)} of ${total}</span></div>
            <table>
              <thead>
                <tr>
                  <th>ID</th><th>Guest</th><th>Room</th><th>Type</th>
                  <th>Check-in</th><th>Check-out</th><th class="ctr">Pax</th><th class="num">Amount</th>
                  <th class="ctr">Status</th><th class="ctr">Payment</th>
                </tr>
              </thead>
              <tbody>${bookingRows || `<tr><td colspan="10" class="rs-empty">No booking records found for this date range.</td></tr>`}</tbody>
            </table>
          </div>

          <div class="rs-footer">
            <span>RJM Beach Resort · Bansud, Oriental Mindoro — Official Booking Report</span>
            <span>Period: ${periodLabel}</span>
          </div>
        </div>`;

      return this.buildResult({
        reportType: "booking",
        title: "Booking Report",
        accentColor: "#059669",
        periodLabel,
        sheetHtml,
        filename: "booking-report",
        preview: Boolean(options.preview)
      });
    } catch (error) {
      console.error("Booking report generation error:", error);
      return { success: false, error: error.message };
    }
  }

  /* ─────────────────────────────────────────────
     2. REVENUE REPORT
  ───────────────────────────────────────────── */
  async generateRevenueReport(startDate = null, endDate = null, options = {}) {
    try {
      const { startStr, endStr } = this.resolveDateRange(startDate, endDate, 90);
      const periodLabel = `${this.formatDateShort(startStr)} – ${this.formatDateShort(endStr)}`;

      const bookings = await Booking.findAll({
        where: {
          status: { [Op.in]: ["confirmed", "checked_in", "checked_out"] },
          checkIn: { [Op.between]: [startStr, endStr] }
        },
        include: [
          {
            model: Room, attributes: ["roomNumber"], required: false,
            include: [{ model: RoomType, attributes: ["name", "category", "basePricePerNight"], required: false }]
          }
        ],
        order: [["checkIn", "ASC"]],
        raw: false
      });

      const totalRevenue = bookings.reduce((s, b) => s + (parseFloat(b.totalAmount) || 0), 0);
      const paidRevenue = bookings.filter(b => b.paymentStatus === "paid").reduce((s, b) => s + (parseFloat(b.totalAmount) || 0), 0);
      const pendingVerifyRevenue = bookings.filter(b => b.paymentStatus === "for_verification").reduce((s, b) => s + (parseFloat(b.totalAmount) || 0), 0);
      const unpaidRevenue = bookings.filter(b => b.paymentStatus === "unpaid").reduce((s, b) => s + (parseFloat(b.totalAmount) || 0), 0);
      const avgBooking = bookings.length > 0 ? totalRevenue / bookings.length : 0;
      const collectionRate = totalRevenue > 0 ? ((paidRevenue / totalRevenue) * 100).toFixed(1) : "0.0";

      // Daily revenue breakdown
      const dailyMap = {};
      bookings.forEach(b => {
        const d = String(b.checkIn).slice(0, 10);
        if (!dailyMap[d]) dailyMap[d] = { revenue: 0, paid: 0, count: 0 };
        const amt = parseFloat(b.totalAmount) || 0;
        dailyMap[d].revenue += amt;
        if (b.paymentStatus === "paid") dailyMap[d].paid += amt;
        dailyMap[d].count++;
      });

      const dailySorted = Object.entries(dailyMap).sort(([a], [b]) => a.localeCompare(b));
      const maxDay = Math.max(...dailySorted.map(([, v]) => v.revenue), 1);

      const dailyRows = dailySorted.map(([date, v]) => `
        <tr>
          <td><strong>${this.formatDateShort(date)}</strong></td>
          <td class="ctr">${v.count}</td>
          <td class="num">${this.formatCurrency(v.paid)}</td>
          <td>
            <div class="rs-bar-row">
              <div class="rs-bar-wrap"><div class="rs-bar-fill" style="width:${((v.revenue / maxDay) * 100).toFixed(1)}%;"></div></div>
              <span style="min-width:95px;text-align:right;font-weight:700;">${this.formatCurrency(v.revenue)}</span>
            </div>
          </td>
        </tr>`).join("");

      // Revenue by room/cottage type
      const typeMap = {};
      bookings.forEach(b => {
        const key = b.Room?.RoomType?.name || "Unassigned";
        const cat = b.Room?.RoomType?.category || "—";
        if (!typeMap[key]) typeMap[key] = { category: cat, count: 0, revenue: 0 };
        typeMap[key].count++;
        typeMap[key].revenue += parseFloat(b.totalAmount) || 0;
      });

      const typeRows = Object.entries(typeMap)
        .sort((a, b) => b[1].revenue - a[1].revenue)
        .map(([name, d]) => {
          const share = totalRevenue > 0 ? ((d.revenue / totalRevenue) * 100).toFixed(1) : "0.0";
          return `
            <tr>
              <td><strong>${this.escapeHtml(name)}</strong></td>
              <td style="text-transform:capitalize;">${this.escapeHtml(d.category)}</td>
              <td class="ctr">${d.count}</td>
              <td class="num"><strong>${this.formatCurrency(d.revenue)}</strong></td>
              <td>
                <div class="rs-bar-row">
                  <div class="rs-bar-wrap"><div class="rs-bar-fill" style="width:${share}%;"></div></div>
                  <span style="min-width:44px;text-align:right;">${share}%</span>
                </div>
              </td>
            </tr>`;
        }).join("");

      const transactionRows = overlappingBookings.slice(0, 150).map(b => {
        const guestName = b.Guest ? `${b.Guest.firstName || ""} ${b.Guest.lastName || ""}`.trim() : "Guest";
        const roomLabel = b.Room ? `${b.Room.roomNumber || ""} (${b.Room.RoomType?.name || ""})` : "Unassigned";
        const payStatus = b.paymentStatus || "unpaid";
        const payClass = payStatus === "paid" ? "paid" : payStatus === "for_verification" ? "confirmed" : "unpaid";
        return `
          <tr>
            <td><strong>#${b.id}</strong></td>
            <td>${this.escapeHtml(guestName)}</td>
            <td>${this.escapeHtml(roomLabel)}</td>
            <td>${this.formatDateShort(b.checkIn)}</td>
            <td>${this.escapeHtml(b.paymentMethod || "—")}</td>
            <td class="ctr"><span class="rs-badge ${payClass}">${this.escapeHtml(payStatus.replace("_", " "))}</span></td>
            <td class="num"><strong>${this.formatCurrency(b.totalAmount)}</strong></td>
          </tr>`;
      }).join("");

      const sheetHtml = `
        <div class="report-sheet" style="--rs-accent:#d97706;">
          <div class="rs-header">
            <div>
              <div class="rs-brand"><span class="rs-brand-dot"></span>RJMBook • RJM Beach Resort</div>
              <h1>Revenue Report</h1>
              <div class="rs-subtitle">Financial performance, payment collection, and daily revenue breakdown</div>
            </div>
            <div class="rs-meta">
              <div><strong>Period:</strong> ${periodLabel}</div>
              <div><strong>Generated:</strong> ${this.formatDate(new Date())}</div>
              <div><strong>Active Bookings:</strong> ${bookings.length}</div>
            </div>
          </div>

          <div class="rs-section">
            <div class="rs-section-title">Revenue Overview</div>
            <div class="rs-stats">
              <div class="rs-stat amber"><div class="rs-stat-label">Gross Revenue</div><div class="rs-stat-value" style="font-size:17px;">${this.formatCurrency(totalRevenue)}</div><div class="rs-stat-sub">confirmed, active &amp; checked out</div></div>
              <div class="rs-stat green"><div class="rs-stat-label">Collected (Paid)</div><div class="rs-stat-value" style="font-size:17px;">${this.formatCurrency(paidRevenue)}</div><div class="rs-stat-sub">${collectionRate}% collection rate</div></div>
              <div class="rs-stat red"><div class="rs-stat-label">Outstanding</div><div class="rs-stat-value" style="font-size:17px;">${this.formatCurrency(unpaidRevenue + pendingVerifyRevenue)}</div><div class="rs-stat-sub">${this.formatCurrency(pendingVerifyRevenue)} verifying</div></div>
              <div class="rs-stat blue"><div class="rs-stat-label">Avg Booking Value</div><div class="rs-stat-value" style="font-size:17px;">${this.formatCurrency(avgBooking)}</div><div class="rs-stat-sub">across ${bookings.length} bookings</div></div>
            </div>
          </div>

          <div class="rs-section">
            <div class="rs-section-title">Revenue by Room / Cottage Type</div>
            <table>
              <thead>
                <tr><th>Type</th><th>Category</th><th class="ctr">Bookings</th><th class="num">Revenue</th><th>Share</th></tr>
              </thead>
              <tbody>${typeRows || `<tr><td colspan="5" class="rs-empty">No revenue records found for this period.</td></tr>`}</tbody>
            </table>
          </div>

          <div class="rs-section">
            <div class="rs-section-title">Daily Revenue Breakdown</div>
            <table>
              <thead>
                <tr><th>Date</th><th class="ctr">Bookings</th><th class="num">Paid</th><th>Gross Revenue</th></tr>
              </thead>
              <tbody>${dailyRows || `<tr><td colspan="4" class="rs-empty">No daily revenue data for this period.</td></tr>`}</tbody>
            </table>
          </div>

          <div class="rs-section">
            <div class="rs-section-title">Transaction Details <span class="rs-section-note">Showing ${Math.min(bookings.length, 150)} of ${bookings.length}</span></div>
            <table>
              <thead>
                <tr><th>ID</th><th>Guest</th><th>Room / Cottage</th><th>Check-in</th><th>Method</th><th class="ctr">Payment</th><th class="num">Amount</th></tr>
              </thead>
              <tbody>${transactionRows || `<tr><td colspan="7" class="rs-empty">No transactions found for this period.</td></tr>`}</tbody>
            </table>
          </div>

          <div class="rs-footer">
            <span>RJM Beach Resort · Bansud, Oriental Mindoro — Financial Summary</span>
            <span>Period: ${periodLabel}</span>
          </div>
        </div>`;

      return this.buildResult({
        reportType: "revenue",
        title: "Revenue Report",
        accentColor: "#d97706",
        periodLabel,
        sheetHtml,
        filename: "revenue-report",
        preview: Boolean(options.preview)
      });
    } catch (error) {
      console.error("Revenue report generation error:", error);
      return { success: false, error: error.message };
    }
  }

  /* ─────────────────────────────────────────────
     3. OCCUPANCY REPORT
  ───────────────────────────────────────────── */
  async generateOccupancyReport(startDate = null, endDate = null, options = {}) {
    try {
      const { startStr, endStr, startObj, endObj } = this.resolveDateRange(startDate, endDate, 30);
      const periodLabel = `${this.formatDateShort(startStr)} – ${this.formatDateShort(endStr)}`;

      const [snapshots, totalRooms, overlappingBookings] = await Promise.all([
        OccupancySnapshot.findAll({
          where: { date: { [Op.between]: [startStr, endStr] } },
          order: [["date", "ASC"]],
          raw: true
        }),
        Room.count(),
        Booking.findAll({
          where: {
            status: { [Op.in]: ["confirmed", "checked_in", "checked_out"] },
            checkIn: { [Op.lte]: endStr },
            checkOut: { [Op.gte]: startStr }
          },
          include: [
            { model: Guest, attributes: ["firstName", "lastName"], required: false },
            {
              model: Room, attributes: ["id", "roomNumber"], required: false,
              include: [{ model: RoomType, attributes: ["name", "category"], required: false }]
            }
          ],
          raw: false
        })
      ]);

      // Use OccupancySnapshot when available, otherwise compute daily occupancy live from bookings
      let dailySeries = snapshots.map(s => ({
        date: String(s.date).slice(0, 10),
        occupiedRooms: Number(s.occupiedRooms) || 0,
        totalRooms: Number(s.totalRooms) || totalRooms,
        occupancyRate: parseFloat(s.occupancyRate) || 0
      }));

      let dataSourceNote = "From daily snapshots";
      if (dailySeries.length === 0 && totalRooms > 0) {
        dataSourceNote = "Computed live from bookings";
        const diffDays = Math.min(Math.max(Math.round((endObj - startObj) / (1000 * 60 * 60 * 24)) + 1, 1), 90);
        const pad = (n) => String(n).padStart(2, "0");

        for (let i = 0; i < diffDays; i++) {
          const d = new Date(startObj.getFullYear(), startObj.getMonth(), startObj.getDate() + i);
          const dStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
          const occupiedRoomIds = new Set();

          overlappingBookings.forEach(b => {
            const ci = String(b.checkIn).slice(0, 10);
            const co = String(b.checkOut).slice(0, 10);
            if (ci <= dStr && (co > dStr || ci === co && ci === dStr)) {
              if (b.roomId) occupiedRoomIds.add(b.roomId);
            }
          });

          const occupied = occupiedRoomIds.size;
          const rate = totalRooms > 0 ? (occupied / totalRooms) * 100 : 0;
          dailySeries.push({
            date: dStr,
            occupiedRooms: occupied,
            totalRooms,
            occupancyRate: Number(rate.toFixed(2))
          });
        }
      }

      const rates = dailySeries.map(s => s.occupancyRate);
      const avgOccupancy = rates.length > 0 ? rates.reduce((a, b) => a + b, 0) / rates.length : 0;
      const peakRate = rates.length > 0 ? Math.max(...rates) : 0;
      const lowestRate = rates.length > 0 ? Math.min(...rates) : 0;
      const peakDay = dailySeries.find(s => s.occupancyRate === peakRate);
      const lowestDay = dailySeries.find(s => s.occupancyRate === lowestRate);
      const daysAbove50 = rates.filter(r => r >= 50).length;

      // Per room-type utilization in period
      const typeBookings = {};
      overlappingBookings.forEach(b => {
        const key = b.Room?.RoomType?.name || "Unassigned";
        const cat = b.Room?.RoomType?.category || "—";
        if (!typeBookings[key]) typeBookings[key] = { category: cat, count: 0 };
        typeBookings[key].count++;
      });

      const typeRows = Object.entries(typeBookings)
        .sort((a, b) => b[1].count - a[1].count)
        .map(([name, d]) => {
          const share = overlappingBookings.length > 0
            ? ((d.count / overlappingBookings.length) * 100).toFixed(1)
            : "0.0";
          return `
            <tr>
              <td><strong>${this.escapeHtml(name)}</strong></td>
              <td style="text-transform:capitalize;">${this.escapeHtml(d.category)}</td>
              <td class="ctr">${d.count}</td>
              <td>
                <div class="rs-bar-row">
                  <div class="rs-bar-wrap"><div class="rs-bar-fill" style="width:${share}%;"></div></div>
                  <span style="min-width:44px;text-align:right;">${share}%</span>
                </div>
              </td>
            </tr>`;
        }).join("");

      const transactionRows = overlappingBookings.slice(0, 150).map(b => {
        const guestName = b.Guest ? `${b.Guest.firstName || ""} ${b.Guest.lastName || ""}`.trim() : "Guest";
        const roomLabel = b.Room ? `${b.Room.roomNumber || ""} (${b.Room.RoomType?.name || ""})` : "Unassigned";
        const payStatus = b.paymentStatus || "unpaid";
        const payClass = payStatus === "paid" ? "paid" : payStatus === "for_verification" ? "confirmed" : "unpaid";
        return `
          <tr>
            <td><strong>#${b.id}</strong></td>
            <td>${this.escapeHtml(guestName)}</td>
            <td>${this.escapeHtml(roomLabel)}</td>
            <td>${this.formatDateShort(b.checkIn)}</td>
            <td>${this.escapeHtml(b.paymentMethod || "—")}</td>
            <td class="ctr"><span class="rs-badge ${payClass}">${this.escapeHtml(payStatus.replace("_", " "))}</span></td>
            <td class="num"><strong>${this.formatCurrency(b.totalAmount)}</strong></td>
          </tr>`;
      }).join("");

      const snapshotRows = dailySeries.map(s => {
        const rate = s.occupancyRate;
        const avail = Math.max((s.totalRooms || totalRooms) - s.occupiedRooms, 0);
        const barColor = rate >= 80 ? "#dc2626" : rate >= 50 ? "#d97706" : "#059669";
        return `
          <tr>
            <td><strong>${this.formatDateShort(s.date)}</strong></td>
            <td class="ctr">${s.occupiedRooms}</td>
            <td class="ctr">${avail}</td>
            <td>
              <div class="rs-bar-row">
                <div class="rs-bar-wrap"><div class="rs-bar-fill" style="width:${Math.min(rate, 100).toFixed(1)}%;background:${barColor};"></div></div>
                <span style="min-width:48px;text-align:right;font-weight:700;">${rate.toFixed(1)}%</span>
              </div>
            </td>
          </tr>`;
      }).join("");

      const sheetHtml = `
        <div class="report-sheet" style="--rs-accent:#dc2626;">
          <div class="rs-header">
            <div>
              <div class="rs-brand"><span class="rs-brand-dot"></span>RJMBook • RJM Beach Resort</div>
              <h1>Occupancy Report</h1>
              <div class="rs-subtitle">Room utilization, capacity trends, and daily occupancy rates</div>
            </div>
            <div class="rs-meta">
              <div><strong>Period:</strong> ${periodLabel}</div>
              <div><strong>Generated:</strong> ${this.formatDate(new Date())}</div>
              <div><strong>Total Rooms:</strong> ${totalRooms}</div>
            </div>
          </div>

          <div class="rs-section">
            <div class="rs-section-title">Occupancy Overview</div>
            <div class="rs-stats">
              <div class="rs-stat red"><div class="rs-stat-label">Avg Occupancy</div><div class="rs-stat-value">${avgOccupancy.toFixed(1)}%</div><div class="rs-stat-sub">over ${dailySeries.length} day(s)</div></div>
              <div class="rs-stat green"><div class="rs-stat-label">Peak Occupancy</div><div class="rs-stat-value">${peakRate.toFixed(1)}%</div><div class="rs-stat-sub">${peakDay ? this.formatDateShort(peakDay.date) : "—"}</div></div>
              <div class="rs-stat amber"><div class="rs-stat-label">Lowest Occupancy</div><div class="rs-stat-value">${lowestRate.toFixed(1)}%</div><div class="rs-stat-sub">${lowestDay ? this.formatDateShort(lowestDay.date) : "—"}</div></div>
              <div class="rs-stat purple"><div class="rs-stat-label">Days ≥ 50% Full</div><div class="rs-stat-value">${daysAbove50}</div><div class="rs-stat-sub">of ${dailySeries.length} days</div></div>
            </div>
          </div>

          <div class="rs-section">
            <div class="rs-section-title">Utilization by Room / Cottage Type</div>
            <table>
              <thead><tr><th>Type</th><th>Category</th><th class="ctr">Active Bookings</th><th>Share</th></tr></thead>
              <tbody>${typeRows || `<tr><td colspan="4" class="rs-empty">No active bookings during this period.</td></tr>`}</tbody>
            </table>
          </div>

          <div class="rs-section">
            <div class="rs-section-title">Daily Occupancy Breakdown <span class="rs-section-note">${dataSourceNote}</span></div>
            <table>
              <thead>
                <tr><th>Date</th><th class="ctr">Occupied</th><th class="ctr">Available</th><th>Occupancy Rate</th></tr>
              </thead>
              <tbody>${snapshotRows || `<tr><td colspan="4" class="rs-empty">No rooms or occupancy records found for this period.</td></tr>`}</tbody>
            </table>
          </div>

          <div class="rs-section">
            <div class="rs-section-title">Active Bookings During Period <span class="rs-section-note">Showing ${Math.min(overlappingBookings.length, 150)} of ${overlappingBookings.length}</span></div>
            <table>
              <thead>
                <tr><th>ID</th><th>Guest</th><th>Room / Cottage</th><th>Check-in</th><th>Method</th><th class="ctr">Payment</th><th class="num">Amount</th></tr>
              </thead>
              <tbody>${transactionRows || `<tr><td colspan="7" class="rs-empty">No active bookings during this period.</td></tr>`}</tbody>
            </table>
          </div>

          <div class="rs-footer">
            <span>RJM Beach Resort · Bansud, Oriental Mindoro — Occupancy Analytics</span>
            <span>Period: ${periodLabel}</span>
          </div>
        </div>`;

      return this.buildResult({
        reportType: "occupancy",
        title: "Occupancy Report",
        accentColor: "#dc2626",
        periodLabel,
        sheetHtml,
        filename: "occupancy-report",
        preview: Boolean(options.preview)
      });
    } catch (error) {
      console.error("Occupancy report generation error:", error);
      return { success: false, error: error.message };
    }
  }

  /* ─────────────────────────────────────────────
     4. GUEST REPORT
  ───────────────────────────────────────────── */
  async generateGuestReport(startDate = null, endDate = null, options = {}) {
    try {
      const { startStr, endStr } = this.resolveDateRange(startDate, endDate, 365);
      const periodLabel = `${this.formatDateShort(startStr)} – ${this.formatDateShort(endStr)}`;

      const guests = await Guest.findAll({
        include: [{
          model: Booking,
          where: { checkIn: { [Op.between]: [startStr, endStr] } },
          required: false
        }],
        order: [["createdAt", "DESC"]],
        limit: 500,
        raw: false,
        subQuery: false
      });

      const totalGuests = guests.length;
      const withBookings = guests.filter(g => g.Bookings && g.Bookings.length > 0).length;
      const withoutBookings = totalGuests - withBookings;
      const totalBookings = guests.reduce((s, g) => s + (g.Bookings?.length || 0), 0);
      const repeatGuests = guests.filter(g => (g.Bookings?.length || 0) >= 2).length;

      const guestRevenue = guests.map(g => {
        const sortedBookings = [...(g.Bookings || [])].sort((a, b) => new Date(b.checkIn) - new Date(a.checkIn));
        const validBookings = sortedBookings.filter(b => b.status !== "cancelled");
        return {
          name: `${g.firstName || ""} ${g.lastName || ""}`.trim() || "Unnamed Guest",
          email: g.email || "—",
          phone: g.phone || "—",
          bookings: sortedBookings.length,
          revenue: validBookings.reduce((s, b) => s + (parseFloat(b.totalAmount) || 0), 0),
          lastStay: sortedBookings.length > 0 ? sortedBookings[0].checkIn : null,
          since: g.createdAt
        };
      });

      const topSpenders = [...guestRevenue]
        .filter(g => g.revenue > 0)
        .sort((a, b) => b.revenue - a.revenue)
        .slice(0, 10);

      const topSpenderRows = topSpenders.map((g, i) => `
        <tr>
          <td style="color:#64748b;font-weight:700;">#${i + 1}</td>
          <td><strong>${this.escapeHtml(g.name)}</strong></td>
          <td>${this.escapeHtml(g.email)}</td>
          <td class="ctr">${g.bookings}</td>
          <td>${g.lastStay ? this.formatDateShort(g.lastStay) : "—"}</td>
          <td class="num"><strong>${this.formatCurrency(g.revenue)}</strong></td>
        </tr>`).join("");

      const guestRows = guestRevenue.slice(0, 150).map(g => `
        <tr>
          <td><strong>${this.escapeHtml(g.name)}</strong></td>
          <td>${this.escapeHtml(g.email)}</td>
          <td>${this.escapeHtml(g.phone)}</td>
          <td class="ctr">${g.bookings}</td>
          <td>${g.lastStay ? this.formatDateShort(g.lastStay) : "No stays in period"}</td>
          <td>${this.formatDateShort(g.since)}</td>
          <td class="num">${this.formatCurrency(g.revenue)}</td>
        </tr>`).join("");

      const sheetHtml = `
        <div class="report-sheet" style="--rs-accent:#7c3aed;">
          <div class="rs-header">
            <div>
              <div class="rs-brand"><span class="rs-brand-dot"></span>RJMBook • RJM Beach Resort</div>
              <h1>Guest Report</h1>
              <div class="rs-subtitle">Guest directory, repeat-stay activity, and revenue contribution</div>
            </div>
            <div class="rs-meta">
              <div><strong>Period:</strong> ${periodLabel}</div>
              <div><strong>Generated:</strong> ${this.formatDate(new Date())}</div>
              <div><strong>Total Guests:</strong> ${totalGuests}</div>
            </div>
          </div>

          <div class="rs-section">
            <div class="rs-section-title">Guest Overview</div>
            <div class="rs-stats">
              <div class="rs-stat purple"><div class="rs-stat-label">Total Guests</div><div class="rs-stat-value">${totalGuests}</div><div class="rs-stat-sub">registered profiles</div></div>
              <div class="rs-stat green"><div class="rs-stat-label">Active in Period</div><div class="rs-stat-value">${withBookings}</div><div class="rs-stat-sub">${withoutBookings} without stays</div></div>
              <div class="rs-stat blue"><div class="rs-stat-label">Repeat Guests</div><div class="rs-stat-value">${repeatGuests}</div><div class="rs-stat-sub">2+ bookings in period</div></div>
              <div class="rs-stat amber"><div class="rs-stat-label">Period Bookings</div><div class="rs-stat-value">${totalBookings}</div><div class="rs-stat-sub">avg ${withBookings > 0 ? (totalBookings / withBookings).toFixed(1) : "0.0"} per active guest</div></div>
            </div>
          </div>

          ${topSpenders.length > 0 ? `
          <div class="rs-section">
            <div class="rs-section-title">Top Guests by Revenue <span class="rs-section-note">Top ${topSpenders.length}</span></div>
            <table>
              <thead>
                <tr><th>Rank</th><th>Guest</th><th>Email</th><th class="ctr">Bookings</th><th>Last Stay</th><th class="num">Total Spent</th></tr>
              </thead>
              <tbody>${topSpenderRows}</tbody>
            </table>
          </div>` : ""}

          <div class="rs-section">
            <div class="rs-section-title">Guest Directory <span class="rs-section-note">Showing ${Math.min(totalGuests, 150)} of ${totalGuests}</span></div>
            <table>
              <thead>
                <tr>
                  <th>Full Name</th><th>Email</th><th>Phone</th>
                  <th class="ctr">Bookings</th><th>Last Stay</th>
                  <th>Member Since</th><th class="num">Period Spent</th>
                </tr>
              </thead>
              <tbody>${guestRows || `<tr><td colspan="7" class="rs-empty">No guest records found.</td></tr>`}</tbody>
            </table>
          </div>

          <div class="rs-footer">
            <span>RJM Beach Resort · Bansud, Oriental Mindoro — Guest Directory</span>
            <span>Period: ${periodLabel}</span>
          </div>
        </div>`;

      return this.buildResult({
        reportType: "guest",
        title: "Guest Report",
        accentColor: "#7c3aed",
        periodLabel,
        sheetHtml,
        filename: "guest-report",
        preview: Boolean(options.preview)
      });
    } catch (error) {
      console.error("Guest report generation error:", error);
      return { success: false, error: error.message };
    }
  }

  /* ─────────────────────────────────────────────
     HTML → PDF (Puppeteer)
  ───────────────────────────────────────────── */
  async htmlToPdf(html, filename) {
    let browser = null;
    try {
      const { default: puppeteer } = await import("puppeteer");
      browser = await puppeteer.launch({
        headless: true,
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-dev-shm-usage",
          "--disable-gpu",
          "--disable-software-rasterizer",
          "--disable-extensions",
          "--no-zygote"
        ]
      });

      const page = await browser.newPage();
      await page.setViewport({ width: 1240, height: 877 });
      await page.setContent(html, { waitUntil: "networkidle0", timeout: 30000 });
      await new Promise(r => setTimeout(r, 300));

      const filepath = path.join(this.reportsDir, `${filename}-${Date.now()}.pdf`);

      await page.pdf({
        path: filepath,
        format: "A4",
        margin: { top: "12px", bottom: "12px", left: "12px", right: "12px" },
        printBackground: true,
        timeout: 30000
      });

      await browser.close();

      return {
        success: true,
        filepath,
        filename: path.basename(filepath),
        url: `/reports/${path.basename(filepath)}`
      };
    } catch (error) {
      console.error("PDF generation error:", error);
      if (browser) {
        try { await browser.close(); } catch (_) {}
      }
      return { success: false, error: error.message };
    }
  }
}

export const reportService = new ReportService();
