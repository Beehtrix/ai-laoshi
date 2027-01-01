## 改动类型

请勾选本次 PR 涉及的类型（可多选）：

- [ ] 新增课程包（`packs/*.ptpack.json`）
- [ ] 修订现有课程包（补题、修错因、改讲义等）
- [ ] 前端界面或交互改动（`src/`）
- [ ] 校验器或构建工具链（`scripts/`、`src/lib/ptpack.ts` 等）
- [ ] 测试或文档（`tests/public/`、`docs/`、`README*`）

## 影响的课程包

- 课程包 ID：（如 `prob-ch01-events-probability`，不涉及请填「无」）
- 课程包版本变化：（如 `v1 -> v2` 或「新增 v1」）
- 涉及章节：（如 `sec-1-1` ~ `sec-1-5`）

## 改动说明

<!-- 用两三句话说明改了什么、为什么改。如有关联 Issue，请写 Closes #编号 -->

## 验过什么

请只勾选你实际在本地跑过并通过的项：

- [ ] `npm run validate-pack`
- [ ] `npm run typecheck`
- [ ] `npm run build`
- [ ] `npm test`
- [ ] `npm run check:contrast`
- [ ] `npm run test:browser`
- [ ] `npm run test:reflection`

如果涉及课程包改动，请额外确认：

- [ ] 已核对 `meta.license` 与 `meta.syllabus.license`（不含 NC / SA，未引用闭源教材或各校原卷）
- [ ] 数值题与多空题的 `verify` 算式已复算通过
- [ ] 错因中未经过真实学生盲做统计的条目均标为 `evidence: "pending"`
- [ ] 包内与提交内容中不含真实姓名（署名除外）、邮箱、本地路径或 `.tmp/` 文件
