// The portal's file-write thread (w11167): server/writeLane.ts asks it, one write at a time, in order.
import { serveChecks } from './checkLane.ts';
import { FILE_WRITES } from './fileWriteOps.ts';

serveChecks(FILE_WRITES);
