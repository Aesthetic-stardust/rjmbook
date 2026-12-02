/*
  RJMBook Report Controller
  Handles on-page report preview and PDF report generation API endpoints
*/

import { reportService } from "../services/reportService.js";

/**
 * Shared handler for all report endpoints.
 * Supports ?preview=true for instant on-page rendering and default/false for PDF export.
 */
async function handleReportRequest(req, res, label, generatorFn) {
  try {
    const { startDate, endDate, preview } = req.query;
    const isPreview = preview === "true" || preview === "1";
    const result = await generatorFn.call(reportService, startDate || null, endDate || null, { preview: isPreview });

    if (result.success) {
      return res.json({
        success: true,
        message: `${label} generated successfully`,
        data: result
      });
    }

    return res.status(500).json({
      success: false,
      error: `Failed to generate ${label.toLowerCase()}`,
      message: result.error
    });
  } catch (error) {
    console.error(`${label} error:`, error);
    return res.status(500).json({
      success: false,
      error: `Failed to generate ${label.toLowerCase()}`,
      message: error.message
    });
  }
}

/** GET /api/reports/booking */
export function generateBookingReport(req, res) {
  return handleReportRequest(req, res, "Booking Report", reportService.generateBookingReport);
}

/** GET /api/reports/guest */
export function generateGuestReport(req, res) {
  return handleReportRequest(req, res, "Guest Report", reportService.generateGuestReport);
}

/** GET /api/reports/revenue */
export function generateRevenueReport(req, res) {
  return handleReportRequest(req, res, "Revenue Report", reportService.generateRevenueReport);
}

/** GET /api/reports/occupancy */
export function generateOccupancyReport(req, res) {
  return handleReportRequest(req, res, "Occupancy Report", reportService.generateOccupancyReport);
}
