const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");

const PRIVATE_PHOTO_DIR = path.resolve(__dirname, "../tmp/attendance-photos");
const MAX_PHOTO_SIZE_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME_EXT = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

function ensurePrivatePhotoDir() {
  if (!fs.existsSync(PRIVATE_PHOTO_DIR)) {
    fs.mkdirSync(PRIVATE_PHOTO_DIR, { recursive: true });
  }
}

function detectImageSignature(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return "image/png";
  }
  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function parseAndValidatePhotoInput(photoData) {
  if (!photoData || typeof photoData !== "string") {
    return { valid: false, message: "Live photo capture is required." };
  }

  const match = photoData.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/i);
  if (!match) {
    return {
      valid: false,
      message: "Invalid photo format. Captured photo must be a JPEG, PNG, or WebP image.",
    };
  }

  let declaredMime = match[1].toLowerCase();
  if (declaredMime === "image/jpg") declaredMime = "image/jpeg";

  const buffer = Buffer.from(match[2], "base64");
  if (!buffer.length || buffer.length > MAX_PHOTO_SIZE_BYTES) {
    return {
      valid: false,
      message: "Captured photo must be between 1 byte and 5MB.",
    };
  }

  const detectedMime = detectImageSignature(buffer);
  if (!detectedMime || !ALLOWED_MIME_EXT[detectedMime]) {
    return {
      valid: false,
      message: "Captured file content is not a valid JPEG, PNG, or WebP image.",
    };
  }

  return {
    valid: true,
    buffer,
    mimeType: detectedMime,
    size: buffer.length,
  };
}

function writeTempPhotoFile({ buffer, mimeType, agentId, photoType }) {
  ensurePrivatePhotoDir();
  const ext = ALLOWED_MIME_EXT[mimeType] || "jpg";
  const rand = crypto.randomBytes(12).toString("hex");
  const safeAgent = String(agentId).replace(/[^a-zA-Z0-9]/g, "").slice(-12);
  const safeType = photoType === "CHECK_OUT" ? "out" : "in";
  const storageKey = `${safeAgent}-${safeType}-${Date.now()}-${rand}.${ext}`;
  const fullPath = path.join(PRIVATE_PHOTO_DIR, path.basename(storageKey));

  fs.writeFileSync(fullPath, buffer);
  return { storageKey, fullPath, size: buffer.length, mimeType };
}

function resolveTempPhotoPath(storageKey) {
  if (!storageKey || typeof storageKey !== "string") return null;
  const safeName = path.basename(storageKey);
  if (!safeName || safeName !== storageKey) return null;
  return path.join(PRIVATE_PHOTO_DIR, safeName);
}

function deleteTempPhotoFile(storageKey) {
  const fullPath = resolveTempPhotoPath(storageKey);
  if (!fullPath) return { deleted: true, missing: true };
  try {
    fs.unlinkSync(fullPath);
    return { deleted: true, missing: false };
  } catch (err) {
    if (err.code === "ENOENT") {
      return { deleted: true, missing: true };
    }
    throw err;
  }
}

function tempPhotoExists(storageKey) {
  const fullPath = resolveTempPhotoPath(storageKey);
  return Boolean(fullPath && fs.existsSync(fullPath));
}

function signPhotoAccessToken(photoId, viewerId, ttlSeconds = 120) {
  return jwt.sign(
    {
      purpose: "attendance_photo",
      photoId: String(photoId),
      viewerId: String(viewerId),
    },
    process.env.JWT_SECRET,
    { expiresIn: ttlSeconds }
  );
}

function verifyPhotoAccessToken(token) {
  const decoded = jwt.verify(token, process.env.JWT_SECRET);
  if (!decoded || decoded.purpose !== "attendance_photo") {
    throw new Error("Invalid photo access token");
  }
  return decoded;
}

module.exports = {
  PRIVATE_PHOTO_DIR,
  MAX_PHOTO_SIZE_BYTES,
  parseAndValidatePhotoInput,
  writeTempPhotoFile,
  resolveTempPhotoPath,
  deleteTempPhotoFile,
  tempPhotoExists,
  signPhotoAccessToken,
  verifyPhotoAccessToken,
};
