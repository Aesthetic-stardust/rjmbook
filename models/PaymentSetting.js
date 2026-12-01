/*
  PaymentSetting — global online booking payment policy
  Only one row ever exists (id = 1). Admin updates it from the Payment Settings page.
*/
import { DataTypes } from "sequelize";
import { sequelize } from "./db.js";

export const PaymentSetting = sequelize.define("PaymentSetting", {
  downPaymentPercent: {
    type: DataTypes.INTEGER,
    allowNull: false,
    defaultValue: 100,
    comment: "Percentage of total amount charged to online guests at booking: 0, 5, 50, or 100"
  },
  gcashName: { type: DataTypes.STRING, allowNull: true },
  gcashNumber: { type: DataTypes.STRING, allowNull: true },
  gcashQrImage: { type: DataTypes.STRING, allowNull: true },
  mayaName: { type: DataTypes.STRING, allowNull: true },
  mayaNumber: { type: DataTypes.STRING, allowNull: true },
  mayaQrImage: { type: DataTypes.STRING, allowNull: true },
  paymentTimeoutHours: {
    type: DataTypes.INTEGER,
    allowNull: false,
    defaultValue: 6,
    comment: "Hours allowed for guest to submit proof of payment before auto-cancel"
  }
});
