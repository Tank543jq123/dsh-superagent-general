import { describe, expect, it } from 'vitest'
import { pstackSkills, PSTACK_SKILL_PREFIX } from '../src/app/pstack-skills.ts'
import { packagePath } from '../src/infra/paths.ts'

describe('bundled pstack skills', () => {
  it('loads every packaged skill folder with its frontmatter name, a one-line description and a non-empty body', () => {
    const skills = pstackSkills()
    expect(Object.keys(skills)).toHaveLength(60)
    expect(skills['poteto-mode']).toMatchObject({ name: 'poteto-mode' })
    for (const skill of Object.values(skills)) {
      expect(skill.description).not.toMatch(/[\r\n]/)
      expect(skill.description.length).toBeGreaterThan(0)
      expect(skill.content.length).toBeGreaterThan(0)
      expect(skill.path).toBe(packagePath('skills', 'pstack', skill.name, 'SKILL.md'))
    }
  })
  it('registers under a prefix that does not shadow bare team skill names', () => {
    expect(PSTACK_SKILL_PREFIX).toBe('dsh-superagent-pstack-')
    expect(Object.keys(pstackSkills())).toContain('setup-pstack')
  })
})
