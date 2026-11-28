import { useState, useEffect, useMemo } from "react"
import { Eye, Printer, ArrowUpDown, Bike, UserPlus } from "lucide-react"
import ManualAssignmentDialog from "./ManualAssignmentDialog"

export default function DispatchOrdersTable({ orders, visibleColumns, onViewOrder, onPrintOrder, onAssigned, enableMultiSelect = false }) {
  const [currentPage, setCurrentPage] = useState(1)
  const [assigningOrder, setAssigningOrder] = useState(null)
  // Multiple order assignment: selected order keys + bulk assign dialog
  const [selectedOrderKeys, setSelectedOrderKeys] = useState(() => new Set())
  const [isBulkAssignOpen, setIsBulkAssignOpen] = useState(false)
  const itemsPerPage = 10
  const totalPages = Math.ceil(orders.length / itemsPerPage)

  useEffect(() => {
    setCurrentPage(1)
  }, [orders.length])

  const paginatedOrders = useMemo(() => {
    const start = (currentPage - 1) * itemsPerPage
    const end = start + itemsPerPage
    return orders.slice(start, end)
  }, [orders, currentPage])

  const getOrderKey = (order) => String(order.id || order._id || order.orderId)

  // Keep selection only for orders still in the list (e.g. after assigning / refresh)
  useEffect(() => {
    setSelectedOrderKeys((prev) => {
      if (prev.size === 0) return prev
      const available = new Set(orders.map(getOrderKey))
      const next = new Set([...prev].filter((key) => available.has(key)))
      return next.size === prev.size ? prev : next
    })
  }, [orders])

  const selectedOrders = useMemo(
    () => orders.filter((order) => selectedOrderKeys.has(getOrderKey(order))),
    [orders, selectedOrderKeys]
  )
  const allOnPageSelected = paginatedOrders.length > 0 && paginatedOrders.every((order) => selectedOrderKeys.has(getOrderKey(order)))

  const toggleOrderSelection = (order) => {
    const key = getOrderKey(order)
    setSelectedOrderKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const togglePageSelection = () => {
    setSelectedOrderKeys((prev) => {
      const next = new Set(prev)
      paginatedOrders.forEach((order) => {
        if (allOnPageSelected) next.delete(getOrderKey(order))
        else next.add(getOrderKey(order))
      })
      return next
    })
  }

  const handleBulkAssigned = () => {
    setSelectedOrderKeys(new Set())
    onAssigned && onAssigned()
  }

  if (orders.length === 0) {
    return (
      <div className="bg-white rounded-xl shadow-sm border border-slate-200">
        <div className="flex flex-col items-center justify-center py-20">
          <div className="w-32 h-32 bg-gradient-to-br from-slate-100 to-slate-200 rounded-2xl flex items-center justify-center mb-6 shadow-inner">
            <div className="w-20 h-20 bg-white rounded-xl flex items-center justify-center shadow-md">
              <span className="text-5xl text-orange-500 font-bold">!</span>
            </div>
          </div>
          <p className="text-lg font-semibold text-slate-700 mb-1">No Data Found</p>
          <p className="text-sm text-slate-500">There are no orders matching your criteria</p>
        </div>
      </div>
    )
  }

  return (
    <div className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden">
      {enableMultiSelect && (
        <div className="px-6 py-3 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-3">
          <span className="text-sm text-slate-600">
            {selectedOrders.length > 0
              ? <><span className="font-semibold text-slate-900">{selectedOrders.length}</span> order(s) selected</>
              : "Select orders to assign them to one rider"}
          </span>
          <div className="flex items-center gap-2">
            {selectedOrders.length > 0 && (
              <button
                onClick={() => setSelectedOrderKeys(new Set())}
                className="px-3 py-1.5 text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 transition-all"
              >
                Clear
              </button>
            )}
            <button
              onClick={() => setIsBulkAssignOpen(true)}
              disabled={selectedOrders.length === 0}
              className="px-3 py-1.5 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2 transition-all"
            >
              <UserPlus className="w-4 h-4" />
              Assign Rider{selectedOrders.length > 0 ? ` (${selectedOrders.length})` : ""}
            </button>
          </div>
        </div>
      )}
      <div className="overflow-x-hidden">
        <table className="w-full">
          <thead className="bg-slate-50 border-b border-slate-200">
            <tr>
              {enableMultiSelect && (
                <th className="pl-6 py-4 w-10 text-left">
                  <input
                    type="checkbox"
                    checked={allOnPageSelected}
                    onChange={togglePageSelection}
                    className="w-4 h-4 cursor-pointer accent-blue-600"
                    title="Select all on this page"
                  />
                </th>
              )}
              {visibleColumns.sl && (
                <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                  <div className="flex items-center gap-2">
                    <span>Sl</span>
                    <ArrowUpDown className="w-3 h-3 text-slate-400 cursor-pointer hover:text-slate-600" />
                  </div>
                </th>
              )}
              {visibleColumns.order && (
                <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                  <div className="flex items-center gap-2">
                    <span>Order</span>
                    <ArrowUpDown className="w-3 h-3 text-slate-400 cursor-pointer hover:text-slate-600" />
                  </div>
                </th>
              )}
              {visibleColumns.date && (
                <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                  <div className="flex items-center gap-2">
                    <span>Date</span>
                    <ArrowUpDown className="w-3 h-3 text-slate-400 cursor-pointer hover:text-slate-600" />
                  </div>
                </th>
              )}
              {visibleColumns.customer && (
                <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                  <div className="flex items-center gap-2">
                    <span>Customer</span>
                    <ArrowUpDown className="w-3 h-3 text-slate-400 cursor-pointer hover:text-slate-600" />
                  </div>
                </th>
              )}
              {visibleColumns.restaurant && (
                <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                  <div className="flex items-center gap-2">
                    <span>Restaurant</span>
                    <ArrowUpDown className="w-3 h-3 text-slate-400 cursor-pointer hover:text-slate-600" />
                  </div>
                </th>
              )}
              {visibleColumns.total && (
                <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                  <div className="flex items-center gap-2">
                    <span>Total Amount</span>
                    <ArrowUpDown className="w-3 h-3 text-slate-400 cursor-pointer hover:text-slate-600" />
                  </div>
                </th>
              )}
              {visibleColumns.status && (
                <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                  <div className="flex items-center gap-2">
                    <span>Order Status</span>
                    <ArrowUpDown className="w-3 h-3 text-slate-400 cursor-pointer hover:text-slate-600" />
                  </div>
                </th>
              )}
              {visibleColumns.actions && (
                <th className="px-6 py-4 text-right text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                  Actions
                </th>
              )}
            </tr>
          </thead>
          <tbody className="bg-white divide-y divide-slate-100">
            {paginatedOrders.map((order, index) => (
              <tr 
                key={order.id || order.orderId} 
                className="hover:bg-slate-50 transition-colors"
              >
                {enableMultiSelect && (
                  <td className="pl-6 py-4 w-10">
                    <input
                      type="checkbox"
                      checked={selectedOrderKeys.has(getOrderKey(order))}
                      onChange={() => toggleOrderSelection(order)}
                      className="w-4 h-4 cursor-pointer accent-blue-600"
                    />
                  </td>
                )}
                {visibleColumns.sl && (
                  <td className="px-6 py-4 whitespace-nowrap">
                    <span className="text-sm font-medium text-slate-700">{order.sl || (currentPage - 1) * itemsPerPage + index + 1}</span>
                  </td>
                )}
                {visibleColumns.order && (
                  <td className="px-6 py-4 whitespace-nowrap">
                    <span className="text-sm font-medium text-slate-900">{order.id || order.orderId}</span>
                  </td>
                )}
                {visibleColumns.date && (
                  <td className="px-6 py-4 whitespace-nowrap">
                    <div className="text-sm font-medium text-slate-700">{order.date}</div>
                    <div className="text-xs text-slate-500 mt-0.5">{order.time}</div>
                  </td>
                )}
                {visibleColumns.customer && (
                  <td className="px-6 py-4">
                    <div className="flex flex-col">
                      <span className="text-sm font-medium text-slate-700">{order.customerName}</span>
                      <span className="text-xs text-slate-500 mt-0.5">{order.customerPhone}</span>
                    </div>
                  </td>
                )}
                {visibleColumns.restaurant && (
                  <td className="px-6 py-4 whitespace-nowrap">
                    <span className="text-sm font-medium text-slate-700">{order.restaurant}</span>
                  </td>
                )}
                {visibleColumns.total && (
                  <td className="px-6 py-4 whitespace-nowrap">
                    <div className="text-sm font-medium text-slate-900">{order.total || `$ ${order.totalAmount?.toFixed(2) || '0.00'}`}</div>
                    {order.paymentStatus && (
                      <div className={`text-xs mt-0.5 ${
                        order.paymentStatus === "Paid" ? "text-emerald-600" : "text-red-600"
                      }`}>
                        {order.paymentStatus}
                      </div>
                    )}
                  </td>
                )}
                {visibleColumns.status && (
                  <td className="px-6 py-4 whitespace-nowrap">
                    <span className={`inline-flex items-center px-3 py-1 rounded-full text-xs font-medium ${
                      order.orderStatusColor || "bg-slate-100 text-slate-700"
                    }`}>
                      {order.orderStatus}
                    </span>
                    {order.deliveryType && (
                      <div className="text-xs text-slate-500 mt-1">{order.deliveryType}</div>
                    )}
                  </td>
                )}
                {visibleColumns.actions && (
                  <td className="px-6 py-4 whitespace-nowrap text-right">
                    <div className="flex items-center justify-end gap-2">
                      <button 
                        onClick={() => onViewOrder(order)}
                        className="p-1.5 rounded text-orange-600 hover:bg-orange-50 transition-colors"
                        title="View Details"
                      >
                        <Eye className="w-4 h-4" />
                      </button>
                      <button 
                        onClick={() => setAssigningOrder(order)}
                        className="p-1.5 rounded text-blue-600 hover:bg-blue-50 transition-colors"
                        title="Manual Assign Rider"
                      >
                        <UserPlus className="w-4 h-4" />
                      </button>
                      <button 
                        onClick={() => onPrintOrder(order)}
                        className="p-1.5 rounded text-slate-600 hover:bg-slate-50 transition-colors"
                        title="Print Order"
                      >
                        <Printer className="w-4 h-4" />
                      </button>
                    </div>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <ManualAssignmentDialog
        isOpen={!!assigningOrder}
        onOpenChange={(open) => !open && setAssigningOrder(null)}
        order={assigningOrder}
        onAssigned={onAssigned}
      />

      {enableMultiSelect && (
        <ManualAssignmentDialog
          isOpen={isBulkAssignOpen}
          onOpenChange={setIsBulkAssignOpen}
          orders={selectedOrders}
          onAssigned={handleBulkAssigned}
        />
      )}
      
      {totalPages > 1 && (
        <div className="px-6 py-4 bg-slate-50 border-t border-slate-200 flex items-center justify-between">
          <div className="text-sm text-slate-600">
            Showing <span className="font-semibold">{(currentPage - 1) * itemsPerPage + 1}</span> to{" "}
            <span className="font-semibold">{Math.min(currentPage * itemsPerPage, orders.length)}</span> of{" "}
            <span className="font-semibold">{orders.length}</span> orders
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setCurrentPage(prev => Math.max(1, prev - 1))}
              disabled={currentPage === 1}
              className="px-3 py-1.5 text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed transition-all"
            >
              Previous
            </button>
            <div className="flex items-center gap-1">
              {Array.from({ length: Math.min(5, totalPages) }, (_, i) => {
                let pageNum
                if (totalPages <= 5) {
                  pageNum = i + 1
                } else if (currentPage <= 3) {
                  pageNum = i + 1
                } else if (currentPage >= totalPages - 2) {
                  pageNum = totalPages - 4 + i
                } else {
                  pageNum = currentPage - 2 + i
                }
                return (
                  <button
                    key={pageNum}
                    onClick={() => setCurrentPage(pageNum)}
                    className={`px-3 py-1.5 text-sm font-medium rounded-lg transition-all ${
                      currentPage === pageNum
                        ? "bg-emerald-500 text-white shadow-md"
                        : "border border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                    }`}
                  >
                    {pageNum}
                  </button>
                )
              })}
            </div>
            <button
              onClick={() => setCurrentPage(prev => Math.min(totalPages, prev + 1))}
              disabled={currentPage === totalPages}
              className="px-3 py-1.5 text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed transition-all"
            >
              Next
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

