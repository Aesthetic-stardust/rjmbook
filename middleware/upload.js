import multer from "multer";
import path from "path";
import fs from "fs";

function makeDiskStorage(subdir) {
  const destDir = path.join(process.cwd(), "public", "uploads", subdir);
  return multer.diskStorage({
    destination: (req, file, cb) => {
      fs.mkdirSync(destDir, { recursive: true });
      cb(null, destDir);
    },
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname || ".png").toLowerCase() || ".png";
      const unique = `${Date.now()}-${Math.round(Math.random() * 1e6)}`;
      cb(null, `${subdir}-${unique}${ext}`);
    }
  });
}

function imageFilter(req, file, cb) {
  if (/^image\/(jpeg|jpg|png|webp|gif)$/i.test(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error("Only image files (JPG, PNG, WEBP, GIF) are allowed."), false);
  }
}

export const qrUpload = multer({
  storage: makeDiskStorage("qr"),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: imageFilter
});

export const receiptUpload = multer({
  storage: makeDiskStorage("receipts"),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: imageFilter
});
