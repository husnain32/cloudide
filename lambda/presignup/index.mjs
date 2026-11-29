// CloudIDE - Amazon Cognito "Pre sign-up" trigger (event-driven Lambda).
// Cognito calls this function every time someone registers. It:
//   1. rejects obviously invalid sign-ups (no email / disposable test domains),
//   2. auto-confirms the user and marks the email as verified, so students can
//      sign in immediately without waiting for a verification email.
const BLOCKED_DOMAINS = ["mailinator.com", "example.com"];

export const handler = async (event) => {
  const email = (event.request?.userAttributes?.email || "").toLowerCase();
  const domain = email.split("@")[1] || "";

  if (!email.includes("@")) throw new Error("A valid email address is required.");
  if (BLOCKED_DOMAINS.includes(domain)) throw new Error(`Sign-ups from ${domain} are not allowed.`);

  event.response.autoConfirmUser = true;
  event.response.autoVerifyEmail = true;

  console.log(JSON.stringify({ event: "pre_sign_up", email, trigger: event.triggerSource, userPoolId: event.userPoolId }));
  return event;
};
