export interface LessonCard {
  sketches?: import('./conceptTypes.ts').StudySketch[];
  /** 一句人话直觉，≤40 字 */
  say: string;
  /** 1–3 条核心公式与字母含义，或文科/算法节可落地判据（≤90 字） */
  core: { tex: string[]; where: string } | { rule: string };
  /** 支撑该卡的本节讲义逐字原文片段 */
  src: string;
  /** 2–4 步通用解题套路，每步 ≤30 字 */
  steps: string[];
  /** 第 1 级扶梯（严禁泄露任何中间或最终得数） */
  hint: {
    known: { quote: string; as: string }[];
    frame: string;
    nudge: string;
  };
}

