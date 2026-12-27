- **`ownTemp` "on" no longer breaks https on Windows** (w11505, lothsahn). It started claude with a write-restricted token, and
  Windows gives such a token no TLS credentials: git, `curl.exe` and PowerShell failed with `SEC_E_NO_CREDENTIALS` on beast. The
  temp root's label now does the refusing (`machine/tempRootLock.ts`), the worker's token is left alone, and the launcher is gone.
  A worker started under the old token keeps it until its process starts again.
  A child program that knows the path of another worker's existing folder can write in it; the guard still refuses a typed one.
  Docs: worker-fence.md "Own temp folder only".
