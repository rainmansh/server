import { studioAuth } from "./auth.ts";
import { requestHeaders } from "./context.ts";
import { StudioRedirect } from "./redirect.ts";
import { requireAccount } from "./session.ts";

function redirect(location: string): never {
  throw new StudioRedirect(location);
}

function failureMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

export async function updateProfile(formData: FormData) {
  await requireAccount();
  const name = String(formData.get("name") ?? "").trim();
  if (!name) redirect("/account?notice=Name is required.");
  let failure: string | null = null;
  try {
    await studioAuth().api.updateUser({
      body: { name },
      headers: requestHeaders(),
    });
  } catch (error) {
    failure = failureMessage(error, "Could not save your profile.");
  }
  if (failure) redirect(`/account?notice=${encodeURIComponent(failure)}`);
  redirect("/account?notice=Profile saved.");
}

export async function changeAccountPassword(formData: FormData) {
  await requireAccount();
  const currentPassword = String(formData.get("currentPassword") ?? "");
  const newPassword = String(formData.get("newPassword") ?? "");
  if (newPassword.length < 8) {
    redirect("/account/security?notice=Use a password of at least 8 characters.");
  }
  let failure: string | null = null;
  try {
    await studioAuth().api.changePassword({
      body: { currentPassword, newPassword },
      headers: requestHeaders(),
    });
  } catch (error) {
    failure = failureMessage(error, "Could not change the password.");
  }
  if (failure) redirect(`/account/security?notice=${encodeURIComponent(failure)}`);
  redirect("/account/security?notice=Password updated.");
}

export async function revokeAccountSession(formData: FormData) {
  const account = await requireAccount();
  const token = String(formData.get("token") ?? "");
  if (!token) return;
  const current = account.session.token === token;
  let failure: string | null = null;
  try {
    await studioAuth().api.revokeSession({
      body: { token },
      headers: requestHeaders(),
    });
  } catch (error) {
    failure = failureMessage(error, "Could not sign out that session.");
  }
  if (failure) redirect(`/account/security?notice=${encodeURIComponent(failure)}`);
  if (current) redirect("/login");
  redirect("/account/security?notice=Signed out that session.");
}

export async function listAccountSessions() {
  const account = await requireAccount();
  const now = Date.now();
  const listed = await studioAuth().api.listSessions({ headers: requestHeaders() });
  const sessions = listed
    .filter((session) => new Date(session.expiresAt).getTime() > now)
    .map((session) => ({
      id: session.id,
      token: session.token,
      createdAt: new Date(session.createdAt).toISOString(),
      ipAddress: session.ipAddress ?? null,
      userAgent: session.userAgent ?? null,
    }));
  return {
    currentToken: account.session.token,
    sessions,
  };
}

export const accountActions = {
  updateProfile,
  changeAccountPassword,
  revokeAccountSession,
};
