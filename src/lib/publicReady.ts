import type { WorkspaceState } from './types.ts';

export const TOUR_KEY = 'xunye:onboarding:v1';

export function isFirstVisit(ws: WorkspaceState, seeding: boolean, defaultBook: boolean, books: number) {
  return seeding && defaultBook && books <= 1 && !ws.seededAt && !ws.qaDraft &&
    !ws.outline && !ws.compare && !ws.lecture && !ws.discovery.queryDraft &&
    [ws.qaTurns, ws.notes, ws.excerpts, ws.cards, ws.quizAttempts, ws.reports, ws.tasks,
      ws.artifacts, ws.handouts, ws.videoOverviews, ws.infographics, ws.controlledExercises]
      .every(items => !items?.length);
}

export function shouldStartTour(firstVisit: boolean, browser: Pick<Navigator, 'webdriver' | 'userAgent'>, marker: string | null) {
  // 固定调试端口的无头 Chrome 有时不设置 webdriver。只抑制自动弹出，保留手动重走。
  const automated = browser.webdriver || /\bHeadlessChrome\//.test(browser.userAgent);
  return firstVisit && !automated && marker === null;
}

