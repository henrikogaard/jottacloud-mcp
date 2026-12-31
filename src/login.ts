import type { JottaClient } from "./jotta/client.js";

// Sign-in takes place on the server host. No MCP client capability can
// change this tool into a prompt for a credential.
export async function loginStatus(client: Pick<JottaClient, "hasSession" | "getUsername">) {
  if (await client.hasSession()) {
    return { loggedIn: true, username: client.getUsername(), source: "existing_session" };
  }
  return {
    loggedIn: false,
    setup:
      "On the server host, supply JOTTACLOUD_LOGIN_TOKEN privately to node dist/index.js --login once. Keep the token out of chat and MCP forms.",
  };
}
