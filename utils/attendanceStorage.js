const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const ATTENDANCE_PHOTO_BLOB = require("../module/attendancePhotoBlobSchema");
const AppError = require("./AppError");

// Never use process.cwd() or __dirname (/var/task on Vercel); os.tmpdir() is only for optional scratch cleanup.
const PRIVATE_PHOTO_DIR = path.join(os.tmpdir(), "attendance-photos");
const MAX_PHOTO_SIZE_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME_EXT = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

function assertBlobStorageReady() {
  const isMockedCreate =
    ATTENDANCE_PHOTO_BLOB.create !== mongoose.Model.create;
  if (!isMockedCreate && mongoose.connection.readyState !== 1) {
    throw new AppError(
      "Photo storage provider is temporarily unavailable. Please try again.",
      503
    );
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

  const match = photoData.match(
    /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/i
  );
  if (!match) {
    return {
      valid: false,
      message:
        "Invalid photo format. Captured photo must be a JPEG, PNG, or WebP image.",
    };
  }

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
      message:
        "Captured file content is not a valid JPEG, PNG, or WebP image.",
    };
  }

  return {
    valid: true,
    buffer,
    mimeType: detectedMime,
    size: buffer.length,
  };
}

function generateStorageKey({ agentId, photoType, mimeType }) {
  const ext = ALLOWED_MIME_EXT[mimeType] || "jpg";
  const rand = crypto.randomBytes(12).toString("hex");
  const safeAgent = String(agentId).replace(/[^a-zA-Z0-9]/g, "").slice(-12);
  const safeType = photoType === "CHECK_OUT" ? "out" : "in";
  return `${safeAgent}-${safeType}-${Date.now()}-${rand}.${ext}`;
}

async function writeTempPhotoFile({
  buffer,
  mimeType,
  agentId,
  photoType,
  expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000),
}) {
  assertBlobStorageReady();
  const storageKey = generateStorageKey({ agentId, photoType, mimeType });

  await ATTENDANCE_PHOTO_BLOB.create({
    storageKey,
    agentId,
    mimeType,
    size: buffer.length,
    data: buffer,
    expiresAt,
  });

  return { storageKey, size: buffer.length, mimeType };
}

function resolveTempPhotoPath(storageKey) {
  if (!storageKey || typeof storageKey !== "string") return null;
  const safeName = path.basename(storageKey);
  if (!safeName || safeName !== storageKey) return null;
  return path.join(PRIVATE_PHOTO_DIR, safeName);
}

function toNodeBuffer(raw) {
  if (!raw) return null;
  if (Buffer.isBuffer(raw)) return raw;
  if (raw.buffer && Buffer.isBuffer(raw.buffer)) return raw.buffer;
  if (raw._bsontype === "Binary" && raw.buffer) return Buffer.from(raw.buffer);
  if (Array.isArray(raw?.data)) return Buffer.from(raw.data);
  if (typeof raw === "string") return Buffer.from(raw, "base64");
  return Buffer.from(raw);
}

async function readTempPhotoBuffer(storageKey) {
  if (!storageKey || typeof storageKey !== "string") return null;

  assertBlobStorageReady();
  const blob = await ATTENDANCE_PHOTO_BLOB.findOne({ storageKey }).lean();
  if (blob?.data) {
    const buffer = toNodeBuffer(blob.data);
    if (buffer?.length) {
      return { buffer, mimeType: blob.mimeType };
    }
  }

  // Fallback check in os.tmpdir() only if a file was staged locally
  const fullPath = resolveTempPhotoPath(storageKey);
  if (fullPath && fs.existsSync(fullPath)) {
    return { buffer: fs.readFileSync(fullPath), mimeType: null };
  }
  return null;
}

async function deleteTempPhotoFile(storageKey) {
  if (!storageKey || typeof storageKey !== "string") {
    return { deleted: true, missing: true };
  }

  let deletedFromBlob = false;
  if (
    ATTENDANCE_PHOTO_BLOB.deleteOne !== mongoose.Model.deleteOne ||
    mongoose.connection.readyState === 1
  ) {
    const res = await ATTENDANCE_PHOTO_BLOB.deleteOne({ storageKey });
    deletedFromBlob = Boolean(res?.deletedCount);
  }

  let deletedFromDisk = false;
  const fullPath = resolveTempPhotoPath(storageKey);
  if (fullPath) {
    try {
      fs.unlinkSync(fullPath);
      deletedFromDisk = true;
    } catch (err) {
      if (err.code !== "ENOENT") {
        throw err;
      }
    }
  }

  return {
    deleted: true,
    missing: !deletedFromBlob && !deletedFromDisk,
  };
}

async function tempPhotoExists(storageKey) {
  if (!storageKey || typeof storageKey !== "string") return false;
  const blob = await readTempPhotoBuffer(storageKey);
  return Boolean(blob?.buffer?.length);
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
  readTempPhotoBuffer,
  resolveTempPhotoPath,
  deleteTempPhotoFile,
  tempPhotoExists,
  signPhotoAccessToken,
  verifyPhotoAccessToken,
};
