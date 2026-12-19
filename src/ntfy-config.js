// ntfy forwarding config for the private temp-mail Worker.
//
// When mail arrives for one of the addresses listed below, the Worker also
// publishes a notification to the ntfy topic at `endpoint` (in addition to
// storing the mail in D1 as usual). Mail to any other address is NOT forwarded.
//
// To change the list: edit `addresses`, then redeploy the Worker.
// Entries are exact addresses (case-insensitive). A "*@ottstream.my.id"
// entry would forward every mailbox — use with care, OTPs included.
//
// If the ntfy instance ever requires auth, set an NTFY_TOKEN secret on the
// Worker (never put the token in this file).

export const NTFY_FORWARDING = {
  enabled: true,
  endpoint: "https://ntfy.miglanis.in/tmail",
  addresses: [
    "kg@ottstream.my.id",
    "k@ottstream.my.id",
  ],
  includeOtp: true,
  bodyPreviewChars: 500,
  priority: "default",
  tags: ["email"],
};
