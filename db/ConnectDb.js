const mongoose = require("mongoose");

let connectionPromise = null;

const connectDB = async () => {
  try {
    if (mongoose.connection.readyState === 1) {
      return mongoose.connection;
    }

    if (connectionPromise && mongoose.connection.readyState === 2) {
      return await connectionPromise;
    }

    const mongoUri = process.env.EMAIL_MONGO_URI || process.env.MONGOURL;
    if (!mongoUri) {
      throw new Error(
        "Missing MongoDB URI: set EMAIL_MONGO_URI or MONGOURL in .env"
      );
    }

    connectionPromise = mongoose.connect(mongoUri, {
      serverSelectionTimeoutMS: 10000,
      maxPoolSize: 20,
    });

    await connectionPromise;
    console.log("MongoDB Connected Successfully");
    return mongoose.connection;
  } catch (error) {
    connectionPromise = null;
    console.error("MongoDB Connection Error:", error.message);
    throw error;
  }
};

module.exports = connectDB;
