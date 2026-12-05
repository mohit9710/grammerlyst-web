const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || "/api/backend";

interface SignInResponse {
  access_token: string;
  refresh_token: string;
  token_type: string;
}

interface SignupPayload {
  first_name: string;
  last_name: string;
  email: string;
  password: string;
  referral_code: string;
}

interface ChangePasswordPayload {
  current_password: string;
  new_password: string;
}

export async function signIn(
  email: string,
  password: string
): Promise<SignInResponse> {
  const res = await fetch(`${API_BASE_URL}/auth/signin`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ email, password }),
  });

  if (!res.ok) {
    const error = await res.json().catch(() => null);
    throw new SignInError(error?.detail || "Login failed", res.status);
  }

  return res.json();
}

export class SignInError extends Error {
  constructor(message: string, public status: number) {
    super(message);
    this.name = "SignInError";
  }

  /** True when the server rejected the credentials (not a network/server fault). */
  get isInvalidCredentials() {
    return this.status === 400 || this.status === 401 || this.status === 403;
  }
}

export async function signupUser(payload: SignupPayload) {
  const res = await fetch(`${API_BASE_URL}/auth/signup`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    }
  );

  const data = await res.json();

  if (!res.ok) {
    const errorMessage =
      data?.detail?.[0]?.msg ||
      data?.detail ||
      data?.message ||
      "Signup failed";

    throw new Error(errorMessage);
  }

  return data;
}

export async function changePassword(
  token: string,
  payload: ChangePasswordPayload
) {
  const res = await fetch(
    `${API_BASE_URL}/auth/change_password`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    }
  );

  const data = await res.json();

  if (!res.ok) {
    const errorMessage =
      data?.detail ||
      data?.message ||
      "Failed to change password";

    throw new Error(errorMessage);
  }

  return data;
}