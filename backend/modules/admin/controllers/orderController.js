import Order from '../../order/models/Order.js';
import { successResponse, errorResponse } from '../../../shared/utils/response.js';
import asyncHandler from '../../../shared/middleware/asyncHandler.js';
import mongoose from 'mongoose';
import { findNearestDeliveryBoys } from '../../order/services/deliveryAssignmentService.js';
import { notifyMultipleDeliveryBoys, notifyDeliveryBoyNewOrder, notifyDeliveryBoyOrderCancelled } from '../../order/services/deliveryNotificationService.js';
import Delivery from '../../delivery/models/Delivery.js';
import notificationService from '../../../shared/services/notificationService.js';
import { notifyUserOrderUpdate } from '../../order/services/userNotificationService.js';

/**
 * Get all orders for admin
 * GET /api/admin/orders
 * Query params: status, page, limit, search, fromDate, toDate, restaurant, paymentStatus
 */
import { clearDashboardStatsCache } from "./adminController.js";

// In-memory cache for admin orders (TTL: 5 seconds) to ensure INSTANT loading and prevent DB thrashing
const adminOrdersCache = new Map();
const ORDERS_CACHE_TTL_MS = 5 * 1000;

export const clearAdminOrdersCache = () => {
  adminOrdersCache.clear();
};
// Employees with "staff" role must not see customer mobile number in Orders section
const hideCustomerPhoneForStaff = (req, payload) => {
  if (req.user?.role !== 'staff' || !payload?.orders) return payload;
  return { ...payload, orders: payload.orders.map((o) => ({ ...o, customerPhone: '' })) };
};

export const getOrders = asyncHandler(async (req, res) => {
  try {
    const {
      status,
      page = 1,
      limit = 50,
      search,
      fromDate,
      toDate,
      restaurant,
      paymentStatus,
      zone,
      customer,
      cancelledBy
    } = req.query;

    const safeLimit = Math.min(Math.max(parseInt(limit) || 50, 1), 5000);

    const cacheKey = JSON.stringify({
      status: status || "all",
      page: page || 1,
      limit: safeLimit,
      search: search || "",
      fromDate: fromDate || "",
      toDate: toDate || "",
      restaurant: restaurant || "",
      paymentStatus: paymentStatus || "",
      zone: zone || "",
      customer: customer || "",
      cancelledBy: cancelledBy || ""
    });

    const cached = adminOrdersCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp < ORDERS_CACHE_TTL_MS)) {
      return successResponse(res, 200, "Orders retrieved successfully", hideCustomerPhoneForStaff(req, cached.data));
    }

    // Build query
    const query = {
      $and: [
        // Filter for payment success:
        // 1. Cash (COD) is always shown.
        // 2. Online payments (Razorpay, Wallet, etc.) are only shown if completed.
        // 3. Fallback for missing method (treated as prepaid).
        {
          $or: [
            { 'payment.method': 'cash' },
            {
              $and: [
                { 'payment.method': { $in: ['razorpay', 'wallet', 'upi', 'card', 'online'] } },
                { 'payment.status': 'completed' }
              ]
            },
            {
              $and: [
                { 'payment.method': { $exists: false } },
                { 'payment.status': 'completed' }
              ]
            }
          ]
        }
      ]
    };

    // Status filter
    if (status && status !== 'all') {
      // Map frontend status keys to backend status values
      const statusMap = {
        'scheduled': 'scheduled',
        'pending': 'pending',
        'accepted': 'confirmed',
        'processing': 'preparing',
        'food-on-the-way': 'out_for_delivery',
        'delivered': 'delivered',
        'canceled': 'cancelled',
        'restaurant-cancelled': 'cancelled',
        'payment-failed': 'failed',
        'refunded': 'refunded',
        'dine-in': 'dine_in',
        'offline-payments': null
      };

      const mappedStatus = statusMap.hasOwnProperty(status) ? statusMap[status] : status;
      if (mappedStatus) {
        query.status = mappedStatus;
      }

      // Restaurant-cancelled should rely on explicit canceller when available.
      if (status === 'restaurant-cancelled') {
        query.cancelledBy = 'restaurant';
      }

      // Payment failed should be filtered by payment status.
      if (status === 'payment-failed') {
        query['payment.status'] = 'failed';
      }

      // Refunded should be filtered by payment status.
      if (status === 'refunded') {
        query['payment.status'] = 'refunded';
      }

      // Offline payments should be based on payment method, not order status.
      if (status === 'offline-payments') {
        query['payment.method'] = { $in: ['cash', 'cod'] };
      }
    }

    // Also handle cancelledBy query parameter (if passed separately)
    if (cancelledBy === 'restaurant') {
      query.status = 'cancelled';
      query.cancelledBy = 'restaurant';
    }

    // Payment status filter
    if (paymentStatus) {
      query['payment.status'] = paymentStatus.toLowerCase();
    }

    // Date range filter
    if (fromDate || toDate) {
      query.createdAt = {};
      if (fromDate) {
        const startDate = new Date(fromDate);
        startDate.setHours(0, 0, 0, 0);
        query.createdAt.$gte = startDate;
      }
      if (toDate) {
        const endDate = new Date(toDate);
        endDate.setHours(23, 59, 59, 999);
        query.createdAt.$lte = endDate;
      }
    }

    // Zone filter
    if (zone && zone !== 'All Zones') {
      const Zone = (await import('../models/Zone.js')).default;
      const zoneDoc = await Zone.findOne({ name: { $regex: zone, $options: 'i' } });

      if (zoneDoc) {
        // Find all restaurants belonging to this zone
        const Restaurant = (await import('../../restaurant/models/Restaurant.js')).default;
        const restaurants = await Restaurant.find({ isActive: true }).select('name location').lean();

        const restaurantNamesInZone = restaurants
          .filter(r => {
            const lat = r.location?.latitude || r.location?.coordinates?.[1];
            const lng = r.location?.longitude || r.location?.coordinates?.[0];
            if (!lat || !lng) return false;

            // Simplified ray casting for point-in-polygon check
            const coords = zoneDoc.boundary.coordinates[0];
            let inside = false;
            for (let i = 0, j = coords.length - 1; i < coords.length; j = i++) {
              const xi = coords[i][0], yi = coords[i][1];
              const xj = coords[j][0], yj = coords[j][1];
              const intersect = ((yi > lat) !== (yj > lat)) &&
                (lng < (xj - xi) * (lat - yi) / (yj - yi) + xi);
              if (intersect) inside = !inside;
            }
            return inside;
          })
          .map(r => r.name);

        query.$or = query.$or || [];
        query.$or.push(
          { 'assignmentInfo.zoneName': { $regex: zone, $options: 'i' } },
          { 'assignmentInfo.zoneId': zoneDoc._id?.toString() },
          { 'restaurantName': { $in: restaurantNamesInZone } }
        );
      } else {
        query['assignmentInfo.zoneName'] = { $regex: zone, $options: 'i' };
      }
    }

    // Restaurant filter
    if (restaurant && restaurant !== 'All restaurants') {
      query.restaurantName = { $regex: restaurant, $options: 'i' };
    }

    // Customer filter
    if (customer && customer !== 'All customers') {
      const User = (await import('../../auth/models/User.js')).default;
      const users = await User.find({
        name: { $regex: customer, $options: 'i' }
      }).select('_id').lean();

      if (users.length > 0) {
        query.userId = { $in: users.map(u => u._id) };
      }
    }

    // Search filter (orderId, customer name, customer phone)
    if (search) {
      const searchOr = [
        { orderId: { $regex: search, $options: 'i' } }
      ];

      // If search looks like a phone number, search in customer data
      const phoneRegex = /[\d\s\+\-()]+/;
      if (phoneRegex.test(search)) {
        const User = (await import('../../auth/models/User.js')).default;
        const cleanSearch = search.replace(/\D/g, '');
        const userSearchQuery = { phone: { $regex: cleanSearch, $options: 'i' } };
        if (mongoose.Types.ObjectId.isValid(search)) {
          userSearchQuery._id = search;
        }
        const users = await User.find(userSearchQuery).select('_id').lean();
        const userIds = users.map(u => u._id);
        if (userIds.length > 0) {
          searchOr.push({ userId: { $in: userIds } });
        }
      }

      // Also search by customer name
      {
        const User = (await import('../../auth/models/User.js')).default;
        const usersByName = await User.find({
          name: { $regex: search, $options: 'i' }
        }).select('_id').lean();
        const userIdsByName = usersByName.map(u => u._id);
        if (userIdsByName.length > 0) {
          searchOr.push({ userId: { $in: userIdsByName } });
        }
      }

      if (query.$or) {
        // Correctly merge existing $or (like from Zone filter) with search $or
        const existingOr = query.$or;
        delete query.$or;
        query.$and = [
          { $or: existingOr },
          { $or: searchOr }
        ];
      } else {
        query.$or = searchOr;
      }
    }

    // Calculate pagination
    const skip = (parseInt(page) - 1) * safeLimit;

    // Fetch orders with population and total count concurrently for fastest response
    const [orders, total] = await Promise.all([
      Order.find(query)
        // Skip heavy map route polylines - not used by admin order list/reports (big payload saver)
        .select('-deliveryState.routeToPickup.coordinates -deliveryState.routeToDelivery.coordinates')
        .populate('userId', 'name email phone')
        .populate('restaurantId', 'name slug')
        .populate('deliveryPartnerId', 'name phone')
        .sort({ createdAt: -1 })
        .limit(safeLimit)
        .skip(skip)
        .lean(),
      Order.countDocuments(query)
    ]);

    // Batch fetch settlements for platform fee and refund status (more efficient than individual queries)
    let settlementMap = new Map();
    let refundStatusMap = new Map();
    try {
      const OrderSettlement = (await import('../../order/models/OrderSettlement.js')).default;
      const orderIds = orders.map(o => o._id);
      const settlements = await OrderSettlement.find({ orderId: { $in: orderIds } })
        .select('orderId userPayment.platformFee cancellationDetails.refundStatus')
        .lean();

      // Create maps for quick lookup
      settlements.forEach(s => {
        if (s.orderId) {
          if (s.userPayment?.platformFee !== undefined) {
            settlementMap.set(s.orderId.toString(), s.userPayment.platformFee);
          }
          if (s.cancellationDetails?.refundStatus) {
            refundStatusMap.set(s.orderId.toString(), s.cancellationDetails.refundStatus);
          }
        }
      });
    } catch (err) {
      console.warn('Could not batch fetch settlements:', err.message);
    }

    // Transform orders to match frontend format
    const transformedOrders = orders.map((order, index) => {
      const orderDate = new Date(order.createdAt);
      const dateStr = orderDate.toLocaleDateString('en-GB', {
        day: '2-digit',
        month: 'short',
        year: 'numeric'
      }).toUpperCase();
      const timeStr = orderDate.toLocaleTimeString('en-US', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: true
      }).toUpperCase();

      // Get customer phone (unmasked - show full number for admin)
      const customerPhone = order.userId?.phone || '';

      // Map payment status
      const paymentStatusMap = {
        completed: 'Paid',
        pending: 'Pending',
        failed: 'Failed',
        refunded: 'Refunded',
        processing: 'Processing',
      };
      const rawPaymentStatus = String(order.payment?.status || '').toLowerCase();
      const paymentStatusDisplay = paymentStatusMap[rawPaymentStatus] || 'Pending';

      // Map order status for display
      // Check if cancelled and determine who cancelled it
      let orderStatusDisplay;
      if (order.status === 'cancelled') {
        // Check cancelledBy field to determine who cancelled
        if (order.cancelledBy === 'restaurant') {
          orderStatusDisplay = 'Cancelled by Restaurant';
        } else if (order.cancelledBy === 'user') {
          orderStatusDisplay = 'Cancelled by User';
        } else {
          // Fallback: check cancellation reason pattern for old orders
          const cancellationReason = order.cancellationReason || '';
          const isRestaurantCancelled = /rejected by restaurant|restaurant rejected|restaurant cancelled|restaurant is too busy|item not available|outside delivery area|kitchen closing|technical issue/i.test(cancellationReason);
          orderStatusDisplay = isRestaurantCancelled ? 'Cancelled by Restaurant' : 'Cancelled by User';
        }
      } else {
        const statusMap = {
          'pending': 'Pending',
          'confirmed': 'Accepted',
          'preparing': 'Processing',
          'ready': 'Ready',
          'out_for_delivery': 'Food On The Way',
          'delivered': 'Delivered',
          'scheduled': 'Scheduled',
          'dine_in': 'Dine In'
        };
        orderStatusDisplay = statusMap[order.status] || order.status;
      }

      // Determine delivery type
      const deliveryType = order.deliveryFleet === 'standard' ?
        'Home Delivery' :
        (order.deliveryFleet === 'fast' ? 'Fast Delivery' : 'Home Delivery');

      // Calculate report-specific fields
      const subtotal = order.pricing?.subtotal || 0;
      const discount = order.pricing?.discount || 0;
      const deliveryFee = order.pricing?.deliveryFee || 0;
      const tax = order.pricing?.tax || 0;
      const couponCode = order.pricing?.couponCode || null;

      // Get platform fee - check if it exists in pricing, otherwise get from settlement map
      let platformFee = order.pricing?.platformFee;
      if (platformFee === undefined || platformFee === null) {
        // Get from settlement map (batch fetched above)
        platformFee = settlementMap.get(order._id.toString());

        // If still not found, calculate from total (fallback for old orders)
        if (platformFee === undefined || platformFee === null) {
          const calculatedTotal = (order.pricing?.subtotal || 0) - (order.pricing?.discount || 0) + (order.pricing?.deliveryFee || 0) + (order.pricing?.tax || 0);
          const actualTotal = order.pricing?.total || 0;
          const difference = actualTotal - calculatedTotal;
          // If difference is positive and reasonable (between 0 and 50), assume it's platform fee
          platformFee = (difference > 0 && difference <= 50) ? difference : 0;
        }
      }

      // For report: itemDiscount is the discount applied to items
      const itemDiscount = discount;
      // Discounted amount is subtotal after discount
      const discountedAmount = Math.max(0, subtotal - discount);
      // Coupon discount (if coupon was applied, it's part of discount)
      const couponDiscount = couponCode ? discount : 0;
      // Referral discount (not currently in model, default to 0)
      const referralDiscount = 0;
      // VAT/Tax
      const vatTax = tax;
      // Delivery charge
      const deliveryCharge = deliveryFee;
      // Total item amount (subtotal before discounts)
      const totalItemAmount = subtotal;
      // Order amount (final total)
      const orderAmount = order.pricing?.total || 0;

      return {
        sl: skip + index + 1,
        orderId: order.orderId,
        id: order._id.toString(),
        date: dateStr,
        time: timeStr,
        customerName: order.userId?.name || 'Unknown',
        customerPhone: customerPhone,
        customerEmail: order.userId?.email || '',
        restaurant: order.restaurantName || order.restaurantId?.name || 'Unknown Restaurant',
        restaurantId: order.restaurantId?.toString() || order.restaurantId || '',
        // Report-specific fields
        totalItemAmount: totalItemAmount,
        itemDiscount: itemDiscount,
        discountedAmount: discountedAmount,
        couponDiscount: couponDiscount,
        referralDiscount: referralDiscount,
        vatTax: vatTax,
        deliveryCharge: deliveryCharge,
        platformFee: platformFee,
        totalAmount: orderAmount,
        // Original fields
        paymentStatus: paymentStatusDisplay,
        paymentType: (() => {
          const paymentMethod = order.payment?.method;
          if (paymentMethod === 'cash' || paymentMethod === 'cod') {
            return 'Cash on Delivery';
          } else if (paymentMethod === 'wallet') {
            return 'Wallet';
          } else {
            return 'Online';
          }
        })(),
        paymentCollectionStatus: (order.payment?.method === 'cash' || order.payment?.method === 'cod')
          ? (order.status === 'delivered' ? 'Collected' : 'Not Collected')
          : 'Collected',
        orderStatus: orderStatusDisplay,
        status: order.status, // Backend status
        deliveryType: deliveryType,
        items: order.items || [],
        address: order.address || {},
        deliveryPartnerName: order.deliveryPartnerId?.name || null,
        deliveryPartnerPhone: order.deliveryPartnerId?.phone || null,
        estimatedDeliveryTime: order.estimatedDeliveryTime || 30,
        deliveredAt: order.deliveredAt,
        cancellationReason: order.cancellationReason || null,
        cancelledAt: order.cancelledAt || null,
        cancelledBy: order.cancelledBy || null,
        tracking: order.tracking || {},
        deliveryState: order.deliveryState || {},
        billImageUrl: order.billImageUrl || null, // Bill image captured by delivery boy
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
        // Zone info from assignmentInfo
        zoneId: order.assignmentInfo?.zoneId || null,
        zoneName: order.assignmentInfo?.zoneName || null,
        // Refund status from settlement
        refundStatus: refundStatusMap.get(order._id.toString()) || null
      };
    });

    const responsePayload = {
      orders: transformedOrders,
      pagination: {
        page: parseInt(page),
        limit: safeLimit,
        total,
        pages: Math.ceil(total / safeLimit)
      }
    };
    adminOrdersCache.set(cacheKey, { timestamp: Date.now(), data: responsePayload });
    return successResponse(res, 200, 'Orders retrieved successfully', hideCustomerPhoneForStaff(req, responsePayload));
  } catch (error) {
    console.error('Error fetching admin orders:', error);
    return errorResponse(res, 500, 'Failed to fetch orders');
  }
});

