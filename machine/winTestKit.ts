/** Import first: the daemon's code then loads as on Windows, on any OS (w11816). Paths stay this OS's own. */
const real = process.platform;
export const platformIs = (value: NodeJS.Platform = real): void => void Object.defineProperty(process, 'platform', { value });
platformIs('win32');
