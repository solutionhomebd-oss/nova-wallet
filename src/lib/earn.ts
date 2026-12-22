// Reward-earn configuration: daily check-in, ads, spin wheel, scratch cards,
// tasks and the daily quiz. Since the 2026-12-22 overhaul rewards are
// POINTS (1000 pts = 1 USDT by default), decided and credited server-side;
// these BDT figures are only the display mirror the server converts from.
export const CHECKIN_REWARDS = [10, 15, 20, 25, 30, 40, 50]
export const DEFAULT_AD_TASKS_PER_DAY = 5
export const SPINS_PER_DAY = 5
export const SCRATCH_PER_DAY = 3
export const WHEEL_PRIZES = [5, 20, 2, 50, 10, 0, 15, 5]
export const SCRATCH_PRIZES = [0, 5, 10, 5, 25, 5, 50, 10]
export const QUIZ_PER_CORRECT = 4

// Quiz questions come from GET /v1/earn/quiz (no answers in the bundle);
// the server scores submitted answers. Shape only:
export interface QuizQ { q: string; options: string[] }
