import type { ReportGame } from './types.ts';

/** How titles, lists and posts name the game a player report is from (w10217). */
export const GAME_NAMES: Record<ReportGame, string> = { ff: 'FF1', ffu: 'FFU' };

/** The game a report is shown as; one FFBox could not tell is never shown as Final Factory's. */
export const gameName = (g: ReportGame | 'unknown' | undefined): string => (g === 'unknown' ? 'UNKNOWN GAME' : GAME_NAMES[g ?? 'ff']);
