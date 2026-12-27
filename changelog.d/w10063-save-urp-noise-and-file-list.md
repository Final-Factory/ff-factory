- **Release auto-save skips URP `AssetVersion` material blocks and `URPProjectSettings.asset` editor noise, and lists saved files in the commit message**
  (w10063): `server/editorNoise.ts` now restores `.mat` files whose only diff is an appended URP `AssetVersion`
  MonoBehaviour block and `ProjectSettings/URPProjectSettings.asset` rewrites (`m_ProjectSettingFolderPath: URPDefaultResources`),
  alongside existing `.mat` and dynamic TMP font atlas noise filters, so they no longer land on a worker's PR branch
  (as e088ee96a0 did on PR #4793). `server/saveWork.ts` also appends `Saved files (N):` to each auto-save commit message
  so a resuming worker can see what it holds.
