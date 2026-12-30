import { z } from "zod";

export const userSchema = z.object({
  firstName: z
    .string()
    .trim()
    .min(1, "First name is required")
    .max(50, "First name must be less than 50 characters"),
  lastName: z
    .string()
    .trim()
    .min(1, "Last name is required")
    .max(50, "Last name must be less than 50 characters"),
  email: z
    .string()
    .trim()
    .min(1, "Email is required")
    .email("Invalid email address"),
  password: z
    .string()
    .min(8, "Password must be at least 8 characters")
    .max(100, "Password must be less than 100 characters")
    .regex(
      /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/,
      "Password must contain at least one uppercase letter, one lowercase letter, and one number"
    ),
  confirmPassword: z.string().min(1, "Please confirm password"),
  phone: z
    .string()
    .trim()
    .max(20, "Phone number must be less than 20 characters")
    .regex(/^[\d\s\-+()]*$/, "Invalid phone number format")
    .optional()
    .or(z.literal("")),
  role: z.string().min(1, "Please select a role"),
  isServiceProvider: z.boolean().optional(),
  /** Other branches of the organization they start at, besides the one the form is used at. */
  otherBranches: z
    .array(z.object({ salonId: z.string().min(1), roleId: z.string().min(1), isServiceProvider: z.boolean() }))
    .max(100)
    .optional(),
}).refine((data) => data.password === data.confirmPassword, {
  message: "Passwords don't match",
  path: ["confirmPassword"],
});

// Only the details sent are saved, so two edits made at once (say a name and a phone) never undo each other
export const userUpdateSchema = z.object({
  id: z.string().min(1, "User ID is required"),
  firstName: z
    .string()
    .trim()
    .min(1, "First name is required")
    .max(50, "First name must be less than 50 characters")
    .optional(), // left out = unchanged
  lastName: z
    .string()
    .trim()
    .min(1, "Last name is required")
    .max(50, "Last name must be less than 50 characters")
    .optional(), // left out = unchanged
  email: z
    .string()
    .trim()
    .min(1, "Email is required")
    .email("Invalid email address")
    .optional(), // left out = unchanged
  phone: z
    .string()
    .trim()
    .max(20, "Phone number must be less than 20 characters")
    .regex(/^[\d\s\-+()]*$/, "Invalid phone number format")
    .optional()
    .or(z.literal("")),
  role: z.string().min(1, "Please select a role").optional(), // left out = unchanged
  isActive: z.boolean().optional(),
  isServiceProvider: z.boolean().optional(),
});

export const passwordChangeSchema = z.object({
  userId: z.string().min(1, "User ID is required"),
  newPassword: z
    .string()
    .min(8, "Password must be at least 8 characters")
    .max(100, "Password must be less than 100 characters")
    .regex(
      /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/,
      "Password must contain at least one uppercase letter, one lowercase letter, and one number"
    ),
  confirmPassword: z.string().min(1, "Please confirm password"),
}).refine((data) => data.newPassword === data.confirmPassword, {
  message: "Passwords don't match",
  path: ["confirmPassword"],
});

export const userSearchSchema = z.object({
  query: z.string().optional(),
  role: z.string().optional(),
  isActive: z.boolean().optional(),
  page: z.number().int().positive().optional(),
  limit: z.number().int().positive().max(100).optional(),
});

export type UserFormData = z.infer<typeof userSchema>;
export type UserFormInput = z.input<typeof userSchema>;
export type UserUpdateData = z.infer<typeof userUpdateSchema>;
export type PasswordChangeData = z.infer<typeof passwordChangeSchema>;
export type UserSearchParams = z.input<typeof userSearchSchema>;
