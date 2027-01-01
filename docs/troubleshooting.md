---
slug: twenty
title: Twenty troubleshooting
description: Diagnose and fix common problems connecting Cinatra to your Twenty CRM.
navOrder: 5
tier: first-party
lifecycle: active
cinatraCompat: ">=1.2 <2"
integrationVersion: "0.1.2"
sourceRepo: https://github.com/cinatra-ai/twenty-connector
supportUrl: https://docs.cinatra.ai/resources/support/
marketplaceUrl: https://marketplace.cinatra.ai/extensions/twenty
---

# Twenty troubleshooting

Each problem below gives the symptom, the cause, the fix, how to confirm it, and
where to go if the fix does not work.

## No Twenty workspace is connected

- **Symptom:** A CRM action fails immediately with a configuration error
  (`TwentyConfigError`) for a missing or disabled workspace, or for a connection
  that cannot be used.
- **Cause:** No connection is shared with the person of the call in this
  organization, the call lacks a person or organization, the connection is
  disabled, or its stored key cannot be read.
- **Fix:** Check the active organization and ask an administrator to share one or
  to connect Twenty on the setup page (see the [quick start](./quick-start.md), Step 3). When the key cannot be
  read, save the connection again with a new key.
- **Diagnostics:** Confirm a connection for your workspace is registered, is
  enabled, and points at the base URL you intend (see the
  [quick start](./quick-start.md), Step 3, for where connections are registered).
- **Escalation:** [Contact support](https://docs.cinatra.ai/resources/support/)
  if a connection appears configured but still reports as missing.

## More than one shared connection is available

- **Symptom:** A CRM action is refused because more than one shared connection is
  available, and the setup page says that none of them is used.
- **Cause:** More than one Twenty workspace is shared with you and none is your own.
- **Fix:** Ask the people who connected them to share only one with you, under
  **Sharing** on the connector's page. An administrator can also connect their own.
- **Escalation:** [Contact support](https://docs.cinatra.ai/resources/support/)
  if the action is still refused.

## Authentication fails (401)

- **Symptom:** Actions fail with an MCP error reporting HTTP 401
  (`TwentyMcpError`), or "unauthorized" from Twenty.
- **Cause:** The API key is wrong, expired, or revoked in Twenty.
- **Fix:** Create a fresh API key in Twenty (**Settings → APIs & Webhooks →
  API keys**) and update the connection in Cinatra with the new token.
- **Diagnostics:** Confirm the key still exists and is active in Twenty, and
  that the connection in Cinatra uses the current value.
- **Escalation:** If a brand-new key still returns 401, [contact
  support](https://docs.cinatra.ai/resources/support/).

## Cannot reach the Twenty workspace

- **Symptom:** Requests time out or fail to connect; no 401, just no response.
- **Cause:** A wrong base URL, or your Twenty workspace is unreachable from
  Cinatra (down, behind a firewall, or DNS/TLS issue).
- **Fix:** Verify the base URL is exactly your workspace URL and is reachable
  from where Cinatra runs; correct the URL or open network access, then retry.
- **Diagnostics:** Confirm the Twenty workspace loads in a browser, and that the
  base URL has the right scheme and host. Check for a trailing-path or
  typo mistake in the configured URL.
- **Escalation:** If the workspace is reachable in a browser but not from
  Cinatra, [contact support](https://docs.cinatra.ai/resources/support/) with
  the base URL and the time of the failure.

## A record action is denied or finds nothing

- **Symptom:** A read returns no records you expected, or a create/update is
  rejected as not permitted.
- **Cause:** The API key's role in Twenty lacks read or write permission on the
  object you are touching.
- **Fix:** Grant the key's role the needed object permission in Twenty (see
  [Settings & permissions](./settings-and-permissions.md)), or use a key on a
  role that already has it.
- **Diagnostics:** Check the role attached to the API key in Twenty and confirm
  it can read or write that object; reproduce the same action directly in Twenty
  as that role.
- **Escalation:** If the role clearly has the permission but the action still
  fails, [contact support](https://docs.cinatra.ai/resources/support/).

## The wrong workspace is being used

- **Symptom:** Actions land in a different Twenty workspace than you intended.
- **Cause:** The call ran for a different organization, or used another connection: your
  own comes before one that is shared with you.
- **Fix:** Select the intended organization and check the
  base URL and the sharing of the connection on the setup page.
- **Escalation:** [Contact support](https://docs.cinatra.ai/resources/support/)
  if connection resolution does not match your configuration.

## Still stuck

If none of the above resolves your problem, gather the action you ran, the exact
error message, and the time it happened, and reach out via
[Cinatra support](https://docs.cinatra.ai/resources/support/).
