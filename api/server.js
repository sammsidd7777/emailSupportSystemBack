
const dotenv = require("dotenv");
dotenv.config();

const express = require("express");
const cookieParser = require("cookie-parser");
const cors = require("cors");

const connectDB = require("../db/ConnectDb");
const errorMiddleware = require("../middleware/errorHandle");

const authRoute = require("../router/authRoute");
const ticketRoute = require("../router/ticketRoute");
const adminRoute = require("../router/adminRoute");
const agentRoute = require("../router/agentRoute");
const userRoute = require("../router/userRoute");
const messageRoute = require("../router/messageRoute");
const aiRoute = require("../router/ai.routes");
const pushRoutes = require("../router/pushRoutes");
const themeRoute = require("../router/themeRoute");
const impersonationRoute = require("../router/impersonationRoute");
const notificationRoute = require("../router/notificationRoute");

const app = express();

const allowedOrigins = new Set(
  [
    "http://localhost:5173",
    "https://email-support-theta.vercel.app",
    process.env.CLIENT_URL?.replace(/\/+$/, ""),
  ].filter(Boolean)
);

app.use(
  cors({
    origin: (origin, callback) => {
      if (
        !origin ||
        allowedOrigins.has(origin) ||
        /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
      ) {
        return callback(null, true);
      }
      return callback(new Error(`CORS blocked for origin: ${origin}`));
    },
    credentials: true,
  })
);

app.use(express.json());
app.use(cookieParser());

// Health check
app.get("/", (req, res) => {
  res.status(200).json({
    success: true,
    message: "Email Support Backend API is running",
  });
});

// API routes
app.use("/api/auth", authRoute);
app.use("/api/tickets", ticketRoute);
app.use("/api/admin", adminRoute);
app.use("/api/agent", agentRoute);
app.use("/api/user", userRoute);
app.use("/api/users", userRoute);
app.use("/api/messages", messageRoute);
app.use("/api/push", pushRoutes);
app.use("/api/ai", aiRoute);
app.use("/api/theme", themeRoute);
app.use("/api/impersonation", impersonationRoute);
app.use("/api/notifications", notificationRoute);

// Error handler must be last
app.use(errorMiddleware);

// Export Express app for Vercel
module.exports = app;

// Database connection outside local server condition
connectDB().catch((error) => {
  console.error("MongoDB Connection Failed:", error.message);
});

// Local server startup
if (require.main === module) {
  const PORT = process.env.PORT || 3000;

  app.listen(PORT, () => {
    console.log(
      `Email Support Backend API running on port ${PORT}`
    );
  });
}
