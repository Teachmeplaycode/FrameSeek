const MODE_LABELS = {
  practice: '出题',
  quiz: '做题',
  knowledge: '知识库',
  mistakes: '错题本',
}

export async function openStudySection(page, mode = 'practice') {
  const switchNav = page.getByRole('navigation', { name: '学习模块切换' })
  const label = MODE_LABELS[mode]
  if (await switchNav.isVisible().catch(() => false)) {
    if (label) {
      await switchNav.getByRole('button', { name: label, exact: true }).click()
      return
    }
  }
  const rail = page.getByRole('navigation', { name: '工作区导航' })
  await rail.getByRole('button', { name: '学习巩固', exact: true }).click()
  if (mode !== 'practice' && label) {
    await switchNav.getByRole('button', { name: label, exact: true }).click()
  }
}
