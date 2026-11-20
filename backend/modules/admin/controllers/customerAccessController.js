import Admin from '../models/Admin.js';
import { successResponse, errorResponse } from '../../../shared/utils/response.js';
import asyncHandler from '../../../shared/middleware/asyncHandler.js';
import {
  CUSTOMER_LIST_PERMISSION,
  canAdminViewCustomers,
  isCustomerListRestricted
} from '../middleware/adminAuth.js';

/**
 * Can the logged-in admin view the Customer list?
 * GET /api/admin/customer-access/me
 */
export const getMyCustomerAccess = asyncHandler(async (req, res) => {
  const canView = await canAdminViewCustomers(req.user);
  return successResponse(res, 200, 'Customer list access fetched', { canView });
});

/**
 * List all admins with their Customer list access
 * GET /api/admin/customer-access
 */
export const listCustomerAccess = asyncHandler(async (req, res) => {
  const admins = await Admin.find({})
    .select('name email role permissions isActive')
    .sort({ createdAt: 1 })
    .lean();

  const currentAdminId = req.user._id.toString();
  const restricted = await isCustomerListRestricted();

  return successResponse(res, 200, 'Customer list access fetched', {
    restricted,
    admins: admins.map((admin) => ({
      id: admin._id.toString(),
      name: admin.name || '',
      email: admin.email,
      isActive: admin.isActive !== false,
      hasAccess: (admin.permissions || []).includes(CUSTOMER_LIST_PERMISSION),
      isCurrentAdmin: admin._id.toString() === currentAdminId
    }))
  });
});

/**
 * Give / remove Customer list access for an admin
 * PUT /api/admin/customer-access/:adminId  body: { hasAccess: boolean }
 */
export const updateCustomerAccess = asyncHandler(async (req, res) => {
  const { adminId } = req.params;
  const { hasAccess } = req.body;

  if (typeof hasAccess !== 'boolean') {
    return errorResponse(res, 400, 'hasAccess must be true or false');
  }

  const currentAdminId = req.user._id.toString();
  // Admin can give access to themselves, but cannot remove their own access (avoids lock-out)
  if (adminId === currentAdminId && !hasAccess) {
    return errorResponse(res, 400, 'You cannot remove your own Customer list access');
  }

  const targetAdmin = await Admin.findById(adminId).select('_id email');
  if (!targetAdmin) {
    return errorResponse(res, 404, 'Admin not found');
  }

  const restricted = await isCustomerListRestricted();

  if (hasAccess) {
    await Admin.updateOne({ _id: targetAdmin._id }, { $addToSet: { permissions: CUSTOMER_LIST_PERMISSION } });
    // First time access is given: also give it to the admin doing this, so they don't lock themselves out
    if (!restricted) {
      await Admin.updateOne({ _id: req.user._id }, { $addToSet: { permissions: CUSTOMER_LIST_PERMISSION } });
    }
  } else {
    await Admin.updateOne({ _id: targetAdmin._id }, { $pull: { permissions: CUSTOMER_LIST_PERMISSION } });
  }

  return successResponse(res, 200, hasAccess ? 'Customer list access given' : 'Customer list access removed', {
    adminId: targetAdmin._id.toString(),
    hasAccess
  });
});
