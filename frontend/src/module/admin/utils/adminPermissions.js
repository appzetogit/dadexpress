import { adminAPI } from "@/lib/api"

// Sidebar menu key for Customer list access
export const CUSTOMER_LIST_PERMISSION = "customer_list"

const STORAGE_KEY = "admin_customer_list_access"
const PERMISSIONS_CHANGED_EVENT = "adminPermissionsChanged"

// Last known value (from backend). Default true so menu doesn't flicker before first check.
export const hasAdminPermission = (permission) => {
  if (permission !== CUSTOMER_LIST_PERMISSION) return true
  try {
    return localStorage.getItem(STORAGE_KEY) !== "false"
  } catch {
    return true
  }
}

/**
 * Ask backend (database) whether the logged-in admin can view the Customer list.
 * Returns true/false and notifies the sidebar.
 */
export const refreshAdminPermission = async (permission) => {
  if (permission !== CUSTOMER_LIST_PERMISSION) return true
  try {
    const response = await adminAPI.getMyCustomerAccess()
    const canView = response?.data?.data?.canView === true
    try { localStorage.setItem(STORAGE_KEY, String(canView)) } catch { }
    window.dispatchEvent(new Event(PERMISSIONS_CHANGED_EVENT))
    return canView
  } catch (error) {
    // On 403 treat as no access; on network error keep last known value
    if (error?.response?.status === 403) {
      try { localStorage.setItem(STORAGE_KEY, "false") } catch { }
      window.dispatchEvent(new Event(PERMISSIONS_CHANGED_EVENT))
      return false
    }
    return hasAdminPermission(permission)
  }
}

export const onAdminPermissionsChanged = (callback) => {
  window.addEventListener(PERMISSIONS_CHANGED_EVENT, callback)
  return () => window.removeEventListener(PERMISSIONS_CHANGED_EVENT, callback)
}
