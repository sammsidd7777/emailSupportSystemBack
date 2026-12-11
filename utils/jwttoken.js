
const jwt = require("jsonwebtoken");

const createAccessToken = async (
  user,
  res,
  message,
  tokenLife,
  tokenTime
) => {
  const token = jwt.sign(
    { id: user?._id },
    process.env.JWT_SECRET,
    { expiresIn: tokenLife }
  );

const isProduction = process.env.NODE_ENV === "production";

res.cookie("token", token, {
  httpOnly: true,
  secure: isProduction,
  sameSite: isProduction ? "none" : "lax",
  maxAge: 7 * 24* 60 *60 *1000,
  path: "/",
});

  return res.status(200).json({
    success: true,
    message,
    user: {
      id: user._id,
      Name: user.Name,
      Email: user.Email,
      Role: user.Role,
    },
  });
};

module.exports = createAccessToken;
