import { z } from "zod";

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email address").max(255),
  password: z.string().min(1, "Password is required").max(128),
});

export const registerSchema = z.object({
  fullName: z
    .string()
    .trim()
    .min(2, "Full name must be at least 2 characters")
    .max(120, "Full name must be 120 characters or fewer"),
  email: z.string().trim().toLowerCase().email("Enter a valid email address").max(255),
  password: z
    .string()
    .min(8, "Password must be at least 8 characters")
    .max(128, "Password must be 128 characters or fewer"),
});

export const userRoleSchema = z.enum(["USER", "ADMIN"]);

export const userDtoSchema = z.object({
  id: z.string(),
  email: z.string(),
  fullName: z.string(),
  role: userRoleSchema,
  isActive: z.boolean(),
  createdAt: z.string(),
});

export const authSessionResponseSchema = z.object({
  user: userDtoSchema,
  accessToken: z.string().min(1),
});

export const meResponseSchema = z.object({
  user: userDtoSchema,
});

export const revokeSessionsResponseSchema = z.object({
  revokedCount: z.number().int().nonnegative(),
});

export const logoutResponseSchema = z.object({
  loggedOut: z.boolean(),
});

export const adminCheckResponseSchema = z.object({
  ok: z.boolean(),
  role: userRoleSchema,
});

export type LoginFormValues = z.infer<typeof loginSchema>;
export type RegisterFormValues = z.infer<typeof registerSchema>;
export type UserRole = z.infer<typeof userRoleSchema>;
export type UserDto = z.infer<typeof userDtoSchema>;
