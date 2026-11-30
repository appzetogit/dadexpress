import { useState, useMemo, useEffect } from "react"
import { useNavigate } from "react-router-dom"
import { UserPlus, User, Eye, EyeOff, Upload, ChevronDown } from "lucide-react"
import { adminAPI } from "@/lib/api"
import { toast } from "sonner"

export default function AddEmployee() {
  const navigate = useNavigate()
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [showConfirmPassword, setShowConfirmPassword] = useState(false)
  const [formData, setFormData] = useState({
    firstName: "",
    lastName: "",
    role: "",
    phone: "",
    phoneCode: "+91",
    employeeImage: null,
    email: "",
    password: "",
    confirmPassword: "",
  })

  const handleInputChange = (field, value) => {
    setFormData(prev => ({ ...prev, [field]: value }))
  }

  const handleFileUpload = (field, file) => {
    if (file) {
      if (!["image/jpeg", "image/jpg", "image/png", "image/gif"].includes(file.type)) {
        toast.error("Image format must be jpg, png, jpeg or gif")
        return
      }
      if (file.size > 2 * 1024 * 1024) {
        toast.error("Image size must be 2 MB or less")
        return
      }
      setFormData(prev => ({ ...prev, [field]: file }))
    }
  }

  // Preview URL for selected employee image
  const imagePreview = useMemo(
    () => (formData.employeeImage ? URL.createObjectURL(formData.employeeImage) : null),
    [formData.employeeImage]
  )
  useEffect(() => {
    return () => { if (imagePreview) URL.revokeObjectURL(imagePreview) }
  }, [imagePreview])

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (isSubmitting) return

    const name = `${formData.firstName} ${formData.lastName}`.trim()
    const email = formData.email.trim()

    if (!formData.firstName.trim()) return toast.error("First name is required")
    if (!email || !/^\S+@\S+\.\S+$/.test(email)) return toast.error("Valid email is required")
    if (formData.password.length < 8) return toast.error("Password must be at least 8 characters")
    if (formData.password !== formData.confirmPassword) return toast.error("Passwords do not match")

    const phoneDigits = formData.phone.replace(/\D/g, "")

    try {
      setIsSubmitting(true)
      const payload = new FormData()
      payload.append("name", name)
      payload.append("email", email)
      payload.append("password", formData.password)
      if (phoneDigits) payload.append("phone", `${formData.phoneCode}${phoneDigits}`)
      if (formData.role) payload.append("role", formData.role)
      if (formData.employeeImage) payload.append("profileImage", formData.employeeImage)

      await adminAPI.createAdmin(payload)
      toast.success("Employee added successfully. They can now login to admin panel.")
      handleReset()
      // Go back to Customer list, where access can be given from "Manage Access"
      navigate("/admin/customers")
    } catch (error) {
      toast.error(error?.response?.data?.message || "Failed to add employee")
    } finally {
      setIsSubmitting(false)
    }
  }

  const handleReset = () => {
    setFormData({
      firstName: "",
      lastName: "",
      role: "",
      phone: "",
      phoneCode: "+91",
      employeeImage: null,
      email: "",
      password: "",
      confirmPassword: "",
    })
  }

  return (
    <div className="p-4 lg:p-6 bg-slate-50 min-h-screen">
      <div className="max-w-7xl mx-auto">
        {/* Header */}
        <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6 mb-6">
          <div className="flex items-center gap-3 mb-4">
            <div className="w-10 h-10 rounded-lg bg-blue-600 flex items-center justify-center">
              <UserPlus className="w-5 h-5 text-white" />
            </div>
            <h1 className="text-2xl font-bold text-slate-900">Add New Employee</h1>
          </div>
        </div>

        <form onSubmit={handleSubmit}>
          {/* General Information */}
          <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6 mb-6">
            <div className="flex items-center gap-3 mb-6">
              <User className="w-5 h-5 text-slate-600" />
              <h2 className="text-lg font-semibold text-slate-900">General Information</h2>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              {/* Left Side - Form Fields */}
              <div className="lg:col-span-2 space-y-6">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  {/* First Name */}
                  <div>
                    <label className="block text-sm font-semibold text-slate-700 mb-2">
                      First name
                    </label>
                    <input
                      type="text"
                      value={formData.firstName}
                      onChange={(e) => handleInputChange("firstName", e.target.value)}
                      placeholder="Ex: John"
                      className="w-full px-4 py-2.5 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 text-sm"
                    />
                  </div>

                  {/* Last Name */}
                  <div>
                    <label className="block text-sm font-semibold text-slate-700 mb-2">
                      Last name
                    </label>
                    <input
                      type="text"
                      value={formData.lastName}
                      onChange={(e) => handleInputChange("lastName", e.target.value)}
                      placeholder="Ex: Doe"
                      className="w-full px-4 py-2.5 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 text-sm"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  {/* Role */}
                  <div>
                    <label className="block text-sm font-semibold text-slate-700 mb-2">
                      Role
                    </label>
                    <div className="relative">
                      <select
                        value={formData.role}
                        onChange={(e) => handleInputChange("role", e.target.value)}
                        className="w-full px-4 py-2.5 pr-8 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 text-sm appearance-none cursor-pointer"
                      >
                        <option value="">Select Role</option>
                        <option value="manager">Manager</option>
                        <option value="customer-care">Customer Care Executive</option>
                        <option value="admin">Admin</option>
                        <option value="calling-team">Calling Team</option>
                        <option value="staff">Staff</option>
                      </select>
                      <ChevronDown className="absolute right-2 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-500 pointer-events-none" />
                    </div>
                  </div>
                </div>

                {/* Phone */}
                <div>
                  <label className="block text-sm font-semibold text-slate-700 mb-2">
                    Phone
                  </label>
                  <div className="flex items-center gap-2">
                    <div className="relative">
                      <select
                        value={formData.phoneCode}
                        onChange={(e) => handleInputChange("phoneCode", e.target.value)}
                        className="px-4 py-2.5 pr-8 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 text-sm appearance-none cursor-pointer"
                      >
                        <option value="+91">🇮🇳 +91</option>
                      </select>
                      <ChevronDown className="absolute right-2 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-500 pointer-events-none" />
                    </div>
                    <input
                      type="tel"
                      value={formData.phone}
                      onChange={(e) => handleInputChange("phone", e.target.value)}
                      placeholder="Phone number"
                      className="flex-1 px-4 py-2.5 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 text-sm"
                    />
                  </div>
                </div>
              </div>

              {/* Right Side - Employee Image */}
              <div>
                <label className="block text-sm font-semibold text-slate-700 mb-2">
                  Employee image
                </label>
                <div className="border-2 border-dashed border-slate-300 rounded-lg p-8 text-center hover:border-blue-500 transition-colors cursor-pointer">
                  <input
                    type="file"
                    accept="image/jpeg,image/jpg,image/png,image/gif"
                    onChange={(e) => handleFileUpload("employeeImage", e.target.files[0])}
                    className="hidden"
                    id="employee-image-upload"
                  />
                  <label htmlFor="employee-image-upload" className="cursor-pointer">
                    {imagePreview ? (
                      <img src={imagePreview} alt="Employee" className="w-24 h-24 rounded-full object-cover mx-auto mb-3" />
                    ) : (
                      <Upload className="w-12 h-12 text-slate-400 mx-auto mb-3" />
                    )}
                    <p className="text-sm font-medium text-slate-700 mb-1">{imagePreview ? "Change Image" : "Upload Image"}</p>
                    <div className="text-xs text-slate-500 space-y-1 mt-2">
                      <p>Image format - jpg png jpeg gif</p>
                      <p>Image Size - maximum size 2 MB</p>
                      <p>Image Ratio - 1:1</p>
                    </div>
                  </label>
                </div>
              </div>
            </div>
          </div>

          {/* Account Info */}
          <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6 mb-6">
            <div className="flex items-center gap-3 mb-6">
              <User className="w-5 h-5 text-slate-600" />
              <h2 className="text-lg font-semibold text-slate-900">Account Info</h2>
            </div>

            <div className="space-y-6">
              {/* Email */}
              <div>
                <label className="block text-sm font-semibold text-slate-700 mb-2">
                  Email
                </label>
                <input
                  type="email"
                  value={formData.email}
                  onChange={(e) => handleInputChange("email", e.target.value)}
                  placeholder="Ex: ex@gmail.com"
                  className="w-full px-4 py-2.5 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 text-sm"
                />
              </div>

              {/* Password */}
              <div>
                <label className="block text-sm font-semibold text-slate-700 mb-2">
                  Password
                </label>
                <div className="relative">
                  <input
                    type={showPassword ? "text" : "password"}
                    value={formData.password}
                    onChange={(e) => handleInputChange("password", e.target.value)}
                    placeholder="Password length 8+"
                    className="w-full px-4 py-2.5 pr-10 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 text-sm"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              {/* Confirm Password */}
              <div>
                <label className="block text-sm font-semibold text-slate-700 mb-2">
                  Confirm Password
                </label>
                <div className="relative">
                  <input
                    type={showConfirmPassword ? "text" : "password"}
                    value={formData.confirmPassword}
                    onChange={(e) => handleInputChange("confirmPassword", e.target.value)}
                    placeholder="Password length 8+"
                    className="w-full px-4 py-2.5 pr-10 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 text-sm"
                  />
                  <button
                    type="button"
                    onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                  >
                    {showConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex items-center justify-end gap-4 mb-6">
            <button
              type="button"
              onClick={handleReset}
              className="px-6 py-2.5 text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 transition-all"
            >
              Reset
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="px-6 py-2.5 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 transition-all shadow-md disabled:opacity-60"
            >
              {isSubmitting ? "Saving..." : "Submit"}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
