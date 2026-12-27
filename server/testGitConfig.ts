/** For a test's GIT_CONFIG_GLOBAL: no config at all. Git for Windows 2.56.1 refuses os.devNull there (`\\\\.\\nul`: Invalid argument, w11017). */
export const NO_CONFIG = process.platform === 'win32' ? 'NUL' : '/dev/null';
