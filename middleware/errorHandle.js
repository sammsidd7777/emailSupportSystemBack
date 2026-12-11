const express = require("express")

const errorMiddleware = (err, req, res, next) => {
  const statusCode = err.statusCode || 500;

  res.status(statusCode).json({
    success: false,
    message: err.message || "Internal Server Error",
    statusCode,
    ...(err.code ? { code: err.code } : {}),
    ...(err.impersonationEnded ? { impersonationEnded: true } : {}),
    ...(err.endReason ? { endReason: err.endReason } : {}),
  });
};

module.exports = errorMiddleware;