/**
 * Get order by ID for admin
 * GET /api/admin/orders/:id
 */
export const getOrderById = asyncHandler(async (req, res) => {
  try {
    const { id } = req.params;

    let order = null;

    // Base payment filter for security
    const paymentFilter = {
      $or: [
        { 'payment.method': 'cash' },
        {
          $and: [
            { 'payment.method': { $in: ['razorpay', 'wallet', 'upi', 'card', 'online'] } },
            { 'payment.status': 'completed' }
          ]
        },
        {
          $and: [
            { 'payment.method': { $exists: false } },
            { 'payment.status': 'completed' }
          ]
        }
      ]
    };

    // Try MongoDB _id first
    if (mongoose.Types.ObjectId.isValid(id) && id.length === 24) {
      order = await Order.findOne({ _id: id, ...paymentFilter })
        .populate('userId', 'name email phone')
        .populate('restaurantId', 'name slug location address phone')
        .populate('deliveryPartnerId', 'name phone availability')
        .lean();
    }

    // If not found, try by orderId
    if (!order) {
      order = await Order.findOne({ orderId: id, ...paymentFilter })
        .populate('userId', 'name email phone')
        .populate('restaurantId', 'name slug location address phone')
        .populate('deliveryPartnerId', 'name phone availability')
        .lean();
    }

    if (!order) {
      return errorResponse(res, 404, 'Order not found');
    }

    // Employees with "staff" role must not see customer mobile number
    if (req.user?.role === 'staff' && order.userId && typeof order.userId === 'object') {
      order.userId = { ...order.userId, phone: '' };
    }

    return successResponse(res, 200, 'Order retrieved successfully', {
      order
    });
  } catch (error) {
    console.error('Error fetching order:', error);
    return errorResponse(res, 500, 'Failed to fetch order');
  }
});

const findOrderByIdOrOrderId = async (id) => {
  let order = null;

  // Base payment filter for security
  const paymentFilter = {
    $or: [
      { 'payment.method': 'cash' },
      {
        $and: [
          { 'payment.method': { $in: ['razorpay', 'wallet', 'upi', 'card', 'online'] } },
          { 'payment.status': 'completed' }
        ]
      },
      {
        $and: [
          { 'payment.method': { $exists: false } },
          { 'payment.status': 'completed' }
        ]
      }
    ]
  };

  if (mongoose.Types.ObjectId.isValid(id) && id.length === 24) {
    order = await Order.findOne({ _id: id, ...paymentFilter });
  }

  if (!order) {
    order = await Order.findOne({ orderId: id, ...paymentFilter });
  }

  return order;
};

/**
 * Accept order as admin
 * PATCH /api/admin/orders/:id/accept
 */
export const acceptOrder = asyncHandler(async (req, res) => {
  clearAdminOrdersCache();
  clearDashboardStatsCache();
  try {
    const { id } = req.params;
    const order = await findOrderByIdOrOrderId(id);

    if (!order) {
      return errorResponse(res, 404, "Order not found");
    }

    if (order.status === "preparing") {
      return successResponse(
        res,
        200,
        "Order is already accepted and preparing",
        { order }
      );
    }

    if (!["pending", "confirmed"].includes(order.status)) {
      return errorResponse(
        res,
        400,
        `Order cannot be accepted. Current status: ${order.status}`,
      );
    }

    if (order.status === "pending") {
      order.tracking.confirmed = { status: true, timestamp: new Date() };
    }

    // Admin acceptance explicitly moves order into preparation phase.
    order.status = "preparing";
    order.tracking.preparing = { status: true, timestamp: new Date() };
    await order.save();

    // Trigger delivery notifications so order appears in delivery app.
    // This mirrors the restaurant-side notify flow for unassigned preparing orders.
    if (!order.deliveryPartnerId) {
      try {
        const Restaurant = (await import('../../restaurant/models/Restaurant.js')).default;

        let restaurantDoc = null;
        if (mongoose.Types.ObjectId.isValid(order.restaurantId)) {
          restaurantDoc = await Restaurant.findById(order.restaurantId).lean();
        }
        if (!restaurantDoc) {
          restaurantDoc = await Restaurant.findOne({
            $or: [{ restaurantId: order.restaurantId }, { _id: order.restaurantId }],
          }).lean();
        }

        const coords = restaurantDoc?.location?.coordinates;
        if (coords && coords.length >= 2) {
          const [restaurantLng, restaurantLat] = coords;
          const priorityDeliveryBoys = await findNearestDeliveryBoys(
            restaurantLat,
            restaurantLng,
            order.restaurantId,
            5,
            20,
            order
          );

          if (priorityDeliveryBoys.length > 0) {
            const priorityIds = priorityDeliveryBoys.map((d) => d.deliveryPartnerId);
            order.assignmentInfo = {
              ...(order.assignmentInfo || {}),
              priorityNotifiedAt: new Date(),
              priorityDeliveryPartnerIds: priorityIds,
              notificationPhase: 'priority',
            };
            await order.save();

            const populatedOrder = await Order.findById(order._id)
              .populate('userId', 'name phone')
              .populate('restaurantId', 'name address location phone ownerPhone')
              .lean();
            if (populatedOrder) {
              await notifyMultipleDeliveryBoys(populatedOrder, priorityIds, 'priority');
            }
          } else {
            const expandedDeliveryBoys = await findNearestDeliveryBoys(
              restaurantLat,
              restaurantLng,
              order.restaurantId,
              50,
              50,
              order
            );
            const expandedIds = expandedDeliveryBoys.map((d) => d.deliveryPartnerId);
            if (expandedIds.length > 0) {
              order.assignmentInfo = {
                ...(order.assignmentInfo || {}),
                expandedNotifiedAt: new Date(),
                expandedDeliveryPartnerIds: expandedIds,
                notificationPhase: 'expanded',
              };
              await order.save();

              const populatedOrder = await Order.findById(order._id)
                .populate('userId', 'name phone')
                .populate('restaurantId', 'name address location phone ownerPhone')
                .lean();
              if (populatedOrder) {
                await notifyMultipleDeliveryBoys(populatedOrder, expandedIds, 'expanded');
              }
            }
          }
        }
      } catch (notifyErr) {
        console.error('Admin accept notification flow failed:', notifyErr);
      }
    }

    return successResponse(res, 200, "Order accepted successfully", {
      order: {
        id: order._id.toString(),
        orderId: order.orderId,
        status: order.status,
      },
    });
  } catch (error) {
    console.error("Error accepting order by admin:", error);
    return errorResponse(res, 500, "Failed to accept order");
  }
});

/**
 * Reject order as admin
 * PATCH /api/admin/orders/:id/reject
 */
