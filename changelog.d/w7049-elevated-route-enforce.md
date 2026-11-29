- **The installer's protected administrator launch now refuses instead of falling back** (w7049). On Windows, when the
  Administrators-only folder cannot be made or checked, or a copy's hash differs, the elevated half runs nothing and the
  installer reports the refusal (exit 86). `FFW_ELEVATED_ROUTE=old` (the launch before w7036) is the recovery with
  nobody at the PC, set over the portal's ssh; `FFW_ELEVATED_ROUTE=warn` keeps the fallback with a WARNING.
