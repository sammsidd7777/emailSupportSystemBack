const mongoose = require("mongoose");

const connectDB = async () => {
  try {
    if (mongoose.connection.readyState === 1) {
      return;
    }

    const mongoUri = process.env.EMAIL_MONGO_URI || process.env.MONGOURL;
    if (!mongoUri) {
      throw new Error(
        "Missing MongoDB URI: set EMAIL_MONGO_URI or MONGOURL in .env"
      );
    }

    await mongoose.connect(mongoUri);

    console.log("MongoDB Connected Successfully");
  } catch (error) {
    console.error("MongoDB Connection Error:", error.message);
    throw error;
  }
};

module.exports = connectDB;