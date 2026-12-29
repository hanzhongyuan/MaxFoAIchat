import assert from 'node:assert/strict'
import { affectedSteps, type SkillStep } from '../../skills/index.ts'

export const cases = {
  '子技能变化需要覆盖下游读取、条件和分支': () => {
    const plan: SkillStep[] = [
      { id: 'input', instructions: '取数', reads: [] },
      { id: 'check', instructions: '检查', childId: 'validator', reads: ['input'] },
      { id: 'report', instructions: '填表', reads: ['check'] },
      { id: 'print', instructions: '打印', reads: [], when: ['report'] },
      { id: 'retry', instructions: '返工', reads: [], guard: { stepId: 'check', equals: false } },
    ]
    const { steps } = affectedSteps(plan, 'validator')
    assert.ok(Array.isArray(steps))
    for (const id of ['check', 'report', 'print', 'retry']) assert.ok(steps.includes(id))
    assert.equal(new Set(steps).size, steps.length)
    assert.ok(steps.every(id => plan.some(step => step.id === id)))
  },
  '缺少依赖声明时只能从有效检查点或起点重试': () => {
    const plan: SkillStep[] = [
      { id: 'prepare', instructions: '准备', reads: [] },
      { id: 'render', instructions: '绘图', childId: 'chart', reads: ['prepare'] },
      { id: 'finish', instructions: '完成' },
    ]
    for (const checkpoints of [[], ['prepare']]) {
      const { resumeAfter, steps } = affectedSteps(plan, 'chart', checkpoints)
      if (resumeAfter !== undefined) assert.ok(checkpoints.includes(resumeAfter))
      assert.deepEqual(steps, resumeAfter ? ['render', 'finish'] : ['prepare', 'render', 'finish'])
    }
  },
}
