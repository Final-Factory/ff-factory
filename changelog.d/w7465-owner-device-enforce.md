- **Owner device approval can now enforce** (w7465, lothsahn: "File the w5524 enforce follow-up at high under the
  lockout rule"). `ownerDeviceApproval` takes `"enforce"` beside `"advisory"` (still the default) and `"off"`: an owner's
  sign-in from a new browser outside the tailnet then waits until another owner approves it in Devices from a browser
  already approved, and a denied browser is refused. Tailnet sign-ins are never held. Nothing turns it on: an owner
  sets it with set_app_config. To turn it back without the sign-in page: set_app_config `"advisory"` over `/mcp` with
  an owner's key (or the ops worker), or config.json and `sudo fffctl restart`, or sign in over the tailnet. Docs:
  identity.md "Owner device approval". Tests: `ownerDevices.test.ts`.
