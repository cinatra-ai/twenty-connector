// -----------------------------------------------------------------------------
// twenty-connector setup-page codes-only flash protocol
// (twenty-connector#51, epic cinatra-ai/cinatra#1107 S9).
//
// The setup page's connect/disconnect forms bind the connector-local
// "use server" actions (./actions.ts), which forward to the HOST
// implementations. Those own the redirect: on success they append `?saved=1` /
// `?deleted=1`; on failure `?error=<code>`. The <SearchParamToast> island mounted
// in twenty-setup-impl.tsx reads those params ONCE and maps them to a STATIC
// message here. It never toasts text from the address, which anybody can write:
// the `error` entry has NO `value`, so any non-empty one shows the same message.
// -----------------------------------------------------------------------------

import type { SearchParamToastConfig } from "@cinatra-ai/sdk-ui/search-param-toast";

export const TWENTY_SETUP_FLASH_TOASTS: SearchParamToastConfig[] = [
  {
    param: "saved",
    value: "1",
    message: "Twenty workspace connected.",
    variant: "success",
  },
  {
    param: "deleted",
    value: "1",
    message: "Twenty workspace disconnected.",
    variant: "warning",
  },
  {
    // No `value`: matches ANY non-empty ?error=..., and never reflects it —
    // see the module note above.
    param: "error",
    message:
      "Unable to save the Twenty connection. Check the instance URL and API key, then try again.",
    variant: "error",
  },
];