export const rejectOrder = asyncHandler(async (req, res) => {
  clearAdminOrdersCache();
  clearDashboardStatsCache();
  try {
    const { id } = req.params;
    const { reason } = req.body;
    const order = await findOrderByIdOrOrderId(id);

    if (!order) {
      return errorResponse(res, 404, "Order not found");
    }

    if (!["pending", "confirmed", "preparing", "ready"].includes(order.status)) {
      return errorResponse(
        res,
        400,
        `Order cannot be rejected. Current status: ${order.status}`,
      );
    }

    order.status = "cancelled";
    order.cancelledBy = "admin";
    order.cancellationReason = reason?.trim()
      ? `Rejected by Admin: ${reason.trim()}`
      : "Rejected by Admin";

    await order.save();

    return successResponse(res, 200, "Order rejected successfully", {
      order: {
        id: order._id.toString(),
        orderId: order.orderId,
        status: order.status,
        cancelledBy: order.cancelledBy,
        cancellationReason: order.cancellationReason,
      },
    });
  } catch (error) {
    console.error("Error rejecting order by admin:", error);
    return errorResponse(res, 500, "Failed to reject order");
  }
});

/**
 * Delete order as admin (permanent delete)
 * DELETE /api/admin/orders/:id
 */
export const deleteOrder = asyncHandler(async (req, res) => {
  try {
    const { id } = req.params;
    const order = await findOrderByIdOrOrderId(id);

    if (!order) {
      return errorResponse(res, 404, 'Order not found');
    }

    await Order.findByIdAndDelete(order._id);

    return successResponse(res, 200, 'Order deleted successfully', {
      deletedOrderId: order.orderId,
      deletedId: order._id.toString()
    });
  } catch (error) {
    console.error('Error deleting order by admin:', error);
    return errorResponse(res, 500, 'Failed to delete order');
  }
});

/**
 * Get orders searching for deliveryman (ready orders without delivery partner)
 * GET /api/admin/orders/searching-deliveryman
 * Query params: page, limit, search
 */
