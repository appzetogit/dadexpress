/**
 * Give or remove Customer list access (permission: user_manage) for an admin.
 *
 * Usage:
 *   node scripts/customerListPermission.js list
 *   node scripts/customerListPermission.js grant admin@example.com
 *   node scripts/customerListPermission.js revoke admin@example.com
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import Admin from "../modules/admin/models/Admin.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, "../.env") });

const PERMISSION = "user_manage";
const [action, emailArg] = process.argv.slice(2);

const run = async () => {
  if (!["list", "grant", "revoke"].includes(action) || (action !== "list" && !emailArg)) {
    console.log("Usage: node scripts/customerListPermission.js list | grant <email> | revoke <email>");
    process.exit(1);
  }

  await mongoose.connect(process.env.MONGODB_URI);

  if (action === "list") {
    const admins = await Admin.find({}).select("name email role permissions").lean();
    admins.forEach((a) => {
      const hasAccess = (a.permissions || []).includes(PERMISSION);
      console.log(`${hasAccess ? "✅" : "❌"} ${a.email} (${a.name || "-"}) - Customer list access: ${hasAccess ? "YES" : "NO"}`);
    });
  } else {
    const email = String(emailArg).trim().toLowerCase();
    const update = action === "grant"
      ? { $addToSet: { permissions: PERMISSION } }
      : { $pull: { permissions: PERMISSION } };
    const admin = await Admin.findOneAndUpdate({ email }, update, { new: true }).select("email permissions").lean();
    if (!admin) {
      console.log(`❌ Admin not found: ${email}`);
    } else {
      console.log(`✅ ${action === "grant" ? "Granted" : "Removed"} Customer list access for ${admin.email}`);
    }
  }

  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error("❌ Error:", err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