export const getSearchingDeliverymanOrders = asyncHandler(async (req, res) => {

  try {
    console.log('🔍 Fetching searching deliveryman orders...');
    const {
      page = 1,
      limit = 50,
      search
    } = req.query;

    console.log('📋 Query params:', { page, limit, search });

    // Build base conditions for orders that are ready but don't have delivery partner assigned
    // deliveryPartnerId is ObjectId, so we only check for null or missing
    const baseConditions = {
      status: { $in: ['ready', 'preparing'] },
      $or: [
        { deliveryPartnerId: { $exists: false } },
        { deliveryPartnerId: null }
      ],
      // Security: Only show orders with successful payment (Online) or Cash
      $and: [
        {
          $or: [
            { 'payment.method': 'cash' },
            {
              $and: [
                { 'payment.method': { $in: ['razorpay', 'wallet', 'upi', 'card', 'online'] } },
                { 'payment.status': 'completed' }
              ]
            },
            {
              $and: [
                { 'payment.method': { $exists: false } },
                { 'payment.status': 'completed' }
              ]
            }
          ]
        }
      ]
    };

    // Build search conditions if search is provided
    let searchConditions = null;
    if (search) {
      const searchOrConditions = [
        { orderId: { $regex: search, $options: 'i' } }
      ];

      // If search looks like a phone number, search in customer data
      const phoneRegex = /[\d\s\+\-()]+/;
      if (phoneRegex.test(search)) {
        const User = (await import('../../auth/models/User.js')).default;
        const cleanSearch = search.replace(/\D/g, '');
        const userSearchQuery = { phone: { $regex: cleanSearch, $options: 'i' } };
        if (mongoose.Types.ObjectId.isValid(search)) {
          userSearchQuery._id = search;
        }
        const users = await User.find(userSearchQuery).select('_id').lean();
        const userIds = users.map(u => u._id);
        if (userIds.length > 0) {
          searchOrConditions.push({ userId: { $in: userIds } });
        }
      }

      // Also search by customer name
      const User = (await import('../../auth/models/User.js')).default;
      const usersByName = await User.find({
        name: { $regex: search, $options: 'i' }
      }).select('_id').lean();
      const userIdsByName = usersByName.map(u => u._id);
      if (userIdsByName.length > 0) {
        searchOrConditions.push({ userId: { $in: userIdsByName } });
      }

      if (searchOrConditions.length > 0) {
        searchConditions = { $or: searchOrConditions };
      }
    }

    // Combine all conditions
    const finalQuery = searchConditions
      ? { $and: [baseConditions, searchConditions] }
      : baseConditions;

    // Calculate pagination
    const skip = (parseInt(page) - 1) * parseInt(limit);

    console.log('🔎 Final query:', JSON.stringify(finalQuery, null, 2));

    // Fetch orders with population
    const orders = await Order.find(finalQuery)
      .populate('userId', 'name email phone')
      .populate('restaurantId', 'name slug')
      .sort({ createdAt: -1 })
      .limit(parseInt(limit))
      .skip(skip)
      .lean();

    // Get total count
    const total = await Order.countDocuments(finalQuery);

    console.log(`✅ Found ${orders.length} orders (total: ${total})`);

    // Transform orders to match frontend format
    const transformedOrders = orders.map((order, index) => {
      const orderDate = new Date(order.createdAt);
      const dateStr = orderDate.toLocaleDateString('en-GB', {
        day: '2-digit',
        month: 'short',
        year: 'numeric'
      }).toUpperCase();
      const timeStr = orderDate.toLocaleTimeString('en-US', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: true
      }).toUpperCase();

      // Get customer phone (masked for display)
      const customerPhone = order.userId?.phone || '';
      let maskedPhone = '';
      if (customerPhone && customerPhone.length > 2) {
        maskedPhone = `+${customerPhone.slice(0, 1)}${'*'.repeat(Math.max(0, customerPhone.length - 2))}${customerPhone.slice(-1)}`;
      } else if (customerPhone) {
        maskedPhone = customerPhone; // If too short, show as is
      }

      // Map payment status
      const paymentStatusMap = {
        'completed': 'Paid',
        'pending': 'Unpaid',
        'failed': 'Failed',
        'refunded': 'Refunded',
        'processing': 'Processing'
      };
      const paymentStatusDisplay = paymentStatusMap[order.payment?.status] || 'Unpaid';

      // Map order status for display
      const statusMap = {
        'pending': 'Pending',
        'confirmed': 'Accepted',
        'preparing': 'Pending',
        'ready': 'Pending',
        'out_for_delivery': 'Food On The Way',
        'delivered': 'Delivered',
        'cancelled': 'Canceled',
        'scheduled': 'Scheduled',
        'dine_in': 'Dine In'
      };
      const orderStatusDisplay = statusMap[order.status] || 'Pending';

      // Determine delivery type
      const deliveryType = order.deliveryFleet === 'standard' ?
        'Home Delivery' :
        (order.deliveryFleet === 'fast' ? 'Fast Delivery' : 'Home Delivery');

      // Format total amount
      const totalAmount = order.pricing?.total || 0;
      const formattedTotal = `$ ${totalAmount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

      return {
        id: order.orderId || order._id.toString(),
        sl: skip + index + 1,
        date: dateStr,
        time: timeStr,
        customerName: order.userId?.name || 'Unknown',
        customerPhone: maskedPhone,
        restaurant: order.restaurantName || order.restaurantId?.name || 'Unknown Restaurant',
        total: formattedTotal,
        paymentStatus: paymentStatusDisplay,
        orderStatus: orderStatusDisplay,
        deliveryType: deliveryType,
        // Additional fields for view order dialog
        orderId: order.orderId,
        _id: order._id.toString(),
        customerEmail: order.userId?.email || '',
        restaurantId: order.restaurantId?.toString() || order.restaurantId || '',
        items: order.items || [],
        address: order.address || {},
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
        status: order.status,
        pricing: order.pricing || {}
      };
    });

    return successResponse(res, 200, 'Searching deliveryman orders retrieved successfully', {
      orders: transformedOrders,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('❌ Error fetching searching deliveryman orders:', error);
    console.error('Error stack:', error.stack);
    return errorResponse(res, 500, error.message || 'Failed to fetch searching deliveryman orders');
  }
});

/**
 * Get ongoing orders (orders with delivery partner assigned but not delivered)
 * GET /api/admin/orders/ongoing
 * Query params: page, limit, search
 */
export const getOngoingOrders = asyncHandler(async (req, res) => {
  try {
    console.log('🔍 Fetching ongoing orders...');
    const {
      page = 1,
      limit = 50,
      search
    } = req.query;

    console.log('📋 Query params:', { page, limit, search });

    // Build base conditions for ongoing orders
    // Orders that have deliveryPartnerId assigned but are not delivered/cancelled
    const baseConditions = {
      deliveryPartnerId: { $exists: true, $ne: null },
      status: { $nin: ['delivered', 'cancelled'] }
    };

    // Build search conditions if search is provided
    let searchConditions = null;
    if (search) {
      const searchOrConditions = [
        { orderId: { $regex: search, $options: 'i' } }
      ];

      // If search looks like a phone number, search in customer data
      const phoneRegex = /[\d\s\+\-()]+/;
      if (phoneRegex.test(search)) {
        const User = (await import('../../auth/models/User.js')).default;
        const cleanSearch = search.replace(/\D/g, '');
        const userSearchQuery = { phone: { $regex: cleanSearch, $options: 'i' } };
        if (mongoose.Types.ObjectId.isValid(search)) {
          userSearchQuery._id = search;
        }
        const users = await User.find(userSearchQuery).select('_id').lean();
        const userIds = users.map(u => u._id);
        if (userIds.length > 0) {
          searchOrConditions.push({ userId: { $in: userIds } });
        }
      }

      // Also search by customer name
      const User = (await import('../../auth/models/User.js')).default;
      const usersByName = await User.find({
        name: { $regex: search, $options: 'i' }
      }).select('_id').lean();
      const userIdsByName = usersByName.map(u => u._id);
      if (userIdsByName.length > 0) {
        searchOrConditions.push({ userId: { $in: userIdsByName } });
      }

      if (searchOrConditions.length > 0) {
        searchConditions = { $or: searchOrConditions };
      }
    }

    // Combine all conditions
    const finalQuery = searchConditions
      ? { $and: [baseConditions, searchConditions] }
      : baseConditions;

    // Calculate pagination
    const skip = (parseInt(page) - 1) * parseInt(limit);

    console.log('🔎 Final query:', JSON.stringify(finalQuery, null, 2));

    // Fetch orders with population
    const orders = await Order.find(finalQuery)
      .populate('userId', 'name email phone')
      .populate('restaurantId', 'name slug')
      .populate('deliveryPartnerId', 'name phone')
      .sort({ createdAt: -1 })
      .limit(parseInt(limit))
      .skip(skip)
      .lean();

    // Get total count
    const total = await Order.countDocuments(finalQuery);

    console.log(`✅ Found ${orders.length} ongoing orders (total: ${total})`);

    // Transform orders to match frontend format
    const transformedOrders = orders.map((order, index) => {
      const orderDate = new Date(order.createdAt);
      const dateStr = orderDate.toLocaleDateString('en-GB', {
        day: '2-digit',
        month: 'short',
        year: 'numeric'
      }).toUpperCase();
      const timeStr = orderDate.toLocaleTimeString('en-US', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: true
      }).toUpperCase();

      // Get customer phone (masked for display)
      const customerPhone = order.userId?.phone || '';
      let maskedPhone = '';
      if (customerPhone && customerPhone.length > 2) {
        maskedPhone = `+${customerPhone.slice(0, 1)}${'*'.repeat(Math.max(0, customerPhone.length - 2))}${customerPhone.slice(-1)}`;
      } else if (customerPhone) {
        maskedPhone = customerPhone; // If too short, show as is
      }

      // Map payment status
      const paymentStatusMap = {
        'completed': 'Paid',
        'pending': 'Unpaid',
        'failed': 'Failed',
        'refunded': 'Refunded',
        'processing': 'Processing'
      };
      const paymentStatusDisplay = paymentStatusMap[order.payment?.status] || 'Unpaid';

      // Map order status for display with colors
      const statusMap = {
        'pending': { text: 'Pending', color: 'bg-gray-100 text-gray-600' },
        'confirmed': { text: 'Confirmed', color: 'bg-blue-50 text-blue-600' },
        'preparing': { text: 'Preparing', color: 'bg-yellow-50 text-yellow-600' },
        'ready': { text: 'Ready', color: 'bg-green-50 text-green-600' },
        'out_for_delivery': { text: 'Out For Delivery', color: 'bg-orange-100 text-orange-600' },
        'delivered': { text: 'Delivered', color: 'bg-green-100 text-green-600' },
        'cancelled': { text: 'Cancelled', color: 'bg-red-50 text-red-600' },
        'scheduled': { text: 'Scheduled', color: 'bg-purple-50 text-purple-600' },
        'dine_in': { text: 'Dine In', color: 'bg-indigo-50 text-indigo-600' }
      };

      // Check for handover status (when delivery partner has reached pickup)
      let orderStatusDisplay = statusMap[order.status]?.text || 'Pending';
      let orderStatusColor = statusMap[order.status]?.color || 'bg-gray-100 text-gray-600';

      // If delivery partner has reached pickup, show as "Handover"
      if (order.deliveryState?.currentPhase === 'at_pickup' ||
        order.deliveryState?.currentPhase === 'en_route_to_delivery' ||
        order.deliveryState?.currentPhase === 'at_delivery') {
        orderStatusDisplay = 'Handover';
        orderStatusColor = 'bg-blue-50 text-blue-600';
      }

      // Determine delivery type
      const deliveryType = order.deliveryFleet === 'standard' ?
        'Home Delivery' :
        (order.deliveryFleet === 'fast' ? 'Fast Delivery' : 'Home Delivery');

      // Format total amount
      const totalAmount = order.pricing?.total || 0;
      const formattedTotal = `$ ${totalAmount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

      return {
        id: order.orderId || order._id.toString(),
        sl: skip + index + 1,
        date: dateStr,
        time: timeStr,
        customerName: order.userId?.name || 'Unknown',
        customerPhone: maskedPhone,
        restaurant: order.restaurantName || order.restaurantId?.name || 'Unknown Restaurant',
        total: formattedTotal,
        paymentStatus: paymentStatusDisplay,
        orderStatus: orderStatusDisplay,
        orderStatusColor: orderStatusColor,
        deliveryType: deliveryType,
        // Additional fields for view order dialog
        orderId: order.orderId,
        _id: order._id.toString(),
        customerEmail: order.userId?.email || '',
        restaurantId: order.restaurantId?.toString() || order.restaurantId || '',
        items: order.items || [],
        address: order.address || {},
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
        status: order.status,
        pricing: order.pricing || {},
        deliveryPartnerName: order.deliveryPartnerId?.name || null,
        deliveryPartnerPhone: order.deliveryPartnerId?.phone || null
      };
    });

    return successResponse(res, 200, 'Ongoing orders retrieved successfully', {
      orders: transformedOrders,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('❌ Error fetching ongoing orders:', error);
    console.error('Error stack:', error.stack);
    return errorResponse(res, 500, error.message || 'Failed to fetch ongoing orders');
  }
});

/**
 * Get transaction report with summary statistics and order transactions
 * GET /api/admin/orders/transaction-report
 * Query params: page, limit, search, zone, restaurant, fromDate, toDate
 */
export const getTransactionReport = asyncHandler(async (req, res) => {
  try {
    console.log('🔍 Fetching transaction report...');
    const {
      page = 1,
      limit = 50,
      search,
      zone,
      restaurant,
      fromDate,
      toDate,
      metric
    } = req.query;

    const isRevenueMetricView = metric === 'gross' || metric === 'total';

    console.log('📋 Query params:', { page, limit, search, zone, restaurant, fromDate, toDate, metric });

    // Build query for orders
    const query = {};

    if (isRevenueMetricView) {
      query.status = 'delivered';
    }

    // Date range filter
    if (fromDate || toDate) {
      const dateField = isRevenueMetricView ? 'deliveredAt' : 'createdAt';
      query[dateField] = {};
      if (fromDate) {
        const startDate = new Date(fromDate);
        startDate.setHours(0, 0, 0, 0);
        query[dateField].$gte = startDate;
      }
      if (toDate) {
        const endDate = new Date(toDate);
        endDate.setHours(23, 59, 59, 999);
        query[dateField].$lte = endDate;
      }
    }

    // Restaurant filter
    if (restaurant && restaurant !== 'All restaurants') {
      query.restaurantName = { $regex: restaurant, $options: 'i' };
    }

    // Zone filter
    if (zone && zone !== 'All Zones') {
      const Zone = (await import('../models/Zone.js')).default;
      const zoneDoc = await Zone.findOne({
        name: { $regex: zone, $options: 'i' }
      }).select('_id name coordinates boundary').lean();

      if (zoneDoc) {
        const Restaurant = (await import('../../restaurant/models/Restaurant.js')).default;
        const allRestaurants = await Restaurant.find({ isActive: true }).select('_id restaurantId location').lean();

        const restaurantIdsInZone = allRestaurants.filter(r => {
          const lat = r.location?.latitude || r.location?.coordinates?.[1];
          const lng = r.location?.longitude || r.location?.coordinates?.[0];
          if (!lat || !lng || !zoneDoc.coordinates) return false;

          let inside = false;
          const coords = zoneDoc.coordinates;
          for (let i = 0, j = coords.length - 1; i < coords.length; j = i++) {
            const xi = coords[i].longitude, yi = coords[i].latitude;
            const xj = coords[j].longitude, yj = coords[j].latitude;
            const intersect = ((yi > lat) !== (yj > lat)) && (lng < (xj - xi) * (lat - yi) / (yj - yi) + xi);
            if (intersect) inside = !inside;
          }
          return inside;
        }).flatMap(r => [r._id?.toString(), r.restaurantId]).filter(Boolean);

        query.$or = [
          { 'assignmentInfo.zoneName': { $regex: zone, $options: 'i' } },
          { restaurantId: { $in: restaurantIdsInZone } }
        ];
      }
    }

    // Search filter (case-insensitive: orderId + customer name/phone)
    if (search) {
      const searchOrConditions = [
        { orderId: { $regex: search, $options: 'i' } }
      ];

      // Search by customer phone
      const phoneRegex = /[\d\s\+\-()]+/;
      if (phoneRegex.test(search)) {
        const User = (await import('../../auth/models/User.js')).default;
        const cleanSearch = search.replace(/\D/g, '');
        const usersByPhone = await User.find({
          phone: { $regex: cleanSearch, $options: 'i' }
        }).select('_id').lean();
        const userIdsByPhone = usersByPhone.map((u) => u._id);
        if (userIdsByPhone.length > 0) {
          searchOrConditions.push({ userId: { $in: userIdsByPhone } });
        }
      }

      // Search by customer name
      {
        const User = (await import('../../auth/models/User.js')).default;
        const usersByName = await User.find({
          name: { $regex: search, $options: 'i' }
        }).select('_id').lean();
        const userIdsByName = usersByName.map((u) => u._id);
        if (userIdsByName.length > 0) {
          searchOrConditions.push({ userId: { $in: userIdsByName } });
        }
      }

      if (query.$or) {
        const existingOr = query.$or;
        delete query.$or;
        query.$and = [
          { $or: existingOr },
          { $or: searchOrConditions }
        ];
      } else {
        query.$or = searchOrConditions;
      }
    }

    // Calculate pagination
    const skip = (parseInt(page) - 1) * parseInt(limit);

    // Fetch orders with population
    const orders = await Order.find(query)
      .populate('userId', 'name email phone')
      .populate('restaurantId', 'name slug')
      .sort({ createdAt: -1 })
      .limit(parseInt(limit))
      .skip(skip)
      .lean();

    // Get total count
    const total = await Order.countDocuments(query);

    // Calculate summary statistics
    const AdminCommission = (await import('../models/AdminCommission.js')).default;
    const OrderSettlement = (await import('../../order/models/OrderSettlement.js')).default;

    // Build date query for summary stats
    const summaryDateQuery = {};
    if (fromDate || toDate) {
      summaryDateQuery.orderDate = {};
      if (fromDate) {
        const startDate = new Date(fromDate);
        startDate.setHours(0, 0, 0, 0);
        summaryDateQuery.orderDate.$gte = startDate;
      }
      if (toDate) {
        const endDate = new Date(toDate);
        endDate.setHours(23, 59, 59, 999);
        summaryDateQuery.orderDate.$lte = endDate;
      }
    }

    // Build restaurant filter for summary
    let summaryRestaurantQuery = {};
    if (restaurant && restaurant !== 'All restaurants') {
      const Restaurant = (await import('../../restaurant/models/Restaurant.js')).default;
      const restaurantDoc = await Restaurant.findOne({
        $or: [
          { name: { $regex: restaurant, $options: 'i' } },
          { _id: mongoose.Types.ObjectId.isValid(restaurant) ? restaurant : null },
          { restaurantId: restaurant }
        ]
      }).select('_id restaurantId').lean();

      if (restaurantDoc) {
        summaryRestaurantQuery.restaurantId = restaurantDoc._id || restaurantDoc.restaurantId;
      }
    }

    // summaryQuery respects all filters (Zone, Restaurant, Date, status via query)
    const summaryQuery = { ...query };
    if (metric === undefined) {
      delete summaryQuery.status;
    }

    const allOrdersForSummary = await Order.find(summaryQuery).lean();

    // Financial base query for "Completed/Earnings" should also respect all filters
    const financialBaseQuery = { ...query };

    // If we're not in a specific metric view, we use the same primary status/date as used for the main list 
    // to ensure summary boxes match the table results perfectly.
    const completedOrdersRaw = await Order.find({
      ...financialBaseQuery,
      status: 'delivered'
    }).lean();

    // Calculate completed transactions (delivered + paid orders)
    const completedOrders = completedOrdersRaw;
    const completedTransaction = completedOrders.reduce((sum, order) =>
      sum + (order.pricing?.total || 0), 0
    );

    // Calculate refunded transactions
    const refundedOrders = allOrdersForSummary.filter(order =>
      order.payment?.status === 'refunded' || order.status === 'cancelled'
    );
    const refundedTransaction = refundedOrders.reduce((sum, order) =>
      sum + (order.pricing?.total || 0), 0
    );

    // Build order-id based lookup for accurate "Admin Earning" when payments are updated.
    // Some environments may miss AdminCommission docs for older/manual flows, so we fall back
    // to settlement + pricing data without breaking existing calculations.
    const completedOrderIds = completedOrders.map((order) => order._id);
    const [adminCommissions, settlements] = await Promise.all([
      completedOrderIds.length
        ? AdminCommission.find({
          orderId: { $in: completedOrderIds },
          status: 'completed'
        }).lean()
        : [],
      completedOrderIds.length
        ? OrderSettlement.find({ orderId: { $in: completedOrderIds } })
          .select('orderId userPayment.platformFee adminEarning restaurantEarning deliveryPartnerEarning')
          .lean()
        : []
    ]);

    const commissionByOrderId = new Map(
      adminCommissions.map((commission) => [commission.orderId?.toString(), commission])
    );
    const settlementByOrderId = new Map(
      settlements.map((settlement) => [settlement.orderId?.toString(), settlement])
    );

    const getFallbackPlatformFee = (order, settlement) => {
      const pricingPlatformFee = Number(order.pricing?.platformFee);
      if (Number.isFinite(pricingPlatformFee) && pricingPlatformFee >= 0) {
        return pricingPlatformFee;
      }

      const settlementPlatformFee = Number(settlement?.userPayment?.platformFee);
      if (Number.isFinite(settlementPlatformFee) && settlementPlatformFee >= 0) {
        return settlementPlatformFee;
      }

      // Legacy fallback when platform fee is stored inside total.
      const subtotal = Number(order.pricing?.subtotal) || 0;
      const discount = Number(order.pricing?.discount) || 0;
      const deliveryFee = Number(order.pricing?.deliveryFee) || 0;
      const tax = Number(order.pricing?.tax) || 0;
      const expectedTotal = subtotal - discount + deliveryFee + tax;
      const actualTotal = Number(order.pricing?.total) || 0;
      const impliedPlatformFee = actualTotal - expectedTotal;
      return impliedPlatformFee > 0 ? impliedPlatformFee : 0;
    };

    const adminEarning = completedOrders.reduce((sum, order) => {
      const orderId = order._id?.toString();
      const commission = commissionByOrderId.get(orderId);
      const settlement = settlementByOrderId.get(orderId);

      const earningFromCommission = Number(commission?.commissionAmount);
      if (Number.isFinite(earningFromCommission)) {
        return sum + earningFromCommission;
      }

      const earningFromSettlement = Number(settlement?.adminEarning?.commission);
      if (Number.isFinite(earningFromSettlement)) {
        return sum + earningFromSettlement;
      }

      return sum + getFallbackPlatformFee(order, settlement);
    }, 0);

    const restaurantEarning = completedOrders.reduce((sum, order) => {
      const orderId = order._id?.toString();
      const commission = commissionByOrderId.get(orderId);
      const settlement = settlementByOrderId.get(orderId);

      const earningFromCommission = Number(commission?.restaurantEarning);
      if (Number.isFinite(earningFromCommission)) {
        return sum + earningFromCommission;
      }

      const earningFromSettlement = Number(settlement?.restaurantEarning?.netEarning);
      if (Number.isFinite(earningFromSettlement)) {
        return sum + earningFromSettlement;
      }

      const subtotal = Number(order.pricing?.subtotal) || 0;
      const discount = Number(order.pricing?.discount) || 0;
      return sum + Math.max(0, subtotal - discount);
    }, 0);

    const deliverymanEarningFromOrders = completedOrders.reduce((sum, order) => {
      const orderId = order._id?.toString();
      const settlement = settlementByOrderId.get(orderId);

      const settlementEarning = Number(settlement?.deliveryPartnerEarning?.totalEarning);
      if (Number.isFinite(settlementEarning)) {
        return sum + settlementEarning;
      }

      return sum + (Number(order.pricing?.deliveryFee) || 0) * 0.8;
    }, 0);

    // Keep delivery earning aligned with dashboard logic: filters for existing delivery partners and payout transactions.
    const Delivery = (await import('../../delivery/models/Delivery.js')).default;
    const existingDeliveryPartnerIds = await Delivery.find({})
      .distinct("_id")
      .catch(() => []);

    const DeliveryWallet = (await import('../../delivery/models/DeliveryWallet.js')).default;
    const deliveryWalletPipeline = [
      {
        $match: {
          ...(Array.isArray(existingDeliveryPartnerIds) && existingDeliveryPartnerIds.length > 0
            ? { deliveryId: { $in: existingDeliveryPartnerIds } }
            : {})
        }
      },
      { $unwind: '$transactions' },
      {
        $addFields: {
          effectiveTransactionDate: {
            $ifNull: ['$transactions.createdAt', '$transactions.processedAt']
          }
        }
      },
      {
        $match: {
          'transactions.type': 'payment',
          'transactions.status': 'Completed',
          ...(fromDate || toDate
            ? {
              effectiveTransactionDate: {
                ...(fromDate ? { $gte: new Date(new Date(fromDate).setHours(0, 0, 0, 0)) } : {}),
                ...(toDate ? { $lte: new Date(new Date(toDate).setHours(23, 59, 59, 999)) } : {})
              }
            }
            : {})
        }
      },
      {
        $group: {
          _id: null,
          total: { $sum: { $ifNull: ['$transactions.amount', 0] } }
        }
      }
    ];
    const deliveryWalletResult = await DeliveryWallet.aggregate(deliveryWalletPipeline);
    const deliverymanEarningFromWallets = Number(deliveryWalletResult?.[0]?.total || 0);

    // If filters are active, we ALWAYS rely on order-based calculations (which are correctly filtered)
    // Wallet transactions are typically global/accumulated and don't easily map to restaurants/zones.
    const hasActiveFilters = (restaurant && restaurant !== 'All restaurants') || (zone && zone !== 'All Zones') || search;
    const deliverymanEarning = (hasActiveFilters)
      ? deliverymanEarningFromOrders
      : (deliverymanEarningFromWallets || deliverymanEarningFromOrders);

    // Gross revenue: total value of completed paid transactions.
    const grossRevenue = completedTransaction;

    // Total revenue aligned with dashboard:
    // commission + platform fee + GST + delivery earning.
    // Use pricing.tax from the Order model as the primary source of truth for GST to match the dashboard.
    const settlementRevenueBreakdown = completedOrders.reduce((sum, order) => {
      const orderId = order._id?.toString();
      const settlement = settlementByOrderId.get(orderId);

      // Always pull GST from the order itself for dashboard consistency
      sum.gst += Number(order.pricing?.tax) || 0;

      if (settlement?.adminEarning) {
        sum.commission += Number(settlement.adminEarning.commission) || 0;
        sum.platformFee += Number(settlement.adminEarning.platformFee) || 0;
        return sum;
      }

      // Fallback to existing admin earning calculation when full settlement split is unavailable.
      const commission = commissionByOrderId.get(orderId);
      const earningFromCommission = Number(commission?.commissionAmount);
      if (Number.isFinite(earningFromCommission)) {
        sum.commission += earningFromCommission;
        return sum;
      }

      return sum;
    }, { commission: 0, platformFee: 0, gst: 0 });
    const totalRevenue =
      settlementRevenueBreakdown.commission +
      settlementRevenueBreakdown.platformFee +
      settlementRevenueBreakdown.gst +
      deliverymanEarning;

    // Transform orders to match frontend format
    const transformedTransactions = orders.map((order, index) => {
      const subtotal = order.pricing?.subtotal || 0;
      const discount = order.pricing?.discount || 0;
      const deliveryFee = order.pricing?.deliveryFee || 0;
      const tax = order.pricing?.tax || 0;
      const couponCode = order.pricing?.couponCode || null;

      // For report: itemDiscount is the discount applied to items
      const itemDiscount = discount;
      // Discounted amount is subtotal after discount
      const discountedAmount = Math.max(0, subtotal - discount);
      // Coupon discount (if coupon was applied, it's part of discount)
      const couponDiscount = couponCode ? discount : 0;
      // Referral discount (not currently in model, default to 0)
      const referralDiscount = 0;
      // VAT/Tax
      const vatTax = tax;
      // Delivery charge
      const deliveryCharge = deliveryFee;
      // Total item amount (subtotal before discounts)
      const totalItemAmount = subtotal;
      // Order amount (final total)
      const orderAmount = order.pricing?.total || 0;

      return {
        id: order._id.toString(),
        orderId: order.orderId,
        restaurant: order.restaurantName || order.restaurantId?.name || 'Unknown Restaurant',
        customerName: order.userId?.name || 'Invalid Customer Data',
        totalItemAmount: totalItemAmount,
        itemDiscount: itemDiscount,
        couponDiscount: couponDiscount,
        referralDiscount: referralDiscount,
        discountedAmount: discountedAmount,
        vatTax: vatTax,
        deliveryCharge: deliveryCharge,
        orderAmount: orderAmount,
      };
    });

    return successResponse(res, 200, 'Transaction report retrieved successfully', {
      summary: {
        completedTransaction,
        refundedTransaction,
        adminEarning,
        restaurantEarning,
        deliverymanEarning,
        grossRevenue,
        totalRevenue,
        totalGST: settlementRevenueBreakdown.gst
      },
      transactions: transformedTransactions,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('❌ Error fetching transaction report:', error);
    console.error('Error stack:', error.stack);
    return errorResponse(res, 500, error.message || 'Failed to fetch transaction report');
  }
});

/**
 * Get restaurant report with statistics for each restaurant
 * GET /api/admin/orders/restaurant-report
 * Query params: zone, all (active/inactive), type (commission/subscription), time, search
 */
export const getRestaurantReport = asyncHandler(async (req, res) => {
  try {
    console.log('🔍 Fetching restaurant report...');
    const {
      zone,
      all,
      type,
      time,
      search
    } = req.query;

    console.log('📋 Query params:', { zone, all, type, time, search });

    const Restaurant = (await import('../../restaurant/models/Restaurant.js')).default;
    const AdminCommission = (await import('../models/AdminCommission.js')).default;
    const FeedbackExperience = (await import('../models/FeedbackExperience.js')).default;

    // Build restaurant query
    const restaurantQuery = {};

    // Zone filter with robust polygon-based spatial check
    if (zone && zone !== 'All Zones') {
      const Zone = (await import('../models/Zone.js')).default;
      const zoneDoc = await Zone.findOne({
        name: { $regex: zone, $options: 'i' }
      }).select('_id name coordinates boundary').lean();

      if (zoneDoc && Array.isArray(zoneDoc.coordinates)) {
        // Find ALL restaurants and check which ones fall inside the zone polygon
        const allRestaurants = await Restaurant.find({}).select('_id restaurantId location').lean();

        // Separate ObjectIds and String IDs to avoid CastError
        const restaurantInternalIds = [];
        const restaurantSlugIds = [];

        allRestaurants.forEach(r => {
          const lat = r.location?.latitude || r.location?.coordinates?.[1];
          const lng = r.location?.longitude || r.location?.coordinates?.[0];
          if (!lat || !lng || !zoneDoc.coordinates) return;

          let inside = false;
          const coords = zoneDoc.coordinates;
          for (let i = 0, j = coords.length - 1; i < coords.length; j = i++) {
            const xi = coords[i].longitude, yi = coords[i].latitude;
            const xj = coords[j].longitude, yj = coords[j].latitude;
            const intersect = ((yi > lat) !== (yj > lat)) && (lng < (xj - xi) * (lat - yi) / (yj - yi) + xi);
            if (intersect) inside = !inside;
          }

          if (inside) {
            if (r._id) restaurantInternalIds.push(r._id);
            if (r.restaurantId) restaurantSlugIds.push(r.restaurantId);
          }
        });

        if (restaurantInternalIds.length > 0 || restaurantSlugIds.length > 0) {
          restaurantQuery.$or = [];
          if (restaurantInternalIds.length > 0) {
            restaurantQuery.$or.push({ _id: { $in: restaurantInternalIds } });
          }
          if (restaurantSlugIds.length > 0) {
            restaurantQuery.$or.push({ restaurantId: { $in: restaurantSlugIds } });
          }
        } else {
          return successResponse(res, 200, 'No restaurants found in this zone', { restaurants: [], count: 0 });
        }
      }
    }

    // Active/Inactive filter
    if (all && all !== 'All') {
      restaurantQuery.isActive = all === 'Active';
    }

    // Search filter
    if (search) {
      const searchCondition = {
        $or: [
          { name: { $regex: search, $options: 'i' } },
          { restaurantId: { $regex: search, $options: 'i' } }
        ]
      };

      if (restaurantQuery.$or) {
        const existingOrCondition = [...restaurantQuery.$or];
        const existingConditions = { ...restaurantQuery };
        delete existingConditions.$or;
        Object.assign(restaurantQuery, {
          $and: [
            { $or: existingOrCondition },
            searchCondition,
            existingConditions
          ].filter((condition) => Object.keys(condition).length > 0)
        });
      } else {
        Object.assign(restaurantQuery, searchCondition);
      }
    }

    // Get all restaurants matching the query
    const restaurants = await Restaurant.find(restaurantQuery)
      .select('_id restaurantId name profileImage rating totalRatings isActive')
      .lean();

    console.log(`📊 Found ${restaurants.length} restaurants`);

    // Date range filter for orders
    let dateQuery = {};
    if (time && time !== 'All Time') {
      const now = new Date();
      dateQuery.createdAt = {};

      if (time === 'Today') {
        const startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const endDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59);
        dateQuery.createdAt.$gte = startDate;
        dateQuery.createdAt.$lte = endDate;
      } else if (time === 'This Week') {
        const dayOfWeek = now.getDay();
        const diff = now.getDate() - dayOfWeek;
        const startDate = new Date(now.getFullYear(), now.getMonth(), diff);
        const endDate = new Date(now.getFullYear(), now.getMonth(), diff + 6, 23, 59, 59);
        dateQuery.createdAt.$gte = startDate;
        dateQuery.createdAt.$lte = endDate;
      } else if (time === 'This Month') {
        const startDate = new Date(now.getFullYear(), now.getMonth(), 1);
        const endDate = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59);
        dateQuery.createdAt.$gte = startDate;
        dateQuery.createdAt.$lte = endDate;
      } else if (time === 'This Year') {
        const startDate = new Date(now.getFullYear(), 0, 1);
        const endDate = new Date(now.getFullYear(), 11, 31, 23, 59, 59);
        dateQuery.createdAt.$gte = startDate;
        dateQuery.createdAt.$lte = endDate;
      }
    }

    // Process each restaurant
    const restaurantReports = await Promise.all(
      restaurants.map(async (restaurant) => {
        const restaurantId = restaurant._id?.toString();
        const restaurantIdField = restaurant.restaurantId;

        // Build order query for this restaurant
        const orderQuery = {
          ...dateQuery,
          $or: [
            { restaurantId: restaurantId },
            { restaurantId: restaurantIdField }
          ]
        };

        // Get orders for this restaurant
        const orders = await Order.find(orderQuery).lean();

        // Calculate statistics
        const totalOrder = orders.length;

        // Total order amount
        const totalOrderAmount = orders.reduce((sum, order) =>
          sum + (order.pricing?.total || 0), 0
        );

        // Total discount given
        const totalDiscountGiven = orders.reduce((sum, order) =>
          sum + (order.pricing?.discount || 0), 0
        );

        // Total VAT/TAX
        const totalVATTAX = orders.reduce((sum, order) =>
          sum + (order.pricing?.tax || 0), 0
        );

        // Get unique food items (count distinct itemIds from all orders)
        const uniqueItemIds = new Set();
        orders.forEach(order => {
          if (order.items && Array.isArray(order.items)) {
            order.items.forEach(item => {
              if (item.itemId) {
                uniqueItemIds.add(item.itemId);
              }
            });
          }
        });
        const totalFood = uniqueItemIds.size;

        // Get admin commission for this restaurant
        const restaurantObjectId = restaurant._id instanceof mongoose.Types.ObjectId
          ? restaurant._id
          : new mongoose.Types.ObjectId(restaurant._id);

        const commissionQuery = {
          restaurantId: restaurantObjectId,
          status: 'completed'
        };

        if (dateQuery.createdAt) {
          commissionQuery.orderDate = dateQuery.createdAt;
        }

        const commissions = await AdminCommission.find(commissionQuery).lean();
        const totalAdminCommission = commissions.reduce((sum, comm) =>
          sum + (comm.commissionAmount || 0), 0
        );

        // Get ratings from FeedbackExperience
        const ratingStats = await FeedbackExperience.aggregate([
          {
            $match: {
              restaurantId: restaurantObjectId,
              rating: { $exists: true, $ne: null, $gt: 0 }
            }
          },
          {
            $group: {
              _id: null,
              averageRating: { $avg: '$rating' },
              totalRatings: { $sum: 1 }
            }
          }
        ]);

        const averageRatings = ratingStats[0]?.averageRating || restaurant.rating || 0;
        const reviews = ratingStats[0]?.totalRatings || restaurant.totalRatings || 0;

        // Format currency values
        const formatCurrency = (amount) => {
          return `₹${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        };

        const report = {
          sl: 0, // Will be set in frontend
          id: restaurantId,
          restaurantName: restaurant.name,
          icon: restaurant.profileImage?.url || restaurant.profileImage || null,
          totalFood,
          totalOrder,
          totalOrderAmount: formatCurrency(totalOrderAmount),
          totalDiscountGiven: formatCurrency(totalDiscountGiven),
          totalAdminCommission: formatCurrency(totalAdminCommission),
          totalVATTAX: formatCurrency(totalVATTAX),
          averageRatings: parseFloat(averageRatings.toFixed(1)),
          reviews
        };

        // Keep report focused on restaurants that actually have order activity.
        // This prevents newly onboarded but non-transacting restaurants from showing in report table.
        const hasReportActivity = report.totalOrder > 0;
        if (!hasReportActivity) {
          return null;
        }

        return report;
      })
    );

    // Filter by type (Commission/Subscription)
    let filteredReports = restaurantReports.filter(Boolean);
    if (type && type !== 'All types') {
      const targetModel = type.toLowerCase().includes('subscription') ? 'Subscription Base' : 'Commission Base';
      const typedRestaurants = await Restaurant.find({ businessModel: targetModel }).distinct('_id');
      const typedIds = typedRestaurants.map(id => id.toString());
      filteredReports = filteredReports.filter(report => typedIds.includes(report.id));
    }

    // Sort by restaurant name
    filteredReports.sort((a, b) => a.restaurantName.localeCompare(b.restaurantName));

    // Add serial numbers
    filteredReports = filteredReports.map((report, index) => ({
      ...report,
      sl: index + 1
    }));

    return successResponse(res, 200, 'Restaurant report retrieved successfully', {
      restaurants: filteredReports,
      pagination: {
        page: 1,
        limit: 1000,
        total: filteredReports.length,
        pages: 1
      }
    });
  } catch (error) {
    console.error('❌ Error fetching restaurant report:', error);
    console.error('Error stack:', error.stack);
    return errorResponse(res, 500, error.message || 'Failed to fetch restaurant report');
  }
});

/**
 * Get refund requests (restaurant cancelled orders with pending refunds)
 * GET /api/admin/refund-requests
 */
export const getRefundRequests = asyncHandler(async (req, res) => {
  try {
    console.log('✅ getRefundRequests route hit!');
    console.log('Request URL:', req.url);
    console.log('Request method:', req.method);
    console.log('Request query:', req.query);

    const {
      page = 1,
      limit = 50,
      search,
      fromDate,
      toDate,
      restaurant
    } = req.query;

    console.log('🔍 Fetching refund requests with params:', { page, limit, search, fromDate, toDate, restaurant });

    // Build query for restaurant cancelled orders with pending refunds
    const query = {
      status: 'cancelled',
      cancellationReason: {
        $regex: /rejected by restaurant|restaurant rejected|restaurant cancelled|restaurant is too busy|item not available|outside delivery area|kitchen closing|technical issue/i
      }
    };

    console.log('📋 Initial query:', JSON.stringify(query, null, 2));

    // Restaurant filter
    if (restaurant && restaurant !== 'All restaurants') {
      try {
        const Restaurant = (await import('../../restaurant/models/Restaurant.js')).default;
        const restaurantDoc = await Restaurant.findOne({
          $or: [
            { name: { $regex: restaurant, $options: 'i' } },
            ...(mongoose.Types.ObjectId.isValid(restaurant) ? [{ _id: restaurant }] : []),
            { restaurantId: restaurant }
          ]
        }).select('_id restaurantId').lean();

        if (restaurantDoc) {
          query.restaurantId = restaurantDoc._id?.toString() || restaurantDoc.restaurantId;
        }
      } catch (error) {
        console.error('Error filtering by restaurant:', error);
        // Continue without restaurant filter if there's an error
      }
    }

    // Date range filter
    if (fromDate || toDate) {
      query.cancelledAt = {};
      if (fromDate) {
        const startDate = new Date(fromDate);
        startDate.setHours(0, 0, 0, 0);
        query.cancelledAt.$gte = startDate;
      }
      if (toDate) {
        const endDate = new Date(toDate);
        endDate.setHours(23, 59, 59, 999);
        query.cancelledAt.$lte = endDate;
      }
    }

    // Search filter - build search conditions separately
    const searchConditions = [];
    if (search) {
      searchConditions.push(
        { orderId: { $regex: search, $options: 'i' } },
        { restaurantName: { $regex: search, $options: 'i' } }
      );
    }

    // Combine search with existing query
    if (searchConditions.length > 0) {
      if (Object.keys(query).length > 0 && !query.$and) {
        // Convert existing query to $and format
        const existingQuery = { ...query };
        query = {
          $and: [
            existingQuery,
            { $or: searchConditions }
          ]
        };
      } else if (query.$and) {
        // Add search to existing $and
        query.$and.push({ $or: searchConditions });
      } else {
        // Simple case - just add $or
        query.$or = searchConditions;
      }
    }

    console.log('📋 Final query:', JSON.stringify(query, null, 2));

    const skip = (parseInt(page) - 1) * parseInt(limit);

    // Fetch orders with population
    // Sort by cancelledAt if available, otherwise by createdAt
    let orders = [];
    try {
      orders = await Order.find(query)
        .populate('userId', 'name email phone')
        .populate({
          path: 'restaurantId',
          select: 'name slug',
          match: { _id: { $exists: true } } // Only populate if it's a valid ObjectId
        })
        .sort({ cancelledAt: -1, createdAt: -1 })
        .limit(parseInt(limit))
        .skip(skip)
        .lean();

      // Filter out orders where restaurantId population failed (null)
      orders = orders.filter(order => order.restaurantId !== null || order.restaurantName);
    } catch (error) {
      console.error('Error fetching orders:', error);
      throw error;
    }

    const total = await Order.countDocuments(query);
    console.log(`✅ Found ${total} restaurant cancelled orders`);

    // Get settlement info for each order to check refund status
    let OrderSettlement;
    try {
      OrderSettlement = (await import('../../order/models/OrderSettlement.js')).default;
    } catch (error) {
      console.error('Error importing OrderSettlement:', error);
      OrderSettlement = null;
    }

    const transformedOrders = await Promise.all(orders.map(async (order, index) => {
      let settlement = null;
      if (OrderSettlement) {
        try {
          settlement = await OrderSettlement.findOne({ orderId: order._id }).lean();
        } catch (error) {
          console.error(`Error fetching settlement for order ${order._id}:`, error);
        }
      }

      const orderDate = new Date(order.createdAt);
      const dateStr = orderDate.toLocaleDateString('en-GB', {
        day: '2-digit',
        month: 'short',
        year: 'numeric'
      }).toUpperCase();
      const timeStr = orderDate.toLocaleTimeString('en-US', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: true
      }).toUpperCase();

      const customerPhone = order.userId?.phone || '';

      // Check refund status from settlement
      const refundStatus = settlement?.cancellationDetails?.refundStatus || 'pending';
      const refundAmount = settlement?.cancellationDetails?.refundAmount || 0;

      return {
        sl: skip + index + 1,
        orderId: order.orderId,
        id: order._id.toString(),
        date: dateStr,
        time: timeStr,
        customerName: order.userId?.name || 'Unknown',
        customerPhone: customerPhone,
        customerEmail: order.userId?.email || '',
        restaurant: order.restaurantName || order.restaurantId?.name || 'Unknown Restaurant',
        restaurantId: order.restaurantId?.toString() || order.restaurantId || '',
        totalAmount: order.pricing?.total || 0,
        paymentStatus: order.payment?.status === 'completed' ? 'Paid' : 'Pending',
        orderStatus: 'Refund Requested',
        deliveryType: order.deliveryFleet === 'standard' ? 'Home Delivery' : 'Fast Delivery',
        cancellationReason: order.cancellationReason || 'Rejected by restaurant',
        cancelledAt: order.cancelledAt,
        refundStatus: refundStatus,
        refundAmount: refundAmount,
        settlement: settlement ? {
          cancellationStage: settlement.cancellationDetails?.cancellationStage,
          refundAmount: settlement.cancellationDetails?.refundAmount,
          restaurantCompensation: settlement.cancellationDetails?.restaurantCompensation
        } : null
      };
    }));

    console.log(`✅ Returning ${transformedOrders.length} refund requests`);

    return successResponse(res, 200, 'Refund requests retrieved successfully', {
      orders: transformedOrders || [],
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total: total || 0,
        pages: Math.ceil((total || 0) / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('❌ Error fetching refund requests:', error);
    console.error('Error stack:', error.stack);
    console.error('Error details:', {
      message: error.message,
      name: error.name,
      code: error.code
    });
    return errorResponse(res, 500, error.message || 'Failed to fetch refund requests');
  }
});

/**
 * Process refund for an order via Razorpay
 * POST /api/admin/orders/:orderId/refund
 */
export const processRefund = asyncHandler(async (req, res) => {
  try {
    console.log('🔍 [processRefund] ========== ROUTE HIT ==========');
    console.log('🔍 [processRefund] Method:', req.method);
    console.log('🔍 [processRefund] URL:', req.url);
    console.log('🔍 [processRefund] Original URL:', req.originalUrl);
    console.log('🔍 [processRefund] Path:', req.path);
    console.log('🔍 [processRefund] Base URL:', req.baseUrl);
    console.log('🔍 [processRefund] Params:', req.params);
    console.log('🔍 [processRefund] Headers:', {
      authorization: req.headers.authorization ? 'Present' : 'Missing',
      'content-type': req.headers['content-type']
    });

    const { orderId } = req.params;
    const { notes, refundAmount } = req.body;
    const adminId = req.user?.id || req.admin?.id || null;

    console.log('🔍 [processRefund] Processing refund request:', {
      orderId,
      orderIdType: typeof orderId,
      orderIdLength: orderId?.length,
      isObjectId: mongoose.Types.ObjectId.isValid(orderId),
      adminId,
      url: req.url,
      method: req.method,
      params: req.params,
      body: req.body,
      refundAmount: refundAmount,
      refundAmountType: typeof refundAmount,
      notes: notes
    });

    // Find order in database - try both MongoDB _id and orderId string
    let order = null;

    console.log('🔍 [processRefund] Searching order in database...', {
      searchId: orderId,
      isObjectId: mongoose.Types.ObjectId.isValid(orderId) && orderId.length === 24
    });

    // First try MongoDB _id if it's a valid ObjectId
    if (mongoose.Types.ObjectId.isValid(orderId) && orderId.length === 24) {
      console.log('🔍 [processRefund] Searching by MongoDB _id:', orderId);
      order = await Order.findById(orderId)
        .populate('userId', 'name email phone _id')
        .lean();
      console.log('🔍 [processRefund] Order found by _id:', order ? 'Yes' : 'No');
    }

    // If not found by _id, try orderId string
    if (!order) {
      console.log('🔍 [processRefund] Searching by orderId string:', orderId);
      order = await Order.findOne({ orderId: orderId })
        .populate('userId', 'name email phone _id')
        .lean();
      console.log('🔍 [processRefund] Order found by orderId:', order ? 'Yes' : 'No');
    }

    if (!order) {
      console.error('❌ [processRefund] Order NOT FOUND in database');
      console.error('❌ [processRefund] Searched by:', {
        mongoId: mongoose.Types.ObjectId.isValid(orderId) && orderId.length === 24 ? orderId : 'N/A',
        orderIdString: orderId,
        orderIdType: typeof orderId,
        orderIdLength: orderId?.length
      });

      // Try to find any order with similar orderId (for debugging)
      try {
        const similarOrders = await Order.find({
          $or: [
            { orderId: { $regex: orderId, $options: 'i' } },
            { orderId: { $regex: orderId.substring(0, 10), $options: 'i' } }
          ]
        })
          .select('_id orderId status')
          .limit(5)
          .lean();

        if (similarOrders.length > 0) {
          console.log('💡 [processRefund] Found similar orders:', similarOrders.map(o => ({
            mongoId: o._id.toString(),
            orderId: o.orderId,
            status: o.status
          })));
        }
      } catch (debugError) {
        console.error('Error searching for similar orders:', debugError.message);
      }

      // Check total orders count
      try {
        const totalOrders = await Order.countDocuments();
        console.log(`📊 [processRefund] Total orders in database: ${totalOrders}`);
      } catch (countError) {
        console.error('Error counting orders:', countError.message);
      }

      return errorResponse(res, 404, `Order not found (ID: ${orderId}). Please check if the order exists.`);
    }

    // Verify order exists and log complete details
    console.log('✅✅✅ [processRefund] ORDER FOUND IN DATABASE ✅✅✅');
    console.log('📋 [processRefund] Complete Order Details:', {
      mongoId: order._id.toString(),
      orderId: order.orderId,
      status: order.status,
      paymentMethod: order.payment?.method || 'unknown',
      paymentType: order.paymentType || 'unknown',
      total: order.pricing?.total || 0,
      cancelledBy: order.cancelledBy || 'unknown',
      userId: order.userId?._id?.toString() || order.userId?.toString() || 'unknown',
      userName: order.userId?.name || 'unknown',
      userPhone: order.userId?.phone || 'unknown'
    });

    if (order.status !== 'cancelled') {
      return errorResponse(res, 400, 'Order is not cancelled');
    }

    // Check if it's a cancelled order (by restaurant, user or admin)
    const isRestaurantCancelled = order.cancelledBy === 'restaurant' ||
      (order.cancellationReason &&
        /rejected by restaurant|restaurant rejected|restaurant cancelled|restaurant is too busy|item not available|outside delivery area|kitchen closing|technical issue/i.test(order.cancellationReason));

    const isUserCancelled = order.cancelledBy === 'user';
    const isAdminCancelled = order.cancelledBy === 'admin';

    if (!isRestaurantCancelled && !isUserCancelled && !isAdminCancelled) {
      return errorResponse(res, 400, 'This order was not cancelled by restaurant, user or admin');
    }

    // Check payment method - wallet payments don't use Razorpay
    const paymentMethod = order.payment?.method;

    if (!paymentMethod) {
      return errorResponse(res, 400, 'Payment method not found for this order');
    }

    // For wallet payments, allow refund regardless of delivery type (no Razorpay involved)
    // For other payments (Razorpay), only allow refund for Home Delivery orders
    // Note: Order model uses deliveryFleet, not deliveryType
    if (paymentMethod !== 'wallet') {
      // Check deliveryFleet - 'standard' and 'fast' are home delivery types
      const isHomeDelivery = order.deliveryFleet === 'standard' || order.deliveryFleet === 'fast';
      if (!isHomeDelivery) {
        return errorResponse(res, 400, 'Refund can only be processed for Home Delivery orders');
      }
    }

    // Get settlement (for wallet payments, settlement might not exist - create one if needed)
    const OrderSettlement = (await import('../../order/models/OrderSettlement.js')).default;
    let settlement = await OrderSettlement.findOne({ orderId: order._id });

    // For wallet payments, if settlement doesn't exist, create a proper one with all required fields
    if (!settlement && paymentMethod === 'wallet') {
      console.log('📝 [processRefund] Settlement not found for wallet order, creating settlement with order data...');

      const pricing = order.pricing || {};
      const subtotal = pricing.subtotal || 0;
      const deliveryFee = pricing.deliveryFee || 0;
      const platformFee = pricing.platformFee || 0;
      const tax = pricing.tax || 0;
      const total = pricing.total || 0;

      // Calculate earnings (simplified for wallet refunds - we just need the structure)
      const foodPrice = subtotal;
      const commission = 0; // For wallet refunds, we don't need actual commission
      const netEarning = foodPrice; // Simplified

      settlement = new OrderSettlement({
        orderId: order._id,
        orderNumber: order.orderId,
        userId: order.userId?._id || order.userId,
        restaurantId: order.restaurantId,
        restaurantName: order.restaurantName || 'Unknown Restaurant',
        userPayment: {
          subtotal: subtotal,
          discount: pricing.discount || 0,
          deliveryFee: deliveryFee,
          platformFee: platformFee,
          gst: tax,
          packagingFee: 0,
          total: total
        },
        restaurantEarning: {
          foodPrice: foodPrice,
          commission: commission,
          commissionPercentage: 0,
          netEarning: netEarning,
          status: 'cancelled'
        },
        deliveryPartnerEarning: {
          basePayout: 0,
          distance: 0,
          commissionPerKm: 0,
          distanceCommission: 0,
          surgeMultiplier: 1,
          surgeAmount: 0,
          totalEarning: 0,
          status: 'cancelled'
        },
        adminEarning: {
          commission: commission,
          platformFee: platformFee,
          deliveryFee: deliveryFee,
          gst: tax,
          deliveryMargin: 0,
          totalEarning: platformFee + deliveryFee + tax,
          status: 'cancelled'
        },
        escrowStatus: 'refunded',
        escrowAmount: total,
        settlementStatus: 'cancelled',
        cancellationDetails: {
          cancelled: true,
          cancelledAt: order.updatedAt || new Date(),
          refundStatus: 'pending'
        }
      });
      await settlement.save();
      console.log('✅ [processRefund] Settlement created for wallet refund');
    } else if (!settlement) {
      // For non-wallet payments, settlement is required
      return errorResponse(res, 404, 'Settlement not found for this order');
    }

    // Check if refund already processed
    if (settlement.cancellationDetails?.refundStatus === 'processed' ||
      settlement.cancellationDetails?.refundStatus === 'initiated') {
      return errorResponse(res, 400, 'Refund already processed or initiated for this order');
    }

    // Handle wallet refunds differently (paymentMethod already declared above)
    // Wallet payments don't use Razorpay - refund is direct wallet credit
    let refundResult;
    if (paymentMethod === 'wallet') {
      // For wallet payments, use provided refundAmount or calculate from order
      const orderTotal = order.pricing?.total || settlement.userPayment?.total || 0;
      let finalRefundAmount = 0;

      // If refundAmount is provided in request body, use it (validate it)
      if (refundAmount !== undefined && refundAmount !== null && refundAmount !== '') {
        const requestedAmount = parseFloat(refundAmount);
        console.log('💰 [processRefund] Validating refund amount:', {
          original: refundAmount,
          parsed: requestedAmount,
          isNaN: isNaN(requestedAmount),
          orderTotal: orderTotal
        });

        if (isNaN(requestedAmount) || requestedAmount <= 0) {
          console.error('❌ [processRefund] Invalid refund amount:', requestedAmount);
          return errorResponse(res, 400, `Invalid refund amount provided: ${refundAmount}. Please provide a valid positive number.`);
        }
        if (requestedAmount > orderTotal) {
          console.error('❌ [processRefund] Refund amount exceeds order total:', {
            requestedAmount,
            orderTotal
          });
          return errorResponse(res, 400, `Refund amount (₹${requestedAmount}) cannot exceed order total (₹${orderTotal})`);
        }
        finalRefundAmount = requestedAmount;
        console.log('✅ [processRefund] Wallet payment - using provided refund amount:', finalRefundAmount);
      } else {
        // If no amount provided, use calculated refund or order total
        const calculatedRefund = settlement.cancellationDetails?.refundAmount || 0;

        // For wallet, always use order total if calculated refund is 0
        if (calculatedRefund <= 0 && orderTotal > 0) {
          console.log('💰 [processRefund] Wallet payment - using full order total for refund:', orderTotal);
          finalRefundAmount = orderTotal;
        } else if (calculatedRefund > 0) {
          finalRefundAmount = calculatedRefund;
        } else {
          return errorResponse(res, 400, 'No refund amount found for this order');
        }
      }

      // Update settlement with refund amount
      if (!settlement.cancellationDetails) {
        settlement.cancellationDetails = {};
      }
      settlement.cancellationDetails.refundAmount = finalRefundAmount;
      await settlement.save();

      // Process wallet refund (add to user wallet) with the specified amount
      const { processWalletRefund } = await import('../../order/services/cancellationRefundService.js');
      refundResult = await processWalletRefund(order._id, adminId, finalRefundAmount);
    } else {
      // For Razorpay, check if refund amount is calculated. If not, calculate it now.
      let refundAmount = settlement.cancellationDetails?.refundAmount || 0;

      if (refundAmount <= 0) {
        console.log('📝 [processRefund] Refund amount not found in settlement, calculating now...');
        const { calculateCancellationRefund } = await import('../../order/services/cancellationRefundService.js');
        const calculationResult = await calculateCancellationRefund(order._id, order.cancellationReason || 'Order cancelled');
        refundAmount = calculationResult.refundAmount;

        // Reload settlement after calculation
        settlement = await OrderSettlement.findOne({ orderId: order._id });
        console.log('✅ [processRefund] Refund amount calculated:', refundAmount);
      }

      if (refundAmount <= 0) {
        return errorResponse(res, 400, 'No refund amount calculated for this order even after calculation attempt');
      }

      // Process Razorpay refund
      const { processRazorpayRefund } = await import('../../order/services/cancellationRefundService.js');
      refundResult = await processRazorpayRefund(order._id, adminId);
    }

    // Update settlement with admin notes if provided
    if (notes) {
      settlement.metadata = settlement.metadata || new Map();
      settlement.metadata.set('adminRefundNotes', notes);
      await settlement.save();
    }

    return successResponse(res, 200, refundResult.message || 'Refund processed successfully', {
      orderId: order.orderId,
      refundId: refundResult.refundId,
      refundAmount: refundResult.refundAmount,
      razorpayRefund: refundResult.razorpayRefund,
      message: refundResult.message
    });
  } catch (error) {
    console.error('Error processing refund:', error);
    return errorResponse(res, 500, error.message || 'Failed to process refund');
  }
});

/**
 * Manually assign delivery partner to order
 * POST /api/admin/orders/:id/assign-delivery-partner
 * Body: { deliveryPartnerId: string }
 */
export const assignDeliveryPartner = asyncHandler(async (req, res) => {
  try {
    const { id } = req.params;
    const { deliveryPartnerId } = req.body;

    if (!deliveryPartnerId) {
      return errorResponse(res, 400, "Delivery partner ID is required");
    }

    const order = await findOrderByIdOrOrderId(id);
    if (!order) {
      return errorResponse(res, 404, "Order not found");
    }

    const deliveryPartner = await Delivery.findById(deliveryPartnerId);
    if (!deliveryPartner) {
      return errorResponse(res, 404, "Delivery partner not found");
    }

    // Order Transfer: order is already with another rider -> move it to the new rider (order is NOT cancelled)
    const previousPartnerId = order.deliveryPartnerId ? order.deliveryPartnerId.toString() : null;
    const isTransfer = !!previousPartnerId && previousPartnerId !== deliveryPartner._id.toString();

    if (isTransfer) {
      if (['delivered', 'cancelled', 'refunded', 'failed'].includes(order.status)) {
        return errorResponse(res, 400, `Order is ${order.status}, it cannot be transferred`);
      }
      const phase = order.deliveryState?.currentPhase;
      if (order.status === 'out_for_delivery' || ['en_route_to_delivery', 'at_delivery', 'completed'].includes(phase)) {
        return errorResponse(res, 400, "Order is already picked up by the current rider, it cannot be transferred now");
      }
      // Fresh delivery flow for the new rider (new rider will accept the order again from his app)
      order.deliveryState = {
        status: 'pending',
        currentPhase: 'assigned'
      };
    }

    // Update order with delivery partner
    order.deliveryPartnerId = deliveryPartner._id;

    // If order was pending, move to confirmed/preparing
    // Admin assignment usually means it's ready or preparing
    if (order.status === 'pending') {
      order.status = 'confirmed';
      order.tracking.confirmed = { status: true, timestamp: new Date() };
    }

    // Set assignment info
    order.assignmentInfo = {
      ...(order.assignmentInfo || {}),
      assignedAt: new Date(),
      assignmentType: 'manual_admin',
      assignedBy: 'manual', // Must be a valid enum value of Order.assignmentInfo.assignedBy
      notificationPhase: 'manual',
      ...(isTransfer ? { deliveryPartnerId: deliveryPartner._id.toString() } : {})
    };

    await order.save();

    // Populate order for notification
    const populatedOrder = await Order.findById(order._id)
      .populate('userId', 'name phone')
      .populate('restaurantId', 'name address location phone ownerPhone')
      .lean();

    // Notify the delivery boy specifically
    try {
      await notifyDeliveryBoyNewOrder(populatedOrder, deliveryPartner._id);
    } catch (notifyErr) {
      console.error('Manual assign notification failed:', notifyErr);
    }

    // Order Transfer: inform the previous rider that this order is no longer with him
    if (isTransfer) {
      clearAdminOrdersCache();
      try {
        const previousPartner = await Delivery.findById(previousPartnerId).select('fcmToken fcmTokenMobile platform').lean();
        const tokens = [];
        if (previousPartner?.fcmToken) tokens.push({ token: previousPartner.fcmToken, platform: 'web' });
        if (previousPartner?.fcmTokenMobile) tokens.push({ token: previousPartner.fcmTokenMobile, platform: 'app' });
        for (const { token, platform } of tokens) {
          notificationService.sendPushNotification(
            token,
            {
              title: 'Order Reassigned',
              body: `Order ${order.orderId} has been transferred to another rider by admin.`
            },
            { orderId: order.orderId, type: 'order_reassigned' },
            previousPartner?.platform || platform
          ).catch(err => console.error('Order transfer push to previous rider failed:', err));
        }
      } catch (prevNotifyErr) {
        console.error('Order transfer notification to previous rider failed:', prevNotifyErr);
      }
    }

    return successResponse(res, 200, isTransfer ? "Order transferred to new rider successfully" : "Delivery partner assigned successfully", {
      order: {
        id: order._id.toString(),
        orderId: order.orderId,
        status: order.status,
        deliveryPartnerName: deliveryPartner.name
      }
    });
  } catch (error) {
    console.error("Error manually assigning delivery partner:", error);
    return errorResponse(res, 500, "Failed to assign delivery partner");
  }
});

/**
 * Manually assign MULTIPLE orders to a single delivery partner at once
 * POST /api/admin/orders/bulk-assign-delivery-partner
 * Body: { orderIds: string[], deliveryPartnerId: string }
 * Each order gets exactly the same treatment as single manual assignment above.
 */
export const bulkAssignDeliveryPartner = asyncHandler(async (req, res) => {
  try {
    const { orderIds, deliveryPartnerId } = req.body;

    if (!deliveryPartnerId) {
      return errorResponse(res, 400, "Delivery partner ID is required");
    }

    if (!Array.isArray(orderIds) || orderIds.length === 0) {
      return errorResponse(res, 400, "Please select at least one order");
    }

    const deliveryPartner = await Delivery.findById(deliveryPartnerId);
    if (!deliveryPartner) {
      return errorResponse(res, 404, "Delivery partner not found");
    }

    const uniqueOrderIds = [...new Set(orderIds.map((id) => String(id)))];
    const assigned = [];
    const skipped = [];

    for (const id of uniqueOrderIds) {
      try {
        const order = await findOrderByIdOrOrderId(id);
        if (!order) {
          skipped.push({ id, reason: "Order not found" });
          continue;
        }

        // Finished orders cannot be assigned to a rider
        if (["delivered", "cancelled", "refunded", "failed"].includes(order.status)) {
          skipped.push({ id: order.orderId || id, reason: `Order is ${order.status}` });
          continue;
        }

        // Do not take away an order that a rider already has (e.g. a rider accepted it meanwhile)
        if (order.deliveryPartnerId) {
          const alreadySameRider = order.deliveryPartnerId.toString() === deliveryPartner._id.toString();
          skipped.push({
            id: order.orderId || id,
            reason: alreadySameRider ? "Already assigned to this rider" : "Already assigned to another rider"
          });
          continue;
        }

        // Same steps as single manual assignment
        order.deliveryPartnerId = deliveryPartner._id;

        if (order.status === 'pending') {
          order.status = 'confirmed';
          order.tracking.confirmed = { status: true, timestamp: new Date() };
        }

        order.assignmentInfo = {
          ...(order.assignmentInfo || {}),
          assignedAt: new Date(),
          assignmentType: 'manual_admin',
          assignedBy: 'manual', // Must be a valid enum value of Order.assignmentInfo.assignedBy
          notificationPhase: 'manual'
        };

        await order.save();

        const populatedOrder = await Order.findById(order._id)
          .populate('userId', 'name phone')
          .populate('restaurantId', 'name address location phone ownerPhone')
          .lean();

        try {
          await notifyDeliveryBoyNewOrder(populatedOrder, deliveryPartner._id);
        } catch (notifyErr) {
          console.error('Bulk manual assign notification failed:', notifyErr);
        }

        assigned.push({
          id: order._id.toString(),
          orderId: order.orderId,
          status: order.status
        });
      } catch (orderError) {
        console.error(`Error assigning order ${id} in bulk:`, orderError);
        skipped.push({ id, reason: "Failed to assign" });
      }
    }

    if (assigned.length > 0) {
      clearAdminOrdersCache();
    }

    return successResponse(
      res,
      200,
      `${assigned.length} order(s) assigned to ${deliveryPartner.name}${skipped.length ? `, ${skipped.length} skipped` : ''}`,
      {
        deliveryPartnerName: deliveryPartner.name,
        assignedCount: assigned.length,
        skippedCount: skipped.length,
        assigned,
        skipped
      }
    );
  } catch (error) {
    console.error("Error bulk assigning delivery partner:", error);
    return errorResponse(res, 500, "Failed to assign orders");
  }
});

/**
 * Resend delivery notification (admin)
 * POST /api/admin/orders/:id/resend-delivery-notification
 */
export const resendDeliveryNotification = asyncHandler(async (req, res) => {
  try {
    const { id } = req.params;
    const order = await findOrderByIdOrOrderId(id);

    if (!order) {
      return errorResponse(res, 404, 'Order not found');
    }

    // Check if order is in valid status (preparing or ready or confirmed)
    if (!['preparing', 'ready', 'confirmed'].includes(order.status)) {
      return errorResponse(res, 400, `Cannot resend notification. Order status must be 'preparing' or 'ready'. Current status: ${order.status}`);
    }

    const Restaurant = (await import('../../restaurant/models/Restaurant.js')).default;
    let restaurantDoc = await Restaurant.findById(order.restaurantId).select('restaurantId location').lean();

    if (!restaurantDoc) {
      restaurantDoc = await Restaurant.findOne({
        $or: [{ restaurantId: order.restaurantId }, { _id: order.restaurantId }],
      }).select('restaurantId location').lean();
    }

    const coordinates = (() => {
      const coords = restaurantDoc?.location?.coordinates;
      if (Array.isArray(coords) && coords.length >= 2) {
        return [Number(coords[0]), Number(coords[1])];
      }
      return [Number(restaurantDoc?.location?.longitude), Number(restaurantDoc?.location?.latitude)];
    })();

    if (!coordinates[0] || !coordinates[1]) {
      return errorResponse(res, 400, 'Restaurant location not found');
    }

    const [lng, lat] = coordinates;

    // Find nearest delivery boys
    const deliveryBoys = await findNearestDeliveryBoys(
      lat,
      lng,
      order.restaurantId,
      50, // 50km radius
      25, // Top 25
      order
    );

    if (!deliveryBoys || deliveryBoys.length === 0) {
      return errorResponse(res, 404, 'No delivery partners available');
    }

    const deliveryPartnerIds = deliveryBoys.map(db => db.deliveryPartnerId);

    // Update assignment info
    await Order.findByIdAndUpdate(order._id, {
      $set: {
        'assignmentInfo.priorityDeliveryPartnerIds': deliveryPartnerIds,
        'assignmentInfo.assignedBy': 'admin_resend',
        'assignmentInfo.assignedAt': new Date()
      }
    });

    const populatedOrder = await Order.findById(order._id)
      .populate('userId', 'name phone')
      .populate('restaurantId', 'name location address phone ownerPhone')
      .lean();

    if (populatedOrder) {
      await notifyMultipleDeliveryBoys(populatedOrder, deliveryPartnerIds, 'priority');
    }

    return successResponse(res, 200, `Notification resent to ${deliveryPartnerIds.length} delivery partners`);
  } catch (error) {
    console.error('Error resending delivery notification by admin:', error);
    return errorResponse(res, 500, `Failed to resend notification: ${error.message}`);
  }
});

/**
 * Cancel order (admin)
 * PATCH /api/admin/orders/:id/cancel
 */
export const cancelOrder = asyncHandler(async (req, res) => {
  clearAdminOrdersCache();
  clearDashboardStatsCache();
  try {
    const { id } = req.params;
    const { reason } = req.body;
    const order = await findOrderByIdOrOrderId(id);

    if (!order) {
      return errorResponse(res, 400, 'Order not found');
    }

    if (order.status === 'cancelled' || order.status === 'delivered') {
      return errorResponse(res, 400, `Order is already ${order.status}`);
    }

    order.status = 'cancelled';
    order.cancelledBy = 'admin';
    order.cancelledAt = new Date();
    order.cancellationReason = reason || 'Order cancelled by admin';

    await order.save();

    // Notify assigned delivery partner (if any) about cancellation
    if (order.deliveryPartnerId) {
      notifyDeliveryBoyOrderCancelled(order, order.deliveryPartnerId, 'admin')
        .catch(err => console.error('Error notifying delivery partner about cancellation:', err));
    }

    // Notify customer about cancellation
    try {
      await notifyUserOrderUpdate(order._id.toString(), 'cancelled');
    } catch (notifError) {
      console.error('Error notifying user about cancellation:', notifError);
    }

    return successResponse(res, 200, 'Order cancelled successfully', {
      order: {
        id: order._id.toString(),
        orderId: order.orderId,
        status: order.status
      }
    });
  } catch (error) {
    console.error('Error cancelling order by admin:', error);
    return errorResponse(res, 500, 'Failed to cancel order');
  }
});

